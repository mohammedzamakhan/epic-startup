import {
	and,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	ne,
	Organization,
	sql,
} from '@repo/database'
import {
	type CustomerAppBinding,
	CUSTOMER_APP_STORES,
	type CustomerAppStore,
	identifiersLocked,
	readCustomerAppBinding,
} from './customer-app.ts'

/**
 * Rules on the organization's app identity (`Organization.customerApp`) that
 * need the database. Both writers of the binding use them: the registry (App,
 * Customer apps command) and Admin's organization Customer app page, so the
 * two screens enforce the same thing.
 */

export type IdentityConflict = 'bundle_id_taken' | 'package_taken'

/**
 * Another organization's binding already uses this iOS bundle id or Android
 * package. The prefilter (`instr`) only narrows the scan; every candidate is
 * parsed and compared exactly.
 */
export async function findIdentityConflict(input: {
	organizationId: string
	iosBundleId: string
	androidPackage: string
}): Promise<IdentityConflict | null> {
	const rows = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(
			and(
				ne(Organization.id, input.organizationId),
				sql`(instr(${Organization.customerApp}, ${input.iosBundleId}) > 0 OR instr(${Organization.customerApp}, ${input.androidPackage}) > 0)`,
			),
		)
	for (const row of rows) {
		const other = readCustomerAppBinding(row.customerApp)
		if (!other) continue
		if (other.iosBundleId === input.iosBundleId) return 'bundle_id_taken'
		if (other.androidPackage === input.androidPackage) return 'package_taken'
	}
	return null
}

/**
 * Whether the organization's registry app was published, which freezes the
 * bundle id and the package (the stores key the listing on them).
 */
export async function customerAppIdentifiersLocked(
	organizationId: string,
): Promise<boolean> {
	const [app] = await db
		.select({
			status: CustomerApp.status,
			publishedAt: CustomerApp.publishedAt,
		})
		.from(CustomerApp)
		.where(eq(CustomerApp.organizationId, organizationId))
		.limit(1)
	return app ? identifiersLocked(app) : false
}

/** True when `next` changes the bundle id or package of `current`. */
export function changesIdentifiers(
	current: CustomerAppBinding | null,
	next: CustomerAppBinding | null,
): boolean {
	if (!current) return false
	return (
		next === null ||
		next.iosBundleId !== current.iosBundleId ||
		next.androidPackage !== current.androidPackage
	)
}

const iosOf = (column: string) =>
	`CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.iosBundleId') END`
const androidOf = (column: string) =>
	`CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.androidPackage') END`

/**
 * The organization's app identity, written in ONE statement whose WHERE
 * re-checks both rules at commit time, so a check that raced another request
 * cannot let a stale answer through:
 *
 * - no other organization's binding uses the bundle id or the package;
 * - once the registry app is published (`publishedAt`), the stored bundle id
 *   and package stay (a stored identity that cannot be read may be replaced,
 *   so a published app is never left without one).
 *
 * With `appId`, the write also requires that registry app to still exist (a
 * save of a draft deleted meanwhile must not commit its identity).
 *
 * Returns the statement, for `db.batch`, and `explain()` for a refused write
 * (no row returned): the conflict or the lock, re-read after the fact, or
 * `conflict` when neither blocks it any more (the race is over: try again).
 */
export function guardedBindingUpdate(input: {
	organizationId: string
	binding: CustomerAppBinding | null
	appId?: string
	/**
	 * The stored binding (raw column) the caller read: with it, the write
	 * applies only while that is still the stored value, so a save computed
	 * from a binding another save replaced meanwhile is refused (`conflict`).
	 */
	read?: { binding: string | null }
	/** A further condition the write needs, such as the app's links read. */
	also?: ReturnType<typeof sql>
}) {
	const { organizationId, binding, appId, read, also } = input
	const self = '"Organization"."customerApp"'
	const published = sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."organizationId" = ${organizationId} AND "CustomerApp"."publishedAt" IS NOT NULL)`
	const unreadable = sql.raw(
		`(${self} IS NULL OR ${iosOf(self)} IS NULL OR ${androidOf(self)} IS NULL)`,
	)
	const lock = binding
		? sql`(NOT ${published} OR ${unreadable} OR (${sql.raw(iosOf(self))} = ${binding.iosBundleId} AND ${sql.raw(androidOf(self))} = ${binding.androidPackage}))`
		: sql`(NOT ${published} OR ${unreadable})`
	const other = '"other"."customerApp"'
	const unique = binding
		? sql`NOT EXISTS (SELECT 1 FROM "Organization" AS "other" WHERE "other"."id" <> ${organizationId} AND "other"."customerApp" IS NOT NULL AND (${sql.raw(iosOf(other))} = ${binding.iosBundleId} OR ${sql.raw(androidOf(other))} = ${binding.androidPackage}))`
		: sql`1 = 1`
	const guards = and(
		eq(Organization.id, organizationId),
		lock,
		unique,
		appId
			? sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."id" = ${appId})`
			: undefined,
		read ? sql`${Organization.customerApp} IS ${read.binding}` : undefined,
	)
	const statement = db
		.update(Organization)
		.set({
			customerApp: binding ? JSON.stringify(binding) : null,
			updatedAt: new Date(),
		})
		.where(and(guards, also))
		.returning({ id: Organization.id })
	return {
		statement,
		/**
		 * The write's own conditions (without `also`), for statements that
		 * must apply with it in the same batch. Put them BEFORE the write:
		 * they see the state it is checked against, and nothing but the
		 * write itself changes that state. Never "the stored binding is now
		 * ours" after it: another save that wrote the same ids matches that
		 * while this write was refused.
		 */
		precondition: sql`EXISTS (SELECT 1 FROM "Organization" WHERE ${guards})`,
		/** Why the write was refused, read after it was. */
		async explain(): Promise<
			IdentityConflict | 'identifiers_locked' | 'not_found' | 'conflict'
		> {
			const [row] = await db
				.select({ customerApp: Organization.customerApp })
				.from(Organization)
				.where(eq(Organization.id, organizationId))
				.limit(1)
			if (!row) return 'not_found'
			if (binding) {
				const conflict = await findIdentityConflict({
					organizationId,
					iosBundleId: binding.iosBundleId,
					androidPackage: binding.androidPackage,
				})
				if (conflict) return conflict
			}
			const [app] = await db
				.select({
					id: CustomerApp.id,
					status: CustomerApp.status,
					publishedAt: CustomerApp.publishedAt,
				})
				.from(CustomerApp)
				.where(
					appId
						? eq(CustomerApp.id, appId)
						: eq(CustomerApp.organizationId, organizationId),
				)
				.limit(1)
			if (appId && !app) return 'not_found'
			// The lock only when it blocks this change now: published, a
			// readable stored identity, and different ids.
			const stored = readCustomerAppBinding(row.customerApp)
			if (app?.publishedAt && stored && changesIdentifiers(stored, binding)) {
				return 'identifiers_locked'
			}
			return 'conflict'
		},
	}
}

/** What a change of ids or store links makes stale, per store. */
export type StaleStores = Record<
	CustomerAppStore,
	{ identity: boolean; link: boolean }
>

/** The stores whose id differs between two bindings (null: no ids). */
export function identityChanges(
	current: CustomerAppBinding | null,
	next: CustomerAppBinding | null,
): StaleStores {
	return {
		app_store: {
			identity: current?.iosBundleId !== next?.iosBundleId,
			link: false,
		},
		play_store: {
			identity: current?.androidPackage !== next?.androidPackage,
			link: false,
		},
	}
}

/**
 * True for a `CustomerAppStoreHealth` row read in the store country of its
 * organization's current data region (`ksa` reads `sa`, every other region
 * `us`, as `storeCountryForRegion`). A row from another country says nothing
 * about the app now: every reader filters with this, and the region change
 * and each refresh drop the rest. Use where `"CustomerAppStoreHealth"` is
 * in scope under its own name.
 */
export const healthInCurrentCountry = sql`"CustomerAppStoreHealth"."country" = (SELECT CASE WHEN "hco"."dataRegion" = 'ksa' THEN 'sa' ELSE 'us' END FROM "CustomerApp" AS "hca" JOIN "Organization" AS "hco" ON "hco"."id" = "hca"."organizationId" WHERE "hca"."id" = "CustomerAppStoreHealth"."appId")`

/**
 * Store health describes one app at one listing. When an id or a store link
 * changes, that store's health is dropped (it is read again, and the website
 * shows the store only once it is live), and a new id also drops the
 * reviews, which were another app's.
 *
 * Drizzle delete builders, meant for the `db.batch` that makes the change,
 * so no reader sees new ids or a new link beside the old health. `applied`
 * is the condition that change commits under (a refused write drops
 * nothing). Targets one app, or the organization's app.
 */
export function staleStoreHealthDeletes(input: {
	app: { appId: string } | { organizationId: string }
	changed: StaleStores
	applied?: ReturnType<typeof sql>
}) {
	const { app, changed, applied } = input
	const ofApp = (
		column:
			typeof CustomerAppStoreHealth.appId | typeof CustomerAppStoreReview.appId,
	) =>
		'appId' in app
			? eq(column, app.appId)
			: sql`${column} IN (SELECT "id" FROM "CustomerApp" WHERE "organizationId" = ${app.organizationId})`
	return CUSTOMER_APP_STORES.flatMap((store) => {
		const { identity, link } = changed[store]
		return [
			...(identity || link
				? [
						db
							.delete(CustomerAppStoreHealth)
							.where(
								and(
									ofApp(CustomerAppStoreHealth.appId),
									eq(CustomerAppStoreHealth.store, store),
									applied,
								),
							),
					]
				: []),
			...(identity
				? [
						db
							.delete(CustomerAppStoreReview)
							.where(
								and(
									ofApp(CustomerAppStoreReview.appId),
									eq(CustomerAppStoreReview.store, store),
									applied,
								),
							),
					]
				: []),
		]
	})
}

/**
 * The organization page's identity write, for one `db.batch`: the deletes of
 * the health and reviews read for the ids it changes (compared with `read`,
 * the binding the page read), then the guarded binding update, which is the
 * LAST statement (its result says whether the save applied). Both carry the
 * same conditions, so the deletes apply exactly when the update does. A
 * binding changed since the read refuses the whole write (`conflict`).
 */
export function bindingUpdateBatch(input: {
	organizationId: string
	binding: CustomerAppBinding | null
	/** The stored binding (raw column) the page read. */
	read: string | null
}) {
	const { organizationId, binding, read } = input
	const current = readCustomerAppBinding(read)
	// The deletes are computed from `read`: the write applies only while it
	// is still the stored binding, so they are never computed from a stale one.
	const guarded = guardedBindingUpdate({
		organizationId,
		binding,
		read: { binding: read },
	})
	// The deletes come first, under the write's own conditions: they and
	// the write see one state, so they apply together or not at all. The
	// write is the last statement.
	const deletes = staleStoreHealthDeletes({
		app: { organizationId },
		changed: identityChanges(current, binding),
		applied: guarded.precondition,
	})
	type Item = (typeof deletes)[number] | typeof guarded.statement
	const [first, ...rest]: Item[] = [...deletes, guarded.statement]
	const statements: [Item, ...Item[]] = [first!, ...rest]
	return { statements, explain: guarded.explain }
}
