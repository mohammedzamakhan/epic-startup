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
	DISPLAY_NAME_MAX,
	displayNameSchema,
	iconBackgroundSchema,
	identifiersLocked,
	iosBundleIdSchema,
	marketingVersionSchema,
	readCustomerAppBinding,
	readStoreUrls,
	releaseSchema,
	storeUrlsSchema,
	suggestAppIdentifiers,
	summarizeRelease,
} from '@repo/common/customer-app'
import { findIdentityConflict } from '@repo/common/customer-app-server'
import { resolveEmailTheme } from '@repo/common/email-theme'
import { getBrandDomain, getLocalDomain } from '@repo/config/brand'
import {
	and,
	CustomerApp,
	CustomerAppBuild,
	db,
	eq,
	inArray,
	Organization,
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
		slug: organization.slug,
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

async function writeBinding(
	organization: Pick<OrganizationRow, 'id' | 'slug'>,
	binding: CustomerAppBinding,
) {
	await db
		.update(Organization)
		.set({ customerApp: JSON.stringify(binding), updatedAt: new Date() })
		.where(eq(Organization.id, organization.id))
	// Sites serves the association files from the cached site payload.
	await purgeOrganizationSiteCache(organization.id, organization.slug).catch(
		() => false,
	)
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

	const [slugTaken] = await db
		.select({ id: CustomerApp.id })
		.from(CustomerApp)
		.where(eq(CustomerApp.slug, slug.data))
		.limit(1)
	if (slugTaken) {
		return fail('slug_taken', 'This app slug is already used by another app.')
	}

	let appId: string
	try {
		const [created] = await db
			.insert(CustomerApp)
			.values({
				organizationId: organization.id,
				slug: slug.data,
				displayName: displayName.data,
				iconBackground: iconBackground.data,
				publisher: input.publisher ?? 'platform',
				listingText: input.listingText
					? JSON.stringify(listingText(input.listingText))
					: null,
				createdById: input.actorId,
			})
			.returning({ id: CustomerApp.id })
		appId = created!.id
	} catch {
		// A concurrent create hit the unique indexes (organization or slug).
		return fail('app_exists', 'This organization already has an app.')
	}
	if (JSON.stringify(current) !== JSON.stringify(identity.binding)) {
		await writeBinding(organization, identity.binding)
	}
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
			return fail('invalid_store_url', 'Not a valid store link.')
		}
		set.storeUrls = JSON.stringify(parsed.data)
	}

	if (Object.keys(set).length > 0) {
		await db.update(CustomerApp).set(set).where(eq(CustomerApp.id, app.id))
	}
	if (nextBinding) await writeBinding(organization, nextBinding)
	return { ok: true, appId: app.id }
}

/**
 * Records that the app is live in a store. From then on the bundle id and the
 * package are frozen and the app can no longer be deleted, only archived.
 */
export async function markCustomerAppPublished(
	appId: string,
	now = Date.now(),
): Promise<ServiceResult<{ appId: string }>> {
	const app = await loadApp(appId)
	if (!app) return fail('not_found', 'App not found.')
	if (app.status === 'archived') {
		return fail('archived', 'Restore the app before publishing it.')
	}
	if (!app.publishedAt) {
		await db
			.update(CustomerApp)
			.set({ status: 'published', publishedAt: new Date(now) })
			.where(eq(CustomerApp.id, appId))
	}
	return { ok: true, appId }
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
	await db.delete(CustomerApp).where(eq(CustomerApp.id, appId))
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
						status: app.publishedAt ? 'published' : 'draft',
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
	try {
		const pipelineToken = getUsableCustomerAppPipelineToken()
		const started = await getCustomerAppAdapters().build.start({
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
		await db
			.update(CustomerAppBuild)
			.set({
				externalBuildId: started.externalBuildId,
				logUrl: started.logUrl,
				status: 'queued',
				error: null,
			})
			.where(eq(CustomerAppBuild.id, build.id))
		return { ok: true }
	} catch (error) {
		const reason =
			error instanceof Error && /^[a-z0-9_]{1,60}$/.test(error.message)
				? error.message
				: 'pipeline_unreachable'
		await db
			.update(CustomerAppBuild)
			.set({ status: 'failed', error: reason, finishedAt: new Date() })
			.where(eq(CustomerAppBuild.id, build.id))
		return fail(reason, 'The build pipeline did not accept this build.')
	}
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
}): Promise<ServiceResult<{ buildIds: string[] }>> {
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
	let failure: ServiceFailure | null = null
	for (const platform of platforms) {
		const [existing] = await db
			.select()
			.from(CustomerAppBuild)
			.where(
				and(
					eq(CustomerAppBuild.appId, app.id),
					eq(CustomerAppBuild.release, release.data),
					eq(CustomerAppBuild.platform, platform),
				),
			)
			.limit(1)
		if (
			existing &&
			(existing.status === 'queued' ||
				existing.status === 'running' ||
				existing.status === 'succeeded')
		) {
			buildIds.push(existing.id)
			continue
		}
		let build: typeof CustomerAppBuild.$inferSelect
		if (existing) {
			const [updated] = await db
				.update(CustomerAppBuild)
				.set({
					status: 'queued',
					attempts: existing.attempts + 1,
					error: null,
					finishedAt: null,
					dataRegion: organization.dataRegion,
					startedById: input.actorId,
				})
				.where(eq(CustomerAppBuild.id, existing.id))
				.returning()
			build = updated!
		} else {
			const [created] = await db
				.insert(CustomerAppBuild)
				.values({
					appId: app.id,
					release: release.data,
					platform,
					status: 'queued',
					dataRegion: organization.dataRegion,
					startedById: input.actorId,
				})
				.returning()
			build = created!
		}
		buildIds.push(build.id)
		const dispatched = await dispatchBuild(app, build)
		if (!dispatched.ok) failure = dispatched
	}
	if (failure) return failure
	return { ok: true, buildIds }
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
					? { appId: job.appId, ok: true, buildIds: result.buildIds }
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

/** Retry only the failed builds of a release, each app on its own. */
export async function retryFailedBuilds(input: {
	release: string
	appIds?: string[]
	actorId: string | null
}) {
	const failed = await db
		.select({
			appId: CustomerAppBuild.appId,
			platform: CustomerAppBuild.platform,
		})
		.from(CustomerAppBuild)
		.where(
			and(
				eq(CustomerAppBuild.release, input.release),
				inArray(CustomerAppBuild.status, ['failed', 'cancelled']),
			),
		)
	const byApp = new Map<string, CustomerAppPlatform[]>()
	for (const row of failed) {
		if (input.appIds && !input.appIds.includes(row.appId)) continue
		byApp.set(row.appId, [...(byApp.get(row.appId) ?? []), row.platform])
	}
	return buildEach(
		[...byApp].map(([appId, platforms]) => ({ appId, platforms })),
		input.release,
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
export async function applyBuildCallback(input: {
	buildId: string
	status: CustomerAppBuildStatus
	externalBuildId?: string | null
	logUrl?: string | null
	error?: string | null
}): Promise<ServiceResult<{ status: CustomerAppBuildStatus }>> {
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
	await db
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
		.where(eq(CustomerAppBuild.id, build.id))
	return { ok: true, status: input.status }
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
