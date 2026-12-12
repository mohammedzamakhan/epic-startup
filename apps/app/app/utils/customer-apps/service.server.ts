import { createId } from '@paralleldrive/cuid2'
import {
	type AccountSnapshot,
	androidPackageSchema,
	buildCustomerAppConfig,
	canBuildApp,
	canDeleteApp,
	type BuildOutcome,
	type CustomerAppBinding,
	customerAppBindingSchema,
	type CustomerAppBuildStatus,
	type CustomerAppPlatform,
	type CustomerAppPublisher,
	customerAppSlugSchema,
	type CustomerAppStore,
	CUSTOMER_APP_PLATFORMS,
	defaultCustomerAppSlug,
	DISPLAY_NAME_MAX,
	displayNameSchema,
	iconBackgroundSchema,
	identifiersLocked,
	iosBundleIdSchema,
	isAppStoreLinkWithoutId,
	marketingVersionSchema,
	readCustomerAppBinding,
	readStoreUrls,
	releaseSchema,
	storeUrlsSchema,
	suggestAppIdentifiers,
	summarizeRelease,
} from '@repo/common/customer-app'
import {
	findIdentityConflict,
	guardedBindingUpdate,
	staleStoreHealthDeletes,
} from '@repo/common/customer-app-server'
import { resolveEmailTheme } from '@repo/common/email-theme'
import { getBrandDomain, getLocalDomain } from '@repo/config/brand'
import {
	and,
	CustomerApp,
	CustomerAppBuild,
	db,
	eq,
	inArray,
	isNull,
	Organization,
	sql,
} from '@repo/database'
import { readLiveEnv } from '#app/utils/env.server.ts'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { resolveSitesOrigin } from '#app/utils/sites/sites-origin.server.ts'
import { getCustomerAppAdapters } from './adapters.select.server.ts'
import {
	customerAppBuildCallbackToken,
	getUsableCustomerAppPipelineToken,
} from './pipeline-auth.server.ts'

/**
 * The branded customer app registry: create from the organization's published
 * site, edit, publish, archive or delete, start builds one by one or as a
 * release, apply build status callbacks, and record the store account facts.
 * Admin calls this through the App's internal command route; everything here
 * is control plane and holds no customer data.
 *
 * One source of truth for the app's public identity: the iOS bundle id,
 * Android package, Apple team id and signing fingerprints live in
 * `Organization.customerApp` (the binding Sites serves the association files
 * from, also edited on Admin's organization Customer app page). This service
 * reads and writes that binding; the `CustomerApp` row holds the rest.
 */

export type ServiceFailure = { ok: false; code: string; message: string }
export type ServiceResult<T> = ({ ok: true } & T) | ServiceFailure

const fail = (code: string, message: string): ServiceFailure => ({
	ok: false,
	code,
	message,
})

type AppRow = typeof CustomerApp.$inferSelect
type OrganizationRow = typeof Organization.$inferSelect

/** The site's own address, with and without the scheme. */
export function organizationSiteAddress(
	organization: Pick<
		OrganizationRow,
		'slug' | 'customDomain' | 'customDomainStatus'
	>,
) {
	const origin = resolveSitesOrigin({
		slug: organization.slug,
		customDomain:
			organization.customDomain && organization.customDomainStatus === 'active'
				? organization.customDomain
				: null,
		baseUrl: readLiveEnv('BASE_URL'),
		hostSuffixes: readLiveEnv('PUBLIC_SITE_HOST_SUFFIXES'),
	}).replace(/\/$/, '')
	return { origin, host: new URL(origin).host }
}

/** Defaults taken from the published site: name, ids, icon background. */
export function prefillFromOrganization(organization: OrganizationRow) {
	const binding = readCustomerAppBinding(organization.customerApp)
	const suggested = suggestAppIdentifiers({
		brandDomain: getBrandDomain(),
		slug: organization.slug,
	})
	const theme = resolveEmailTheme({ siteTheme: organization.siteTheme })
	return {
		slug: defaultCustomerAppSlug(organization.slug),
		displayName: organization.name.trim().slice(0, DISPLAY_NAME_MAX),
		// An identity a platform admin already entered is adopted as it is.
		iosBundleId: binding?.iosBundleId ?? suggested.iosBundleId,
		androidPackage: binding?.androidPackage ?? suggested.androidPackage,
		iconBackground: /^#[0-9a-fA-F]{6}$/.test(theme.primary)
			? theme.primary.toUpperCase()
			: '#0F172A',
	}
}

async function loadOrganization(organizationId: string) {
	const [organization] = await db
		.select()
		.from(Organization)
		.where(eq(Organization.id, organizationId))
		.limit(1)
	return organization ?? null
}

async function loadApp(appId: string) {
	const [app] = await db
		.select()
		.from(CustomerApp)
		.where(eq(CustomerApp.id, appId))
		.limit(1)
	return app ?? null
}

function firstIssue(
	field: string,
	result: { success: false; error: { issues: Array<{ message: string }> } },
) {
	return fail(
		'invalid',
		`${field}: ${result.error.issues[0]?.message ?? 'invalid'}`,
	)
}

/**
 * Validates a new identity against the registry rules and the binding schema,
 * and checks that no other organization uses the same ids.
 */
async function checkedBinding(
	organizationId: string,
	next: CustomerAppBinding,
): Promise<ServiceResult<{ binding: CustomerAppBinding }>> {
	const ios = iosBundleIdSchema.safeParse(next.iosBundleId)
	if (!ios.success) return firstIssue('iosBundleId', ios)
	const android = androidPackageSchema.safeParse(next.androidPackage)
	if (!android.success) return firstIssue('androidPackage', android)
	const parsed = customerAppBindingSchema.safeParse({
		...next,
		iosBundleId: ios.data,
		androidPackage: android.data,
	})
	if (!parsed.success) {
		const field = String(parsed.error.issues[0]?.path[0] ?? 'binding')
		return fail('invalid', `${field}: ${parsed.error.issues[0]?.message}`)
	}
	const conflict = await findIdentityConflict({
		organizationId,
		iosBundleId: parsed.data.iosBundleId,
		androidPackage: parsed.data.androidPackage,
	})
	if (conflict === 'bundle_id_taken') {
		return fail(
			'bundle_id_taken',
			'This iOS bundle id is already used by another app.',
		)
	}
	if (conflict === 'package_taken') {
		return fail(
			'package_taken',
			'This Android package is already used by another app.',
		)
	}
	return { ok: true, binding: parsed.data }
}

/** SQLite (libSQL and D1) unique index violation, also when wrapped in a cause. */
function isUniqueConstraintError(error: unknown): boolean {
	const text = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`
	return /UNIQUE constraint failed/i.test(text)
}

/** The identity changed between the read and the write: reading again helps. */
const identityChanged = () =>
	fail(
		'identity_changed',
		'The app identity changed while saving. Reload and try again.',
	)

/** A refused guarded write, as a service failure. */
function linksChanged(): ServiceFailure {
	return fail(
		'store_links_changed',
		'The store links changed while saving. Reload and try again.',
	)
}

async function refusedBinding(
	guarded: ReturnType<typeof guardedBindingUpdate>,
): Promise<ServiceFailure> {
	const reason = await guarded.explain()
	if (reason === 'bundle_id_taken') {
		return fail(
			'bundle_id_taken',
			'This iOS bundle id is already used by another app.',
		)
	}
	if (reason === 'package_taken') {
		return fail(
			'package_taken',
			'This Android package is already used by another app.',
		)
	}
	if (reason === 'not_found') return fail('not_found', 'App not found.')
	if (reason === 'conflict') return identityChanged()
	return fail(
		'identifiers_locked',
		'Bundle ids cannot change after the app was published.',
	)
}

/**
 * Sites serves the association files from the cached site payload. Called on
 * every identity save, changed or not, so saving again retries a purge that
 * failed.
 */
async function purgeSite(organization: Pick<OrganizationRow, 'id' | 'slug'>) {
	await purgeOrganizationSiteCache(organization.id, organization.slug).catch(
		() => false,
	)
}

/** The registry row may only change in the same batch as the binding it saw. */
function bindingIs(organizationId: string, binding: CustomerAppBinding) {
	return sql`EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."id" = ${organizationId} AND "Organization"."customerApp" = ${JSON.stringify(binding)})`
}

export type CreateAppInput = {
	organizationId: string
	actorId: string | null
	displayName?: string
	iosBundleId?: string
	androidPackage?: string
	slug?: string
	iconBackground?: string
	publisher?: CustomerAppPublisher
	listingText?: { subtitle?: string; description?: string }
}

/** Whether no app uses this slug yet. */
async function appSlugFree(slug: string) {
	const [taken] = await db
		.select({ id: CustomerApp.id })
		.from(CustomerApp)
		.where(eq(CustomerApp.slug, slug))
		.limit(1)
	return !taken
}

/** Suggested slugs tried before giving up (`slug`, then `-2` to `-10`). */
const SUGGESTED_SLUG_TRIES = 10

/**
 * The suggested slug, or the first free `<slug>-2`, `<slug>-3`, ... cut to
 * fit the 63-character rule; null when every try is taken.
 */
async function firstFreeAppSlug(suggested: string) {
	for (let n = 1; n <= SUGGESTED_SLUG_TRIES; n += 1) {
		const suffix = n === 1 ? '' : `-${n}`
		const base = suggested.slice(0, 63 - suffix.length).replace(/-+$/, '')
		const candidate = `${base || 'app'}${suffix}`
		if (await appSlugFree(candidate)) return candidate
	}
	return null
}

export async function createCustomerApp(
	input: CreateAppInput,
): Promise<ServiceResult<{ appId: string }>> {
	const organization = await loadOrganization(input.organizationId)
	if (!organization) {
		return fail('organization_not_found', 'Organization not found.')
	}
	if (!organization.sitePublished) {
		return fail(
			'site_not_published',
			'Publish the organization’s website first: the app takes its branding and site address from it.',
		)
	}
	const [existing] = await db
		.select({ id: CustomerApp.id })
		.from(CustomerApp)
		.where(eq(CustomerApp.organizationId, organization.id))
		.limit(1)
	if (existing) {
		return fail('app_exists', 'This organization already has an app.')
	}

	const defaults = prefillFromOrganization(organization)
	const displayName = displayNameSchema.safeParse(
		input.displayName ?? defaults.displayName,
	)
	if (!displayName.success) return firstIssue('displayName', displayName)
	const slug = customerAppSlugSchema.safeParse(input.slug ?? defaults.slug)
	if (!slug.success) return firstIssue('slug', slug)
	const iconBackground = iconBackgroundSchema.safeParse(
		input.iconBackground ?? defaults.iconBackground,
	)
	if (!iconBackground.success)
		return firstIssue('iconBackground', iconBackground)

	const current = readCustomerAppBinding(organization.customerApp)
	const identity = await checkedBinding(organization.id, {
		appleTeamId: current?.appleTeamId ?? null,
		androidSha256: current?.androidSha256 ?? [],
		iosBundleId: input.iosBundleId ?? defaults.iosBundleId,
		androidPackage: input.androidPackage ?? defaults.androidPackage,
	})
	if (!identity.ok) return identity

	// A slug the operator typed is theirs to change. The suggested one is cut
	// from the organization slug, so two long organization slugs can share
	// it: then the next free `-2`, `-3`, ... is used instead.
	const appSlug =
		input.slug === undefined
			? await firstFreeAppSlug(slug.data)
			: (await appSlugFree(slug.data))
				? slug.data
				: null
	if (!appSlug) {
		return fail('slug_taken', 'This app slug is already used by another app.')
	}

	// The app and its identity commit together: the row is inserted only when
	// the guarded binding write went through (same batch, one transaction), and
	// a concurrent create that hits the unique indexes rolls both back.
	const appId = createId()
	const now = Date.now()
	const bindingChanged =
		JSON.stringify(current) !== JSON.stringify(identity.binding)
	const guarded = guardedBindingUpdate({
		organizationId: organization.id,
		binding: identity.binding,
	})
	// With a new identity, the row is inserted only if the guarded write in the
	// same batch went through; an adopted identity is already stored as it is.
	// A drizzle insert-select (not a raw `db.run`): D1's batch prepares each
	// statement itself, and a raw statement with parameters has nothing to
	// prepare. Values in the table's column order.
	const listing = input.listingText
		? JSON.stringify(listingText(input.listingText))
		: null
	const values = [
		appId, // id
		organization.id, // organizationId
		appSlug, // slug
		displayName.data, // displayName
		'1.0.0', // marketingVersion
		'draft', // status
		input.publisher ?? 'platform', // publisher
		iconBackground.data, // iconBackground
		listing, // listingText
		null, // storeUrls
		null, // accountSnapshot
		null, // accountCheckedAt
		null, // publishedAt
		null, // archivedAt
		input.actorId, // createdById
		now, // createdAt
		now, // updatedAt
		null, // inviteSettings (the defaults)
	]
	const insert = db.insert(CustomerApp).select(
		sql`select ${sql.join(
			values.map((value) => sql`${value}`),
			sql`, `,
		)} where ${
			bindingChanged
				? bindingIs(organization.id, identity.binding)
				: // Adopted: still the stored text create read, so an identity
					// cleared or replaced meanwhile is not adopted blindly.
					sql`EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."id" = ${organization.id} AND "Organization"."customerApp" = ${organization.customerApp})`
		}`,
	)
	try {
		if (bindingChanged) await db.batch([guarded.statement, insert])
		else await insert
	} catch (error) {
		// Only a concurrent create that hit the unique indexes (organization
		// or slug) is an answer; anything else is a real failure.
		if (!isUniqueConstraintError(error)) throw error
		return fail('app_exists', 'This organization already has an app.')
	}
	const created = await loadApp(appId)
	if (!created) {
		return bindingChanged ? refusedBinding(guarded) : identityChanged()
	}
	if (bindingChanged) await purgeSite(organization)
	return { ok: true, appId }
}

function listingText(input: { subtitle?: string; description?: string }) {
	return {
		subtitle: (input.subtitle ?? '').trim().slice(0, 80),
		description: (input.description ?? '').trim().slice(0, 4_000),
	}
}

export type UpdateAppInput = {
	appId: string
	displayName?: string
	iosBundleId?: string
	androidPackage?: string
	marketingVersion?: string
	iconBackground?: string
	publisher?: CustomerAppPublisher
	/** `null` clears it. Stored in the binding. */
	appleTeamId?: string | null
	/** Stored in the binding. */
	androidSha256?: string[]
	listingText?: { subtitle?: string; description?: string }
	storeUrls?: Partial<Record<CustomerAppStore, string | null>>
}

export async function updateCustomerApp(
	input: UpdateAppInput,
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(input.appId)
	if (!app) return fail('not_found', 'App not found.')
	const organization = await loadOrganization(app.organizationId)
	if (!organization) return fail('not_found', 'App not found.')

	// Identity: the organization's binding.
	const current = readCustomerAppBinding(organization.customerApp)
	const nextIos = input.iosBundleId?.trim() || current?.iosBundleId
	const nextAndroid = input.androidPackage?.trim() || current?.androidPackage
	let nextBinding: CustomerAppBinding | null = null
	const identityTouched =
		input.iosBundleId !== undefined ||
		input.androidPackage !== undefined ||
		input.appleTeamId !== undefined ||
		input.androidSha256 !== undefined
	if (identityTouched) {
		if (!nextIos || !nextAndroid) {
			return fail(
				'identity_missing',
				'Enter the iOS bundle id and the Android package.',
			)
		}
		if (
			identifiersLocked(app) &&
			current &&
			(nextIos !== current.iosBundleId ||
				nextAndroid !== current.androidPackage)
		) {
			return fail(
				'identifiers_locked',
				'Bundle ids cannot change after the app was published.',
			)
		}
		const checked = await checkedBinding(organization.id, {
			iosBundleId: nextIos,
			androidPackage: nextAndroid,
			appleTeamId:
				input.appleTeamId === undefined
					? (current?.appleTeamId ?? null)
					: input.appleTeamId?.trim() || null,
			androidSha256:
				input.androidSha256 === undefined
					? (current?.androidSha256 ?? [])
					: input.androidSha256.map((value) => value.trim()).filter(Boolean),
		})
		if (!checked.ok) return checked
		if (JSON.stringify(checked.binding) !== JSON.stringify(current)) {
			nextBinding = checked.binding
		}
	}

	// The registry row.
	const set: Partial<typeof CustomerApp.$inferInsert> = {}
	if (input.displayName !== undefined) {
		const parsed = displayNameSchema.safeParse(input.displayName)
		if (!parsed.success) {
			return fail('invalid', 'displayName: 1 to 30 characters.')
		}
		set.displayName = parsed.data
	}
	if (input.marketingVersion !== undefined) {
		const parsed = marketingVersionSchema.safeParse(input.marketingVersion)
		if (!parsed.success) return fail('invalid', 'marketingVersion: use 1.2.0.')
		set.marketingVersion = parsed.data
	}
	if (input.iconBackground !== undefined) {
		const parsed = iconBackgroundSchema.safeParse(input.iconBackground)
		if (!parsed.success) return fail('invalid', 'iconBackground: use #RRGGBB.')
		set.iconBackground = parsed.data
	}
	if (input.publisher !== undefined) set.publisher = input.publisher
	if (input.listingText !== undefined) {
		set.listingText = JSON.stringify(listingText(input.listingText))
	}
	if (input.storeUrls !== undefined) {
		const parsed = storeUrlsSchema.safeParse({
			...readStoreUrls(app.storeUrls),
			...input.storeUrls,
		})
		if (!parsed.success) {
			return isAppStoreLinkWithoutId(input.storeUrls.app_store)
				? fail(
						'app_store_link_without_id',
						'Use the App Store link with the app id (…/id123456789).',
					)
				: fail('invalid_store_url', 'Not a valid store link.')
		}
		set.storeUrls = JSON.stringify(parsed.data)
	}
	const previousUrls = readStoreUrls(app.storeUrls)
	const nextUrls = set.storeUrls ? readStoreUrls(set.storeUrls) : previousUrls
	const finalIos = nextBinding?.iosBundleId ?? current?.iosBundleId
	const finalAndroid = nextBinding?.androidPackage ?? current?.androidPackage
	// The website links to the Play listing and health reads the bound
	// package: they must be the same app.
	if (
		(set.storeUrls !== undefined || nextBinding) &&
		nextUrls.play_store &&
		finalAndroid &&
		new URL(nextUrls.play_store).searchParams.get('id') !== finalAndroid
	) {
		return fail(
			'store_url_mismatch',
			'The Google Play link is for another package.',
		)
	}

	// Health and reviews read for the old id or link are dropped in the same
	// commit as the change, so no reader sees a new link beside old health.
	// A save that sets links commits only while the stored links are the
	// ones it compared with (another save may have replaced them meanwhile).
	const linksRead =
		set.storeUrls !== undefined
			? sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."id" = ${app.id} AND "CustomerApp"."storeUrls" IS ${app.storeUrls})`
			: undefined
	const changed = {
		app_store: {
			identity: Boolean(current) && finalIos !== current?.iosBundleId,
			link: nextUrls.app_store !== previousUrls.app_store,
		},
		play_store: {
			identity: Boolean(current) && finalAndroid !== current?.androidPackage,
			link: nextUrls.play_store !== previousUrls.play_store,
		},
	}

	if (nextBinding) {
		// The identity, the registry fields and the stale health commit
		// together. The binding write re-checks the publication lock and
		// uniqueness at commit time; the rest applies only if it went through.
		const binding = nextBinding
		const linksSet = set.storeUrls !== undefined
		const guarded = guardedBindingUpdate({
			organizationId: organization.id,
			binding,
			// A draft deleted meanwhile takes no identity with it.
			appId: app.id,
			// The binding the deletes were computed from must still be stored.
			read: { binding: organization.customerApp },
			// Runs after the registry update below: the links are this save's
			// only if that update applied (see `linksOk`).
			also: linksSet
				? sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."id" = ${app.id} AND "CustomerApp"."storeUrls" IS ${set.storeUrls})`
				: undefined,
		})
		// Everything before the binding write carries its conditions and sees
		// the state it is checked against (nothing here changes the
		// organization row or the publish lock), so all of it applies exactly
		// when the write does. Never "the stored ids are ours" after the
		// write: another save of the same ids matches that while this one was
		// refused.
		const pre = guarded.precondition
		// Links: unchanged since the read, or already exactly this save's
		// (another save wrote the same links: nothing of theirs is lost).
		const linksOk = linksSet
			? sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."id" = ${app.id} AND ("CustomerApp"."storeUrls" IS ${app.storeUrls} OR "CustomerApp"."storeUrls" IS ${set.storeUrls}))`
			: undefined
		const onlyIdentity = {
			app_store: { identity: changed.app_store.identity, link: false },
			play_store: { identity: changed.play_store.identity, link: false },
		}
		const onlyLinks = {
			app_store: { identity: false, link: changed.app_store.link },
			play_store: { identity: false, link: changed.play_store.link },
		}
		const [first, ...rest] = [
			// Health read for the links this save replaces: only while they
			// are still stored (another save's links keep their health).
			...staleStoreHealthDeletes({
				app: { appId: app.id },
				changed: onlyLinks,
				applied: and(pre, linksRead),
			}),
			...staleStoreHealthDeletes({
				app: { appId: app.id },
				changed: onlyIdentity,
				applied: and(pre, linksOk),
			}),
			...(Object.keys(set).length > 0
				? [
						db
							.update(CustomerApp)
							.set(set)
							.where(and(eq(CustomerApp.id, app.id), pre, linksOk)),
					]
				: []),
			guarded.statement,
		]
		const results = await db.batch([first!, ...rest])
		const written = results.at(-1) as Array<{ id: string }>
		if (written.length === 0) return refusedBinding(guarded)
	} else if (Object.keys(set).length > 0) {
		// The deletes run first and both check the links this save read: in
		// one batch they see the same state, so they apply together or not.
		const [first, ...rest] = [
			...staleStoreHealthDeletes({
				app: { appId: app.id },
				changed,
				applied: linksRead,
			}),
			db
				.update(CustomerApp)
				.set(set)
				.where(and(eq(CustomerApp.id, app.id), linksRead))
				.returning({ id: CustomerApp.id }),
		]
		const results = await db.batch([first!, ...rest])
		const updated = results.at(-1) as Array<{ id: string }>
		if (updated.length === 0) {
			return (await loadApp(app.id))
				? linksChanged()
				: fail('not_found', 'App not found.')
		}
	}
	if (identityTouched || set.storeUrls !== undefined) {
		await purgeSite(organization)
	}
	return { ok: true, appId: app.id }
}

/**
 * Records that the app is live in a store. From then on the bundle id and the
 * package are frozen and the app can no longer be deleted, only archived.
 */
export async function markCustomerAppPublished(
	appId: string,
	now = Date.now(),
	options: {
		/**
		 * Automatic publishing: commit only while the organization's binding
		 * and data region and the app's store links are exactly these stored
		 * values (what the store read used). Admin's manual publish leaves it
		 * out.
		 */
		expect?: {
			binding: string | null
			storeUrls: string | null
			dataRegion: string
		}
	} = {},
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(appId)
	if (!app) return fail('not_found', 'App not found.')
	if (app.publishedAt) return { ok: true, appId }
	// One conditional write: not archived, not yet published, and the
	// organization has a readable identity at commit time. Publishing freezes
	// the ids, so they must exist first (a published app without them could
	// never be given one on the Details form).
	const [published] = await db
		.update(CustomerApp)
		.set({ status: 'published', publishedAt: new Date(now) })
		.where(
			and(
				eq(CustomerApp.id, appId),
				isNull(CustomerApp.publishedAt),
				sql`${CustomerApp.status} <> 'archived'`,
				sql`EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."id" = ${CustomerApp.organizationId} AND "Organization"."customerApp" IS NOT NULL AND json_valid("Organization"."customerApp") AND json_extract("Organization"."customerApp", '$.iosBundleId') IS NOT NULL AND json_extract("Organization"."customerApp", '$.androidPackage') IS NOT NULL)`,
				...(options.expect
					? [
							sql`${CustomerApp.storeUrls} IS ${options.expect.storeUrls}`,
							sql`EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."id" = ${CustomerApp.organizationId} AND "Organization"."customerApp" IS ${options.expect.binding} AND "Organization"."dataRegion" IS ${options.expect.dataRegion})`,
						]
					: []),
			),
		)
		.returning({ id: CustomerApp.id })
	if (published) return { ok: true, appId }
	const latest = await loadApp(appId)
	if (!latest) return fail('not_found', 'App not found.')
	if (latest.publishedAt) return { ok: true, appId }
	if (latest.status === 'archived') {
		return fail('archived', 'Restore the app before publishing it.')
	}
	if (options.expect) {
		return fail(
			'identity_changed',
			'The app ids or store links changed; the next store read decides.',
		)
	}
	return fail(
		'identity_missing',
		'Enter the iOS bundle id and the Android package first.',
	)
}

/**
 * Deleting is allowed only before the first publish; afterwards the app is
 * archived. The organization's binding stays: it is the site's app identity,
 * cleared on Admin's organization Customer app page.
 */
export async function deleteCustomerApp(
	appId: string,
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(appId)
	if (!app) return fail('not_found', 'App not found.')
	if (!canDeleteApp(app)) {
		return fail(
			'already_published',
			'This app was published, so it cannot be deleted. Archive it instead.',
		)
	}
	// Conditional on still being unpublished at commit time: a publish that
	// lands between the check and the delete keeps the app (and its builds).
	const [deleted] = await db
		.delete(CustomerApp)
		.where(and(eq(CustomerApp.id, appId), isNull(CustomerApp.publishedAt)))
		.returning({ id: CustomerApp.id })
	if (!deleted) {
		return (await loadApp(appId))
			? fail(
					'already_published',
					'This app was published, so it cannot be deleted. Archive it instead.',
				)
			: fail('not_found', 'App not found.')
	}
	return { ok: true, appId }
}

/** Archived apps take no builds and serve no build config. */
export async function archiveCustomerApp(
	appId: string,
	archived: boolean,
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(appId)
	if (!app) return fail('not_found', 'App not found.')
	await db
		.update(CustomerApp)
		.set(
			archived
				? { status: 'archived', archivedAt: new Date() }
				: {
						// Read at commit time, not from the row loaded above.
						status: sql`CASE WHEN ${CustomerApp.publishedAt} IS NOT NULL THEN 'published' ELSE 'draft' END`,
						archivedAt: null,
					},
		)
		.where(eq(CustomerApp.id, appId))
	return { ok: true, appId }
}

export async function saveAccountSnapshot(
	appId: string,
	snapshot: AccountSnapshot,
	now = Date.now(),
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(appId)
	if (!app) return fail('not_found', 'App not found.')
	await db
		.update(CustomerApp)
		.set({
			accountSnapshot: JSON.stringify(snapshot),
			accountCheckedAt: new Date(now),
		})
		.where(eq(CustomerApp.id, appId))
	return { ok: true, appId }
}

// ---------------------------------------------------------------------------
// Builds
// ---------------------------------------------------------------------------

function appBase(): string {
	return readLiveEnv('BASE_URL').replace(/\/$/, '')
}

async function dispatchBuild(
	app: AppRow,
	build: typeof CustomerAppBuild.$inferSelect,
): Promise<{ ok: true } | ServiceFailure> {
	let started: Awaited<
		ReturnType<ReturnType<typeof getCustomerAppAdapters>['build']['start']>
	>
	try {
		const pipelineToken = getUsableCustomerAppPipelineToken()
		started = await getCustomerAppAdapters().build.start({
			appId: app.id,
			buildId: build.id,
			slug: app.slug,
			release: build.release,
			platform: build.platform,
			configUrl: `${appBase()}/resources/customer-app/config?slug=${encodeURIComponent(app.slug)}`,
			callbackUrl: `${appBase()}/resources/customer-app/build-callback`,
			callbackAuthorization: pipelineToken
				? `Bearer ${customerAppBuildCallbackToken(build.id, pipelineToken)}`
				: null,
		})
	} catch (error) {
		// The pipeline refused or could not be reached: the job never started,
		// so it is a failed build that Retry may start again.
		const reason =
			error instanceof Error && /^[a-z0-9_]{1,60}$/.test(error.message)
				? error.message
				: 'pipeline_unreachable'
		await db
			.update(CustomerAppBuild)
			.set({
				status: 'failed',
				error: reason,
				finishedAt: new Date(),
				dispatchedAt: null,
			})
			// Only while still queued: a cancel during the dispatch keeps its
			// status and reason (Retry starts either one again).
			.where(
				and(
					eq(CustomerAppBuild.id, build.id),
					eq(CustomerAppBuild.status, 'queued'),
				),
			)
		return fail(reason, 'The build pipeline did not accept this build.')
	}
	if (!started.dispatched) {
		// Only recorded (no pipeline): releasing the claim is required, or the
		// next start would skip this row as already dispatched. If that write
		// fails, this platform is reported as failed, not as started.
		try {
			await db
				.update(CustomerAppBuild)
				.set({ dispatchedAt: null })
				.where(
					and(
						eq(CustomerAppBuild.id, build.id),
						eq(CustomerAppBuild.status, 'queued'),
					),
				)
		} catch {
			return fail(
				'claim_not_released',
				'The build was recorded but not released for the next start. Cancel it, then retry.',
			)
		}
		return { ok: true }
	}
	// Accepted. Writing the metadata is best effort and separate: a failure
	// here must not turn an accepted job into a refusal. It never moves the
	// status and only fills gaps: a callback may already have set `running`
	// with its own ids, which win.
	try {
		await db
			.update(CustomerAppBuild)
			.set({
				externalBuildId: sql`coalesce(${CustomerAppBuild.externalBuildId}, ${started.externalBuildId})`,
				logUrl: sql`coalesce(${CustomerAppBuild.logUrl}, ${started.logUrl})`,
			})
			.where(
				and(
					eq(CustomerAppBuild.id, build.id),
					inArray(CustomerAppBuild.status, ['queued', 'running']),
				),
			)
	} catch (error) {
		console.error(
			'customer-app: build accepted but its metadata was not saved',
			{
				buildId: build.id,
				error: error instanceof Error ? error.name : 'unknown',
			},
		)
	}
	return { ok: true }
}

/** The app exists and is not archived, checked inside a claim's write. */
function appBuildable(appId: string) {
	return sql`EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."id" = ${appId} AND "CustomerApp"."status" <> 'archived')`
}

/**
 * Claims one platform's build row for a dispatch, atomically, so two starts
 * never dispatch the same job:
 *
 * - none yet: insert it (a concurrent insert loses on the unique index);
 * - queued but only recorded (`dispatchedAt` null): claim it;
 * - failed or cancelled: requeue it (`attempts` counts);
 * - queued and dispatched, running or succeeded: leave it.
 *
 * Every claim also requires the app to be buildable at commit time, so an
 * archive that lands after Start read the app stops the dispatch.
 *
 * Returns the row to dispatch, the id of a build left alone, or `archived`.
 */
async function claimBuild(
	input: {
		appId: string
		release: string
		platform: CustomerAppPlatform
		dataRegion: string
		actorId: string | null
	},
	retried = false,
): Promise<
	| { dispatch: typeof CustomerAppBuild.$inferSelect }
	| { existingId: string }
	| { archived: true }
> {
	const [existing] = await db
		.select()
		.from(CustomerAppBuild)
		.where(
			and(
				eq(CustomerAppBuild.appId, input.appId),
				eq(CustomerAppBuild.release, input.release),
				eq(CustomerAppBuild.platform, input.platform),
			),
		)
		.limit(1)
	const now = new Date()
	if (!existing) {
		// An insert-select, so the row exists only if the app is still
		// buildable. Values in the table's column order.
		const values = [
			createId(), // id
			input.appId, // appId
			input.release, // release
			input.platform, // platform
			'queued', // status
			1, // attempts
			null, // externalBuildId
			null, // logUrl
			now.getTime(), // dispatchedAt
			input.dataRegion, // dataRegion
			null, // error
			input.actorId, // startedById
			now.getTime(), // createdAt
			now.getTime(), // updatedAt
			null, // finishedAt
		]
		try {
			const [created] = await db
				.insert(CustomerAppBuild)
				.select(
					sql`select ${sql.join(
						values.map((value) => sql`${value}`),
						sql`, `,
					)} where ${appBuildable(input.appId)}`,
				)
				.returning()
			return created ? { dispatch: created } : lostClaim(input)
		} catch (error) {
			// Another start inserted it first: look again (once).
			if (retried || !isUniqueConstraintError(error)) throw error
			return claimBuild(input, true)
		}
	}
	if (existing.status === 'queued' && existing.dispatchedAt === null) {
		const [claimed] = await db
			.update(CustomerAppBuild)
			.set({
				dispatchedAt: now,
				dataRegion: input.dataRegion,
				startedById: input.actorId,
			})
			.where(
				and(
					eq(CustomerAppBuild.id, existing.id),
					eq(CustomerAppBuild.status, 'queued'),
					isNull(CustomerAppBuild.dispatchedAt),
					appBuildable(input.appId),
				),
			)
			.returning()
		return claimed ? { dispatch: claimed } : lostClaim(input)
	}
	if (existing.status === 'failed' || existing.status === 'cancelled') {
		const [requeued] = await db
			.update(CustomerAppBuild)
			.set({
				// A new id per attempt: callbacks of the cancelled or failed run
				// (signed for the old id) find nothing and cannot touch this one.
				id: createId(),
				status: 'queued',
				attempts: sql`${CustomerAppBuild.attempts} + 1`,
				error: null,
				finishedAt: null,
				externalBuildId: null,
				logUrl: null,
				dispatchedAt: now,
				// The attempt's time: the rebuild warning and the history order
				// read `createdAt`, and a retried release is a new attempt.
				createdAt: now,
				dataRegion: input.dataRegion,
				startedById: input.actorId,
			})
			.where(
				and(
					eq(CustomerAppBuild.id, existing.id),
					inArray(CustomerAppBuild.status, ['failed', 'cancelled']),
					appBuildable(input.appId),
				),
			)
			.returning()
		return requeued ? { dispatch: requeued } : lostClaim(input)
	}
	return { existingId: existing.id }
}

/**
 * A claim that wrote nothing: the app was archived meanwhile, or another
 * start claimed the slot first (a retry gives it a new id). Reads the slot
 * again, so the answer names the build that exists now.
 */
async function lostClaim(input: {
	appId: string
	release: string
	platform: CustomerAppPlatform
}): Promise<{ existingId: string } | { archived: true }> {
	const app = await loadApp(input.appId)
	if (!app || !canBuildApp(app)) return { archived: true }
	const [current] = await db
		.select({ id: CustomerAppBuild.id })
		.from(CustomerAppBuild)
		.where(
			and(
				eq(CustomerAppBuild.appId, input.appId),
				eq(CustomerAppBuild.release, input.release),
				eq(CustomerAppBuild.platform, input.platform),
			),
		)
		.limit(1)
	if (!current) throw new Error('customer-app: build slot vanished')
	return { existingId: current.id }
}

/**
 * One app, one release, both platforms by default. A build already queued,
 * running or succeeded for that release is left alone; a failed or cancelled
 * one is retried on the same row (`attempts` counts).
 */
export async function startAppBuild(input: {
	appId: string
	release: string
	platforms?: CustomerAppPlatform[]
	actorId: string | null
}): Promise<
	ServiceResult<{
		buildIds: string[]
		/** Platforms that did not start while another one did. */
		failedPlatforms: CustomerAppPlatform[]
	}>
> {
	const release = releaseSchema.safeParse(input.release)
	if (!release.success) {
		return fail('invalid_release', 'Use a release name such as 1.2.0-1.')
	}
	const app = await loadApp(input.appId)
	if (!app) return fail('not_found', 'App not found.')
	if (!canBuildApp(app)) {
		return fail('archived', 'Archived apps cannot be built.')
	}
	const organization = await loadOrganization(app.organizationId)
	if (!organization || !readCustomerAppBinding(organization.customerApp)) {
		return fail(
			'identity_missing',
			'Enter the iOS bundle id and the Android package first.',
		)
	}
	const platforms = input.platforms?.length
		? [...new Set(input.platforms)]
		: [...CUSTOMER_APP_PLATFORMS]

	const buildIds: string[] = []
	const failedPlatforms: CustomerAppPlatform[] = []
	let failure: ServiceFailure | null = null
	for (const platform of platforms) {
		const claim = await claimBuild({
			appId: app.id,
			release: release.data,
			platform,
			dataRegion: organization.dataRegion,
			actorId: input.actorId,
		})
		if ('archived' in claim) {
			failure = fail('archived', 'Archived apps cannot be built.')
			failedPlatforms.push(platform)
			continue
		}
		if ('existingId' in claim) {
			buildIds.push(claim.existingId)
			continue
		}
		buildIds.push(claim.dispatch.id)
		const dispatched = await dispatchBuild(app, claim.dispatch)
		if (!dispatched.ok) {
			failure = dispatched
			failedPlatforms.push(platform)
		}
	}
	// A failure is the answer only when nothing started: otherwise one platform
	// is already building and the failed one is retried by itself.
	if (failure && failedPlatforms.length === platforms.length) return failure
	return { ok: true, buildIds, failedPlatforms }
}

async function buildEach(
	jobs: Array<{ appId: string; platforms?: CustomerAppPlatform[] }>,
	release: string,
	actorId: string | null,
) {
	const outcomes: BuildOutcome[] = []
	for (const job of jobs) {
		try {
			const result = await startAppBuild({
				appId: job.appId,
				release,
				platforms: job.platforms,
				actorId,
			})
			outcomes.push(
				result.ok
					? {
							appId: job.appId,
							ok: true,
							buildIds: result.buildIds,
							...(result.failedPlatforms.length > 0
								? { failedPlatforms: result.failedPlatforms }
								: {}),
						}
					: {
							appId: job.appId,
							ok: false,
							code: result.code,
							message: result.message,
						},
			)
		} catch {
			outcomes.push({
				appId: job.appId,
				ok: false,
				code: 'unexpected',
				message: 'This build could not be started.',
			})
		}
	}
	return { outcomes, summary: summarizeRelease(outcomes) }
}

/**
 * A release across many apps. Every app is built on its own: one failure does
 * not stop the others, and the report says which apps failed so each is
 * retried by itself.
 */
export async function startRelease(input: {
	appIds: string[]
	release: string
	actorId: string | null
}) {
	return buildEach(
		[...new Set(input.appIds)].map((appId) => ({ appId })),
		input.release,
		input.actorId,
	)
}

/**
 * Retry the failed builds of a release, each app on its own. Apps named in
 * `appIds` are retried even when they failed before any build row existed
 * (no identity yet, say): starting them again skips what is already queued,
 * running or done.
 */
export async function retryFailedBuilds(input: {
	release: string
	appIds?: string[]
	actorId: string | null
}) {
	const parsed = releaseSchema.safeParse(input.release)
	if (!parsed.success) {
		return buildEach([], input.release, input.actorId)
	}
	const release = parsed.data
	const failed = await db
		.select({ appId: CustomerAppBuild.appId })
		.from(CustomerAppBuild)
		.where(
			and(
				eq(CustomerAppBuild.release, release),
				inArray(CustomerAppBuild.status, ['failed', 'cancelled']),
			),
		)
	// Every platform of each app: a release builds both, and a platform that
	// failed before it had a row (its claim threw) must be retried too.
	// Starting again leaves queued, running and succeeded builds alone, so
	// only the failed, cancelled and missing ones run.
	const apps = new Set(
		failed
			.map((row) => row.appId)
			.filter((appId) => !input.appIds || input.appIds.includes(appId)),
	)
	for (const appId of input.appIds ?? []) apps.add(appId)
	return buildEach(
		[...apps].map((appId) => ({ appId })),
		release,
		input.actorId,
	)
}

const STATUS_RANK: Record<CustomerAppBuildStatus, number> = {
	queued: 0,
	running: 1,
	succeeded: 2,
	failed: 2,
	cancelled: 2,
}

/** Status callback from the pipeline. Never moves a build backwards or out of a finished state. */
export async function applyBuildCallback(
	input: {
		buildId: string
		status: CustomerAppBuildStatus
		externalBuildId?: string | null
		logUrl?: string | null
		error?: string | null
	},
	reread = false,
): Promise<ServiceResult<{ status: CustomerAppBuildStatus }>> {
	const [build] = await db
		.select()
		.from(CustomerAppBuild)
		.where(eq(CustomerAppBuild.id, input.buildId))
		.limit(1)
	if (!build) return fail('not_found', 'Build not found.')
	if (
		STATUS_RANK[build.status] === 2 ||
		STATUS_RANK[input.status] < STATUS_RANK[build.status]
	) {
		return { ok: true, status: build.status }
	}
	const finished = STATUS_RANK[input.status] === 2
	const [updated] = await db
		.update(CustomerAppBuild)
		.set({
			status: input.status,
			externalBuildId: input.externalBuildId ?? build.externalBuildId,
			logUrl: safeLogUrl(input.logUrl) ?? build.logUrl,
			error:
				input.status === 'failed'
					? (input.error ?? 'build_failed')
							.replace(/[^a-z0-9_]/gi, '_')
							.slice(0, 60)
					: null,
			finishedAt: finished ? new Date() : null,
		})
		// Only from the status read above: a cancel that lands in between wins.
		.where(
			and(
				eq(CustomerAppBuild.id, build.id),
				eq(CustomerAppBuild.status, build.status),
			),
		)
		.returning({ status: CustomerAppBuild.status })
	if (!updated) {
		// Another write won (a `running` callback, a cancel, a retry's new id).
		// Judge this callback once more against what is there now: `succeeded`
		// still applies over `running`; a finished build or a replaced
		// attempt (its id is gone) stays protected by the checks above.
		if (!reread) return applyBuildCallback(input, true)
		const [latest] = await db
			.select({ status: CustomerAppBuild.status })
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.id, build.id))
			.limit(1)
		if (!latest) return fail('not_found', 'Build not found.')
		return { ok: true, status: latest.status }
	}
	return { ok: true, status: input.status }
}

/**
 * Recovery for a build that will never report back (its pipeline run died, or
 * the pipeline token that signed its callbacks was revoked): a platform admin
 * cancels it, and Retry then starts it again under a new build id. Only a
 * queued or running build; a finished one is left alone. A late callback of
 * the cancelled run cannot reopen it (finished states never move).
 */
export async function cancelBuild(input: {
	appId: string
	buildId: string
	now?: number
}): Promise<ServiceResult<{ buildId: string }>> {
	const [cancelled] = await db
		.update(CustomerAppBuild)
		.set({
			status: 'cancelled',
			error: 'cancelled_by_admin',
			finishedAt: new Date(input.now ?? Date.now()),
		})
		.where(
			and(
				eq(CustomerAppBuild.id, input.buildId),
				eq(CustomerAppBuild.appId, input.appId),
				inArray(CustomerAppBuild.status, ['queued', 'running']),
			),
		)
		.returning({ id: CustomerAppBuild.id })
	if (cancelled) return { ok: true, buildId: cancelled.id }
	const [build] = await db
		.select({ id: CustomerAppBuild.id })
		.from(CustomerAppBuild)
		.where(
			and(
				eq(CustomerAppBuild.id, input.buildId),
				eq(CustomerAppBuild.appId, input.appId),
			),
		)
		.limit(1)
	return build
		? fail('build_finished', 'Only a queued or running build can be cancelled.')
		: fail('not_found', 'Build not found.')
}

/** A build log link Admin may show: https on Expo, or the configured GitHub repo's actions. */
export function safeLogUrl(raw: string | null | undefined): string | null {
	if (!raw) return null
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return null
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null
	const host = url.hostname.toLowerCase()
	if (host === 'expo.dev' || host.endsWith('.expo.dev')) return url.toString()
	if (host !== 'github.com') return null
	const repo = readLiveEnv('CUSTOMER_APP_BUILD_REPO')
	if (
		/^[\w.-]+\/[\w.-]+$/.test(repo) &&
		url.pathname.startsWith(`/${repo}/actions/`)
	) {
		return url.toString()
	}
	return null
}

// ---------------------------------------------------------------------------
// Build config (what `apps/customer/tenants/<slug>.json` holds)
// ---------------------------------------------------------------------------

function stripScheme(value: string) {
	return value.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

function platformEndpoints() {
	const base = readLiveEnv('BASE_URL')
	let appUrl = 'localhost:3001'
	let local = true
	try {
		const url = new URL(base)
		appUrl = url.host
		local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname)
	} catch {
		// Keep the local defaults.
	}
	return {
		appUrl,
		brandDomain: local ? getLocalDomain() : getBrandDomain(),
		tenantApiUs: stripScheme(readLiveEnv('TENANT_API_URL')) || 'localhost:3007',
		tenantApiKsa:
			stripScheme(readLiveEnv('TENANT_API_URL_KSA')) || 'localhost:3009',
	}
}

/**
 * The build config for an app slug, or null (no app, archived, or no
 * identity). Public branding, ids and endpoints only: never a credential.
 */
export async function loadBuildConfig(slug: string) {
	const [app] = await db
		.select()
		.from(CustomerApp)
		.where(eq(CustomerApp.slug, slug))
		.limit(1)
	if (!app || !canBuildApp(app)) return null
	const organization = await loadOrganization(app.organizationId)
	if (!organization) return null
	const binding = readCustomerAppBinding(organization.customerApp)
	if (!binding) return null
	const site = organizationSiteAddress(organization)
	return buildCustomerAppConfig(
		{
			slug: app.slug,
			displayName: app.displayName,
			marketingVersion: app.marketingVersion,
			iconBackground: app.iconBackground,
		},
		binding,
		{
			slug: organization.slug,
			dataRegion: organization.dataRegion,
			siteHost: site.host,
			siteOrigin: site.origin,
		},
		platformEndpoints(),
	)
}
