import {
	CUSTOMER_APP_STORES,
	type CustomerAppStore,
	liveStores,
	readCustomerAppBinding,
	readStoreUrls,
	STORE_HEALTH_INTERVAL_MS,
	type StoreUrls,
} from '@repo/common/customer-app'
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
 * A review row binds all 9 columns (id from `$defaultFn`; null title and app
 * version are bound too). The test builds a full chunk with `toSQL()` and
 * fails if this count goes stale. LibSQL in tests allows far more.
 */
const REVIEW_INSERT_PARAMS_PER_ROW = 9
/** 11 rows, 99 parameters. */
export const REVIEW_INSERT_CHUNK = Math.floor(
	D1_MAX_BOUND_PARAMETERS / REVIEW_INSERT_PARAMS_PER_ROW,
)

/** Reviews kept per app (newest first). */
export const MAX_REVIEWS_PER_APP = 200

type HealthRow = typeof CustomerAppStoreHealth.$inferSelect

function sameLive(a: StoreUrls, b: StoreUrls) {
	return a.app_store === b.app_store && a.play_store === b.play_store
}

async function healthRows(appId: string): Promise<HealthRow[]> {
	return db
		.select()
		.from(CustomerAppStoreHealth)
		.where(eq(CustomerAppStoreHealth.appId, appId))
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

/** One insert of up to `REVIEW_INSERT_CHUNK` reviews; known ones are skipped. */
export function reviewInsert(
	appId: string,
	store: CustomerAppStore,
	reviews: StoreReview[],
) {
	return db
		.insert(CustomerAppStoreReview)
		.values(
			reviews.map((review) => ({
				appId,
				store,
				externalId: review.externalId,
				rating: review.rating,
				title: review.title,
				body: review.body,
				appVersion: review.appVersion,
				reviewedAt: new Date(review.reviewedAt),
			})),
		)
		.onConflictDoNothing()
}

async function readBinding(organizationId: string) {
	const [row] = await db
		.select({ binding: Organization.customerApp })
		.from(Organization)
		.where(eq(Organization.id, organizationId))
		.limit(1)
	return readCustomerAppBinding(row?.binding ?? null)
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
			await db
				.insert(CustomerAppStoreHealth)
				.values({ appId, store, lastCheckedAt: at, lastError: code })
				.onConflictDoUpdate({
					target: [CustomerAppStoreHealth.appId, CustomerAppStoreHealth.store],
					set: { lastCheckedAt: at, lastError: code },
				})
			continue
		}
		const values = {
			status: snapshot.status,
			version: snapshot.version,
			ratingX100: snapshot.ratingX100,
			ratingCount: snapshot.ratingCount,
			lastCheckedAt: at,
			lastSuccessAt: at,
			lastError: null,
		}
		await db
			.insert(CustomerAppStoreHealth)
			.values({ appId, store, ...values })
			.onConflictDoUpdate({
				target: [CustomerAppStoreHealth.appId, CustomerAppStoreHealth.store],
				set: values,
			})
		checked += 1
		// One statement per chunk (not one per review): D1 counts each query
		// against the Worker's subrequest budget and binds at most 100 values.
		for (
			let start = 0;
			start < snapshot.reviews.length;
			start += REVIEW_INSERT_CHUNK
		) {
			await reviewInsert(
				appId,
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
		// Publishing freezes the ids: only for the identity the stores were
		// read with. A draft whose ids changed meanwhile waits for its own read.
		const current = await readBinding(app.organizationId)
		if (
			current?.iosBundleId === binding.iosBundleId &&
			current.androidPackage === binding.androidPackage
		) {
			const result = await markCustomerAppPublished(appId, now)
			published = result.ok
		}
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
			>`(SELECT min(coalesce("lastCheckedAt", 0)) FROM "CustomerAppStoreHealth" WHERE "CustomerAppStoreHealth"."appId" = ${CustomerApp.id})`,
			stores: sql<number>`(SELECT count(*) FROM "CustomerAppStoreHealth" WHERE "CustomerAppStoreHealth"."appId" = ${CustomerApp.id})`,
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
