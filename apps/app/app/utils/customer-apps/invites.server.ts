import {
	CUSTOMER_APP_FLAGS,
	inviteSettingsSchema,
	type InvitePlacement,
	type InviteSettings,
	liveStores,
	type PublicCustomerAppInvite,
	readInviteSettings,
	readStoreUrls,
	type CustomerAppStore,
} from '@repo/common/customer-app'
import { healthInCurrentCountry } from '@repo/common/customer-app-server'
import { getFeatureFlag } from '@repo/common/feature-flags'
import {
	and,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppTap,
	db,
	eq,
	gte,
	lt,
	Organization,
	sql,
} from '@repo/database'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { type ServiceResult } from './service.server.ts'

/**
 * "Get the app" on the organization's website: the switches and banner text
 * the organization sets (Marketing, Customer app), what the public site may
 * show (live stores only), and tap counts per placement, store and day.
 * Aggregate counts only: nothing about the visitor is stored.
 */

/** Whether `customer_app.enabled` is on for the organization. */
export async function customerAppEnabled(
	organizationId: string,
): Promise<boolean> {
	return (
		(await getFeatureFlag(CUSTOMER_APP_FLAGS.enabled, { organizationId })) ===
		true
	)
}

/**
 * The organization's app with its live stores, or null (no app, archived, or
 * the flag is off). Public facts only.
 */
export async function loadLiveCustomerApp(organizationId: string): Promise<
	| (PublicCustomerAppInvite & {
			appId: string
	  })
	| null
> {
	// One statement for the app, its links and their health: a link change
	// (which drops the health in the same commit) or a store read landing
	// between two reads could otherwise pair a link with another's health.
	const rows = await db
		.select({
			id: CustomerApp.id,
			displayName: CustomerApp.displayName,
			status: CustomerApp.status,
			storeUrls: CustomerApp.storeUrls,
			inviteSettings: CustomerApp.inviteSettings,
			store: CustomerAppStoreHealth.store,
			healthStatus: CustomerAppStoreHealth.status,
		})
		.from(CustomerApp)
		.leftJoin(
			CustomerAppStoreHealth,
			// A row from another store country than the current one is ignored.
			and(
				eq(CustomerAppStoreHealth.appId, CustomerApp.id),
				healthInCurrentCountry,
			),
		)
		// One app per organization (unique index), so at most one row per store.
		.where(eq(CustomerApp.organizationId, organizationId))
	const app = rows[0]
	if (!app || app.status === 'archived') return null
	if (!(await customerAppEnabled(organizationId))) return null
	const health = rows.flatMap((row) =>
		row.store && row.healthStatus
			? [{ store: row.store, status: row.healthStatus }]
			: [],
	)
	return {
		appId: app.id,
		displayName: app.displayName,
		stores: liveStores({
			status: app.status,
			storeUrls: readStoreUrls(app.storeUrls),
			health,
		}),
		invite: readInviteSettings(app.inviteSettings),
	}
}

/**
 * What the site payload carries: null unless at least one store is live, so
 * a site never renders an invitation that leads nowhere.
 */
export async function loadPublicCustomerAppInvite(
	organizationId: string,
): Promise<PublicCustomerAppInvite | null> {
	const app = await loadLiveCustomerApp(organizationId)
	if (!app || (!app.stores.app_store && !app.stores.play_store)) return null
	return {
		displayName: app.displayName,
		stores: app.stores,
		invite: app.invite,
	}
}

export async function updateInviteSettings(input: {
	organizationId: string
	settings: InviteSettings
}): Promise<ServiceResult<{ appId: string; cachePurged: boolean }>> {
	const parsed = inviteSettingsSchema.safeParse(input.settings)
	if (!parsed.success) {
		return { ok: false, code: 'invalid', message: 'Check the invite settings.' }
	}
	const [updated] = await db
		.update(CustomerApp)
		.set({ inviteSettings: JSON.stringify(parsed.data) })
		.where(
			and(
				eq(CustomerApp.organizationId, input.organizationId),
				sql`${CustomerApp.status} <> 'archived'`,
			),
		)
		.returning({ id: CustomerApp.id })
	if (!updated)
		return { ok: false, code: 'not_found', message: 'App not found.' }
	const [organization] = await db
		.select({ slug: Organization.slug })
		.from(Organization)
		.where(eq(Organization.id, input.organizationId))
		.limit(1)
	// The save stands either way; the page says when the website may keep
	// showing the old setting until its cache expires (saving again retries).
	const cachePurged = await purgeOrganizationSiteCache(
		input.organizationId,
		organization?.slug,
	).catch(() => false)
	return { ok: true, appId: updated.id, cachePurged }
}

/** `YYYY-MM-DD` in UTC. */
export function tapDay(now: number): string {
	return new Date(now).toISOString().slice(0, 10)
}

/** Adds one tap to today's count for this placement and store. */
export async function recordTap(input: {
	appId: string
	placement: InvitePlacement
	store: CustomerAppStore
	now?: number
}) {
	await db
		.insert(CustomerAppTap)
		.values({
			appId: input.appId,
			placement: input.placement,
			store: input.store,
			day: tapDay(input.now ?? Date.now()),
			count: 1,
		})
		.onConflictDoUpdate({
			target: [
				CustomerAppTap.appId,
				CustomerAppTap.placement,
				CustomerAppTap.store,
				CustomerAppTap.day,
			],
			set: { count: sql`${CustomerAppTap.count} + 1` },
		})
}

/** Taps per placement and store since a day (inclusive). */
export async function tapTotals(appId: string, sinceDay: string) {
	const rows = await db
		.select({
			placement: CustomerAppTap.placement,
			store: CustomerAppTap.store,
			total: sql<number>`sum(${CustomerAppTap.count})`,
		})
		.from(CustomerAppTap)
		.where(
			and(eq(CustomerAppTap.appId, appId), gte(CustomerAppTap.day, sinceDay)),
		)
		.groupBy(CustomerAppTap.placement, CustomerAppTap.store)
	return rows.map((row) => ({
		placement: row.placement,
		store: row.store,
		total: Number(row.total) || 0,
	}))
}

/** Tap counts are kept this many days (the page shows the last 30). */
export const TAP_RETENTION_DAYS = 400

export async function pruneOldTaps(now = Date.now()) {
	const cutoff = tapDay(now - TAP_RETENTION_DAYS * 24 * 60 * 60 * 1000)
	const removed = await db
		.delete(CustomerAppTap)
		.where(lt(CustomerAppTap.day, cutoff))
		.returning({ appId: CustomerAppTap.appId })
	return { removed: removed.length }
}
