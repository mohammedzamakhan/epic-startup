import {
	type AccountCheckResult,
	CUSTOMER_APP_STORES,
	type CustomerAppPublisher,
	type CustomerAppStatus,
	type CustomerAppStore,
	type CustomerAppStoreStatus,
	evaluateAccountChecks,
	type InviteSettings,
	liveStores,
	readAccountSnapshot,
	readInviteSettings,
	readStoreUrls,
	showsAccountChecks,
} from '@repo/common/customer-app'
import { healthInCurrentCountry } from '@repo/common/customer-app-server'
import {
	and,
	CustomerApp,
	CustomerAppStoreHealth,
	db,
	eq,
} from '@repo/database'
import { tapDay, tapTotals } from './invites.server.ts'

export type CustomerAppStoreView = {
	store: CustomerAppStore
	url: string | null
	status: CustomerAppStoreStatus
	version: string | null
	ratingX100: number | null
	ratingCount: number
	lastCheckedAt: string | null
	/** Set when the last read failed: the values above are the last known ones. */
	lastError: string | null
	/** A link is on record and the store is live: placements show it. */
	live: boolean
}

export type CustomerAppView = {
	id: string
	displayName: string
	status: CustomerAppStatus
	publisher: CustomerAppPublisher
	marketingVersion: string
	stores: CustomerAppStoreView[]
	/** Null for apps published under the platform's own account. */
	accountChecks: AccountCheckResult[] | null
	invite: InviteSettings
	/** Taps in the last 30 days, per placement and store. */
	taps: Array<{ placement: string; store: string; total: number }>
}

export const TAP_WINDOW_DAYS = 30

/**
 * What the organization sees of its app on Marketing, Customer app: status,
 * version and rating per store with when they were last read, the account
 * checks when it publishes under its own account, the invite switches and
 * the tap counts. Never a credential, a build or a review.
 */
export async function loadCustomerAppView(
	organizationId: string,
	now = Date.now(),
): Promise<CustomerAppView | null> {
	// The app, its links and their health in one statement: a link change
	// or a store read between two reads could pair a link with another
	// listing's health. One app per organization (unique index).
	const rows = await db
		.select({
			app: {
				id: CustomerApp.id,
				displayName: CustomerApp.displayName,
				status: CustomerApp.status,
				publisher: CustomerApp.publisher,
				marketingVersion: CustomerApp.marketingVersion,
				storeUrls: CustomerApp.storeUrls,
				accountSnapshot: CustomerApp.accountSnapshot,
				inviteSettings: CustomerApp.inviteSettings,
			},
			health: CustomerAppStoreHealth,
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
		.where(eq(CustomerApp.organizationId, organizationId))
	const app = rows[0]?.app
	if (!app || app.status === 'archived') return null
	const health = rows.flatMap((row) => (row.health ? [row.health] : []))
	const taps = await tapTotals(
		app.id,
		tapDay(now - (TAP_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000),
	)
	const urls = readStoreUrls(app.storeUrls)
	const live = liveStores({ status: app.status, storeUrls: urls, health })
	const snapshot = readAccountSnapshot(app.accountSnapshot)
	return {
		id: app.id,
		displayName: app.displayName,
		status: app.status,
		publisher: app.publisher,
		marketingVersion: app.marketingVersion,
		stores: CUSTOMER_APP_STORES.map((store) => {
			const row = health.find((entry) => entry.store === store)
			return {
				store,
				url: urls[store] ?? null,
				status: row?.status ?? 'unknown',
				version: row?.version ?? null,
				ratingX100: row?.ratingX100 ?? null,
				ratingCount: row?.ratingCount ?? 0,
				lastCheckedAt: row?.lastCheckedAt?.toISOString() ?? null,
				lastError: row?.lastError ?? null,
				live: Boolean(live[store]),
			}
		}),
		accountChecks: showsAccountChecks(app.publisher)
			? snapshot
				? evaluateAccountChecks(snapshot, now)
				: []
			: null,
		invite: readInviteSettings(app.inviteSettings),
		taps,
	}
}
