import { createId } from '@paralleldrive/cuid2'
import {
	CUSTOMER_APP_STORES,
	type CustomerAppStore,
	liveStores,
	readCustomerAppBinding,
	readStoreUrls,
	STORE_HEALTH_INTERVAL_MS,
	type StoreUrls,
} from '@repo/common/customer-app'
import { healthInCurrentCountry } from '@repo/common/customer-app-server'
import {
	and,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	inArray,
	isNotNull,
	Organization,
	sql,
} from '@repo/database'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { getCustomerAppAdapters } from './adapters.select.server.ts'
import {
	storeCountryForRegion,
	type StoreReview,
	type StoreSnapshot,
	StoreUnreachableError,
} from './adapters.server.ts'
import {
	markCustomerAppPublished,
	type ServiceResult,
} from './service.server.ts'

/**
 * Store health (Admin and the organization's Customer app page): what each
 * store last said about the app (live, removed, unknown), its version and
 * rating, and the latest public reviews. Read by the daily job at most once
 * in `STORE_HEALTH_INTERVAL_MS` per app, or on demand from Admin.
 *
 * A store that cannot be reached keeps its last known state: only
 * `lastCheckedAt` and `lastError` change. The first time a store with a link
 * on record reports the app live, the app is published through the same
 * guarded write as Admin's "Mark as published" (it freezes the bundle ids).
 */

/** Apps read per job run; the rest stay due for the next run. */
export const MAX_APPS_PER_RUN = 50

/** D1 rejects a statement that binds more than 100 parameters. */
const D1_MAX_BOUND_PARAMETERS = 100
/**
 * A review row binds all 9 columns, and the identity guard binds 4 more per
 * statement (app id, binding, store links, data region). The test builds a full chunk with
 * `toSQL()` and fails if this count goes stale. LibSQL in tests allows far
 * more.
 */
const REVIEW_INSERT_PARAMS_PER_ROW = 9
const GUARD_PARAMS = 4
/** 10 rows, 94 parameters. */
export const REVIEW_INSERT_CHUNK = Math.floor(
	(D1_MAX_BOUND_PARAMETERS - GUARD_PARAMS) / REVIEW_INSERT_PARAMS_PER_ROW,
)

/**
 * What a refresh read: the app, its identity (the organization's binding as
 * stored) and its store links as stored. Every health and review write
 * applies only while all three are unchanged, so a read for an identity or a
 * link that changed meanwhile (which dropped that health) never writes it
 * back.
 */
export type ReadIdentity = {
	appId: string
	binding: string | null
	storeUrls: string | null
	/** The data region, which picks the store country the read used. */
	dataRegion: string
}

function identityUnchanged(read: ReadIdentity) {
	return and(
		eq(CustomerApp.id, read.appId),
		sql`${CustomerApp.status} <> 'archived'`,
		sql`${Organization.customerApp} IS ${read.binding}`,
		sql`${CustomerApp.storeUrls} IS ${read.storeUrls}`,
		sql`${Organization.dataRegion} IS ${read.dataRegion}`,
	)
}

function value<T>(input: T, name: string) {
	return sql`${input}`.as(name)
}

/** Insert or update one store's health while the identity is unchanged. */
function guardedHealthWrite(
	read: ReadIdentity,
	store: CustomerAppStore,
	row: {
		status: string
		version: string | null
		ratingX100: number | null
		ratingCount: number
		lastCheckedAt: Date
		lastSuccessAt: Date | null
		lastError: string | null
	},
	/** On a failed read only these change; the last known state stays. */
	onlyCheck: boolean,
) {
	const insert = db.insert(CustomerAppStoreHealth).select(
		db
			.select({
				appId: value(read.appId, 'appId'),
				store: value(store, 'store'),
				country: value(storeCountryForRegion(read.dataRegion), 'country'),
				status: value(row.status, 'status'),
				version: value(row.version, 'version'),
				ratingX100: value(row.ratingX100, 'ratingX100'),
				ratingCount: value(row.ratingCount, 'ratingCount'),
				lastCheckedAt: value(row.lastCheckedAt.getTime(), 'lastCheckedAt'),
				lastSuccessAt: value(
					row.lastSuccessAt?.getTime() ?? null,
					'lastSuccessAt',
				),
				lastError: value(row.lastError, 'lastError'),
			})
			.from(CustomerApp)
			.innerJoin(Organization, eq(Organization.id, CustomerApp.organizationId))
			.where(identityUnchanged(read)),
	)
	return insert.onConflictDoUpdate({
		target: [CustomerAppStoreHealth.appId, CustomerAppStoreHealth.store],
		// An older attempt that finishes after a newer one changes nothing,
		// and a row from another store country is never carried over (it is
		// dropped at the start of the refresh; readers ignore it meanwhile).
		setWhere: sql`${CustomerAppStoreHealth.country} = excluded."country" AND (${CustomerAppStoreHealth.lastCheckedAt} IS NULL OR ${CustomerAppStoreHealth.lastCheckedAt} <= excluded."lastCheckedAt")`,
		set: onlyCheck
			? {
					lastCheckedAt: sql`excluded."lastCheckedAt"`,
					lastError: sql`excluded."lastError"`,
				}
			: {
					status: sql`excluded."status"`,
					version: sql`excluded."version"`,
					ratingX100: sql`excluded."ratingX100"`,
					ratingCount: sql`excluded."ratingCount"`,
					lastCheckedAt: sql`excluded."lastCheckedAt"`,
					lastSuccessAt: sql`excluded."lastSuccessAt"`,
					lastError: sql`excluded."lastError"`,
				},
	})
}

/** Reviews kept per app (newest first). */
export const MAX_REVIEWS_PER_APP = 200

type HealthRow = typeof CustomerAppStoreHealth.$inferSelect

function sameLive(a: StoreUrls, b: StoreUrls) {
	return a.app_store === b.app_store && a.play_store === b.play_store
}

/** The app's health rows for its current store country only. */
async function healthRows(appId: string): Promise<HealthRow[]> {
	return db
		.select()
		.from(CustomerAppStoreHealth)
		.where(and(eq(CustomerAppStoreHealth.appId, appId), healthInCurrentCountry))
}

/** This store was read within the interval. */
function storeCheckedRecently(
	rows: HealthRow[],
	store: CustomerAppStore,
	now: number,
) {
	const row = rows.find((entry) => entry.store === store)
	return Boolean(
		row?.lastCheckedAt &&
		now - row.lastCheckedAt.getTime() < STORE_HEALTH_INTERVAL_MS,
	)
}

/**
 * One insert of up to `REVIEW_INSERT_CHUNK` reviews while the identity is
 * unchanged; known ones are skipped. Columns in table order.
 */
export function reviewInsert(
	read: ReadIdentity,
	store: CustomerAppStore,
	reviews: StoreReview[],
) {
	const rows = reviews.map(
		(review) =>
			sql`(${createId()}, ${read.appId}, ${store}, ${review.externalId}, ${review.rating}, ${review.title}, ${review.body}, ${review.appVersion}, ${review.reviewedAt})`,
	)
	return db
		.insert(CustomerAppStoreReview)
		.select(
			sql`SELECT * FROM (VALUES ${sql.join(rows, sql`, `)}) WHERE EXISTS (SELECT 1 FROM ${CustomerApp} INNER JOIN ${Organization} ON ${Organization.id} = ${CustomerApp.organizationId} WHERE ${identityUnchanged(read)})`,
		)
		.onConflictDoNothing()
}

/**
 * Drops the organization's store health read in another store country than
 * its current data region's (after a region change). It decides from the
 * country stored on each row, not from the request that changed the region,
 * so a retry (or the next refresh, which calls it too) finishes the job if
 * an earlier attempt failed. Reads in flight for the old region are refused
 * by the write guard, and every reader ignores such rows meanwhile.
 */
export async function forgetStoreHealthForRegionChange(organizationId: string) {
	await db
		.delete(CustomerAppStoreHealth)
		.where(
			and(
				sql`${CustomerAppStoreHealth.appId} IN (SELECT "id" FROM "CustomerApp" WHERE "organizationId" = ${organizationId})`,
				sql`NOT ${healthInCurrentCountry}`,
			),
		)
}

export async function refreshStoreHealth(
	appId: string,
	options: { now?: number; force?: boolean } = {},
): Promise<
	ServiceResult<{
		checked: number
		unreachable: number
		skipped: boolean
		published: boolean
	}>
> {
	const now = options.now ?? Date.now()
	const [app] = await db
		.select({
			id: CustomerApp.id,
			organizationId: CustomerApp.organizationId,
			status: CustomerApp.status,
			storeUrls: CustomerApp.storeUrls,
			binding: Organization.customerApp,
			slug: Organization.slug,
			dataRegion: Organization.dataRegion,
		})
		.from(CustomerApp)
		.innerJoin(Organization, eq(Organization.id, CustomerApp.organizationId))
		.where(eq(CustomerApp.id, appId))
		.limit(1)
	if (!app) return { ok: false, code: 'not_found', message: 'App not found.' }
	const none = { checked: 0, unreachable: 0, published: false }
	if (app.status === 'archived') return { ok: true, ...none, skipped: true }
	const binding = readCustomerAppBinding(app.binding)
	// Without an identity there is nothing to look the app up by.
	if (!binding) return { ok: true, ...none, skipped: true }
	const read: ReadIdentity = {
		appId,
		binding: app.binding,
		storeUrls: app.storeUrls,
		dataRegion: app.dataRegion,
	}

	// Health from an earlier store country (a region change whose cleanup
	// did not finish) goes first.
	await forgetStoreHealthForRegionChange(app.organizationId)
	const before = await healthRows(appId)
	const stores = CUSTOMER_APP_STORES.filter(
		(store) => options.force || !storeCheckedRecently(before, store, now),
	)
	if (stores.length === 0) return { ok: true, ...none, skipped: true }
	const storeUrls = readStoreUrls(app.storeUrls)
	const adapter = getCustomerAppAdapters().store
	const at = new Date(now)
	let checked = 0
	let unreachable = 0
	for (const store of stores) {
		// Only the store read is an outage. A database error after it is not:
		// it reaches the caller (the daily job counts it as failed).
		let snapshot: StoreSnapshot
		try {
			snapshot = await adapter.fetch(
				{
					iosBundleId: binding.iosBundleId,
					androidPackage: binding.androidPackage,
					storeUrls,
					country: storeCountryForRegion(app.dataRegion),
				},
				store,
			)
		} catch (error) {
			// Keep the last known state; say when we tried and why it failed.
			unreachable += 1
			const code =
				error instanceof StoreUnreachableError ? error.code : 'unreachable'
			await guardedHealthWrite(
				read,
				store,
				{
					status: 'unknown',
					version: null,
					ratingX100: null,
					ratingCount: 0,
					lastCheckedAt: at,
					lastSuccessAt: null,
					lastError: code,
				},
				true,
			)
			continue
		}
		await guardedHealthWrite(
			read,
			store,
			{
				status: snapshot.status,
				version: snapshot.version,
				ratingX100: snapshot.ratingX100,
				ratingCount: snapshot.ratingCount,
				lastCheckedAt: at,
				lastSuccessAt: at,
				lastError: null,
			},
			false,
		)
		checked += 1
		// One statement per chunk (not one per review): D1 counts each query
		// against the Worker's subrequest budget and binds at most 100 values.
		for (
			let start = 0;
			start < snapshot.reviews.length;
			start += REVIEW_INSERT_CHUNK
		) {
			await reviewInsert(
				read,
				store,
				snapshot.reviews.slice(start, start + REVIEW_INSERT_CHUNK),
			)
		}
	}
	await db
		.delete(CustomerAppStoreReview)
		.where(
			and(
				eq(CustomerAppStoreReview.appId, appId),
				sql`${CustomerAppStoreReview.id} NOT IN (SELECT "id" FROM "CustomerAppStoreReview" WHERE "appId" = ${appId} ORDER BY "reviewedAt" DESC LIMIT ${MAX_REVIEWS_PER_APP})`,
			),
		)

	const after = await healthRows(appId)
	const liveBefore = liveStores({
		status: app.status,
		storeUrls,
		health: before,
	})
	const liveAfter = liveStores({ status: app.status, storeUrls, health: after })
	let published = false
	// Only a store whose link is on record counts: a lookup by bundle id alone
	// never freezes the ids of an app nobody linked yet.
	if (app.status === 'draft' && (liveAfter.app_store || liveAfter.play_store)) {
		// Publishing freezes the ids: only for the identity and store links
		// the stores were read with, checked in the publish write itself, so a
		// change at any point before the commit leaves the app in draft.
		const result = await markCustomerAppPublished(appId, now, {
			expect: {
				binding: read.binding,
				storeUrls: read.storeUrls,
				dataRegion: read.dataRegion,
			},
		})
		published = result.ok
	}
	if (!sameLive(liveBefore, liveAfter) || published) {
		// The site's "Get the app" placements show live stores only.
		await purgeOrganizationSiteCache(app.organizationId, app.slug).catch(
			() => false,
		)
	}
	return { ok: true, checked, unreachable, skipped: false, published }
}

/**
 * The daily job: every draft or published app whose stores were not read in
 * the interval, least recently read first, at most `MAX_APPS_PER_RUN`. One
 * app's failure never stops the others. Counts only.
 */
export async function refreshDueStoreHealth(now = Date.now()) {
	const apps = await db
		.select({
			id: CustomerApp.id,
			lastCheckedAt: sql<
				number | null
			>`(SELECT min(coalesce("lastCheckedAt", 0)) FROM "CustomerAppStoreHealth" WHERE "CustomerAppStoreHealth"."appId" = ${CustomerApp.id} AND ${healthInCurrentCountry})`,
			stores: sql<number>`(SELECT count(*) FROM "CustomerAppStoreHealth" WHERE "CustomerAppStoreHealth"."appId" = ${CustomerApp.id} AND ${healthInCurrentCountry})`,
		})
		.from(CustomerApp)
		.innerJoin(Organization, eq(Organization.id, CustomerApp.organizationId))
		.where(
			and(
				inArray(CustomerApp.status, ['draft', 'published']),
				// Without an identity there is nothing to look up.
				isNotNull(Organization.customerApp),
			),
		)
	const due = apps
		.map((app) => ({
			id: app.id,
			// A store never read counts as never checked.
			last:
				Number(app.stores) < CUSTOMER_APP_STORES.length
					? 0
					: Number(app.lastCheckedAt ?? 0),
		}))
		.filter((app) => now - app.last >= STORE_HEALTH_INTERVAL_MS)
		.sort((a, b) => a.last - b.last || a.id.localeCompare(b.id))
	let checked = 0
	let published = 0
	let failed = 0
	for (const app of due.slice(0, MAX_APPS_PER_RUN)) {
		try {
			const result = await refreshStoreHealth(app.id, { now })
			if (result.ok && !result.skipped) checked += 1
			if (result.ok && result.published) published += 1
		} catch {
			failed += 1
			console.error('customer-app: store health failed', { appId: app.id })
		}
	}
	return {
		apps: apps.length,
		due: due.length,
		checked,
		published,
		failed,
		deferred: Math.max(0, due.length - MAX_APPS_PER_RUN),
	}
}
