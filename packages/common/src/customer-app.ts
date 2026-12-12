import { z } from 'zod'
import {
	buildAppleAppSiteAssociation,
	buildAssetLinks,
	type AppBinding,
} from './links.ts'
import { SITE_CONTENT_LOCALES } from './site-locales.ts'

/**
 * The white-label customer app (`apps/customer`) of one organization, as the
 * site needs to know it to serve `apple-app-site-association` and
 * `assetlinks.json`: with these files an `https://` link to the site opens the
 * app when it is installed (universal links on iOS, app links on Android).
 *
 * Nothing here is secret or personal: the same values are published in the
 * association files and the app stores. A platform admin sets them for the
 * builds the platform makes (Admin, organization, Customer app).
 */

/** Apple Developer team id: 10 upper-case letters and digits. */
const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/
/** An iOS bundle id: reverse-DNS segments. */
const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_][A-Za-z0-9_-]*)+$/
/** An Android application id: every segment starts with a letter, no hyphens. */
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
/** SHA-256 signing certificate fingerprint, `AA:BB:...` (32 bytes). */
const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/

export const MAX_ANDROID_FINGERPRINTS = 5

export const customerAppBindingSchema = z
	.object({
		appleTeamId: z
			.string()
			.trim()
			.toUpperCase()
			.regex(APPLE_TEAM_ID, { error: 'invalid_apple_team_id' })
			.nullable(),
		iosBundleId: z
			.string()
			.trim()
			.max(155)
			.regex(APP_ID, { error: 'invalid_bundle_id' }),
		androidPackage: z
			.string()
			.trim()
			.max(155)
			.regex(ANDROID_PACKAGE, { error: 'invalid_android_package' }),
		androidSha256: z
			.array(
				z
					.string()
					.trim()
					.toUpperCase()
					.regex(SHA256_FINGERPRINT, { error: 'invalid_fingerprint' }),
			)
			.max(MAX_ANDROID_FINGERPRINTS),
	})
	.strict()

export type CustomerAppBinding = z.infer<typeof customerAppBindingSchema>

/**
 * Reads the stored binding (`Organization.customerApp`, JSON text). Null when
 * none is stored or it cannot be read: a damaged value serves no association
 * file rather than a wrong one.
 */
export function readCustomerAppBinding(
	stored: unknown,
): CustomerAppBinding | null {
	if (stored === null || stored === undefined || stored === '') return null
	let value: unknown = stored
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value)
		} catch {
			return null
		}
	}
	const parsed = customerAppBindingSchema.safeParse(value)
	return parsed.success ? parsed.data : null
}

/**
 * Site paths the customer app shows as a screen, so the only ones it claims.
 * Every other link keeps opening the website. Mirrors `APP_SCREENS` in
 * `apps/customer/lib/push/tap.ts` (the app imports no workspace package).
 */
export const CUSTOMER_APP_SCREEN_PATHS = ['/profile'] as const

/** The claimed paths with every site language prefix (`/ar/profile`). */
export function customerAppLinkPaths(): string[] {
	return CUSTOMER_APP_SCREEN_PATHS.flatMap((path) => [
		path,
		...SITE_CONTENT_LOCALES.map((locale) => `/${locale}${path}`),
	])
}

function appBinding(binding: CustomerAppBinding): AppBinding {
	return {
		appleTeamId: binding.appleTeamId,
		iosBundleId: binding.iosBundleId,
		androidPackage: binding.androidPackage,
		androidSha256: binding.androidSha256,
	}
}

/** The site's `apple-app-site-association`, or null without a team id. */
export function customerAppAppleAssociation(binding: CustomerAppBinding) {
	return buildAppleAppSiteAssociation(
		appBinding(binding),
		customerAppLinkPaths(),
	)
}

/** The site's `assetlinks.json`, or null without a signing fingerprint. */
export function customerAppAssetLinks(binding: CustomerAppBinding) {
	return buildAssetLinks(appBinding(binding))
}

// ---------------------------------------------------------------------------
// Registry (Admin, Customer apps): the pure rules shared by Admin and App. No
// I/O, no UI strings. One `CustomerApp` row per organization holds branding
// and lifecycle; the public identity above stays in `Organization.customerApp`.
// Push credentials live in `CustomerAppCredential`, encrypted and write-only.
// ---------------------------------------------------------------------------

export const CUSTOMER_APP_FLAGS = {
	/**
	 * The organization's side of its app: the Marketing, Customer app page,
	 * the "Get the app" invitations on its website and the expiry alerts. Also
	 * reported as `enabled` by the readiness summary. It does not switch
	 * builds or the registry (Admin) on or off.
	 */
	enabled: 'customer_app.enabled',
} as const

/** Admin (system) permission: create apps, upload credentials, start builds. */
export const CUSTOMER_APP_PERMISSION = 'update:customer_app:any' as const

/**
 * `CUSTOMER_APP_PIPELINE_TOKEN` length floor. The pipeline token authenticates
 * config reads and (as an HMAC per build id) status callbacks; it is never
 * `INTERNAL_COMMAND_TOKEN`.
 */
export const CUSTOMER_APP_PIPELINE_TOKEN_MIN_LENGTH = 32

export const CUSTOMER_APP_CREDENTIAL_UPLOAD_MAX_BYTES = 8_000

export const CUSTOMER_APP_STORES = ['app_store', 'play_store'] as const
export type CustomerAppStore = (typeof CUSTOMER_APP_STORES)[number]

export const CUSTOMER_APP_PLATFORMS = ['ios', 'android'] as const
export type CustomerAppPlatform = (typeof CUSTOMER_APP_PLATFORMS)[number]

export const CUSTOMER_APP_STATUSES = ['draft', 'published', 'archived'] as const
export type CustomerAppStatus = (typeof CUSTOMER_APP_STATUSES)[number]

export const CUSTOMER_APP_BUILD_STATUSES = [
	'queued',
	'running',
	'succeeded',
	'failed',
	'cancelled',
] as const
export type CustomerAppBuildStatus =
	(typeof CUSTOMER_APP_BUILD_STATUSES)[number]

export const CUSTOMER_APP_CREDENTIAL_KINDS = ['apns', 'fcm'] as const
export type CustomerAppCredentialKind =
	(typeof CUSTOMER_APP_CREDENTIAL_KINDS)[number]

/**
 * Whose developer account publishes the app: the platform's own, or the
 * organization's. Only `organization` apps show the account checks to the
 * organization.
 */
export const CUSTOMER_APP_PUBLISHERS = ['platform', 'organization'] as const
export type CustomerAppPublisher = (typeof CUSTOMER_APP_PUBLISHERS)[number]

// Identifiers ---------------------------------------------------------------

export const CUSTOMER_APP_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
/**
 * The app slug suggested for an organization. Organization slugs have no
 * length limit (and older ones may predate the slug rule), so the result is
 * normalised to `CUSTOMER_APP_SLUG`: lowercase letters, digits and hyphens,
 * starting with a letter or digit, at most 63 characters.
 */
export function defaultCustomerAppSlug(organizationSlug: string): string {
	const slug = organizationSlug
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+/, '')
		.slice(0, 63)
		.replace(/-+$/, '')
	return slug || 'app'
}
export const MARKETING_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/

/**
 * One rule set for the app identity: the binding's. The registry and Admin's
 * organization Customer app page both write `Organization.customerApp`, and
 * Sites reads it with `customerAppBindingSchema`, so a stricter registry rule
 * would refuse identities that page accepts (and tightening the binding would
 * make stored identities unreadable).
 */
export const iosBundleIdSchema = customerAppBindingSchema.shape.iosBundleId
export const androidPackageSchema =
	customerAppBindingSchema.shape.androidPackage
export const customerAppSlugSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(CUSTOMER_APP_SLUG, {
		error: 'Use lowercase letters, digits and hyphens',
	})

/** Store listing name limit (App Store and Google Play: 30 characters). */
export const DISPLAY_NAME_MAX = 30
export const displayNameSchema = z.string().trim().min(1).max(DISPLAY_NAME_MAX)
export const marketingVersionSchema = z
	.string()
	.trim()
	.regex(MARKETING_VERSION, { error: 'Use a version such as 1.2.0' })

/** Hex colour used for the Android adaptive icon background. */
export const iconBackgroundSchema = z
	.string()
	.trim()
	.regex(/^#[0-9a-fA-F]{6}$/, { error: 'Use a hex colour such as #0F172A' })

/**
 * `value` without leading or trailing hyphens. A loop, not `/^-+|-+$/`: that
 * regex backtracks quadratically on a long run of hyphens.
 */
function trimHyphens(value: string): string {
	let start = 0
	let end = value.length
	while (start < end && value[start] === '-') start++
	while (end > start && value[end - 1] === '-') end--
	return value.slice(start, end)
}

/**
 * Suggested ids for a new app: the platform's reverse domain plus the
 * organization slug (`com.example.acme`). Both pass the registry and binding
 * rules for any slug.
 */
export function suggestAppIdentifiers(input: {
	brandDomain: string
	slug: string
}): { iosBundleId: string; androidPackage: string } {
	const prefix = input.brandDomain
		.toLowerCase()
		.split('.')
		.map((part) => part.replace(/[^a-z0-9]/g, ''))
		.filter(Boolean)
		.reverse()
		.map((part) => (/^[a-z]/.test(part) ? part : `a${part}`))
	const base = prefix.length >= 1 ? prefix.join('.') : 'app.customer'
	// Keep inner hyphens (valid in a bundle id): `acme-corp` and `acmecorp`
	// are different organizations and must not get the same id.
	const ios =
		trimHyphens(input.slug.toLowerCase().replace(/[^a-z0-9-]/g, '')) || 'app'
	const android =
		input.slug
			.toLowerCase()
			.replace(/[^a-z0-9]/g, '_')
			.replace(/^[^a-z]+/, '') || 'app'
	return {
		iosBundleId: `${base}.${/^[a-z]/.test(ios) ? ios : `a${ios}`}`,
		androidPackage: `${base}.${android}`,
	}
}

// Store links -----------------------------------------------------------------

const APP_STORE_HOSTS = new Set(['apps.apple.com', 'itunes.apple.com'])

/** A store link safe to show on a public page or in an email, else null. */
export function parseStoreUrl(
	store: CustomerAppStore,
	raw: unknown,
): string | null {
	if (typeof raw !== 'string') return null
	let url: URL
	try {
		url = new URL(raw.trim())
	} catch {
		return null
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null
	if (store === 'app_store') {
		// The numeric listing id is what ties the link to the bundle id the
		// stores are read by: a link without one cannot be verified.
		return APP_STORE_HOSTS.has(url.hostname) &&
			pathListingId(url.pathname) !== null
			? url.toString()
			: null
	}
	return url.hostname === 'play.google.com' &&
		url.pathname.startsWith('/store/apps/') &&
		/^[A-Za-z0-9._]+$/.test(url.searchParams.get('id') ?? '')
		? url.toString()
		: null
}

/** The numeric id of an App Store path (`.../app/<name>/id123`), else null. */
function pathListingId(path: string): number | null {
	for (const segment of path.split('/')) {
		const digits = segment.startsWith('id') ? segment.slice(2) : ''
		if (
			digits.length > 0 &&
			digits.length <= 15 &&
			[...digits].every((c) => c >= '0' && c <= '9')
		) {
			return Number(digits)
		}
	}
	return null
}

/** The numeric App Store id of a saved link; null without one. */
export function appStoreLinkId(link: string | undefined): number | null {
	if (!link) return null
	try {
		return pathListingId(new URL(link).pathname)
	} catch {
		return null
	}
}

/**
 * An https App Store link that only lacks the numeric listing id, so the
 * form can say what is missing instead of "not a valid link".
 */
export function isAppStoreLinkWithoutId(raw: unknown): boolean {
	if (typeof raw !== 'string') return false
	let url: URL
	try {
		url = new URL(raw.trim())
	} catch {
		return false
	}
	return (
		url.protocol === 'https:' &&
		APP_STORE_HOSTS.has(url.hostname) &&
		pathListingId(url.pathname) === null
	)
}

export type StoreUrls = Partial<Record<CustomerAppStore, string>>

export const storeUrlsSchema = z
	.object({
		app_store: z.string().nullish(),
		play_store: z.string().nullish(),
	})
	.transform((value, ctx) => {
		const result: StoreUrls = {}
		for (const store of CUSTOMER_APP_STORES) {
			const raw = value[store]
			if (raw === null || raw === undefined || raw === '') continue
			const parsed = parseStoreUrl(store, raw)
			if (!parsed) {
				ctx.addIssue({
					code: 'custom',
					path: [store],
					message: 'Not a valid store link',
				})
				return z.NEVER
			}
			result[store] = parsed
		}
		return result
	})

/** The tolerant reader for the stored JSON column. */
export function readStoreUrls(raw: string | null | undefined): StoreUrls {
	if (!raw) return {}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null
		const result: StoreUrls = {}
		for (const store of CUSTOMER_APP_STORES) {
			const url = parseStoreUrl(store, parsed?.[store])
			if (url) result[store] = url
		}
		return result
	} catch {
		return {}
	}
}

// Store health and live stores ------------------------------------------------

/** What a store last said about the app. `unknown` until it was read once. */
export const CUSTOMER_APP_STORE_STATUSES = [
	'live',
	'removed',
	'unknown',
] as const
export type CustomerAppStoreStatus =
	(typeof CUSTOMER_APP_STORE_STATUSES)[number]

export const STORE_FOR_PLATFORM: Record<CustomerAppPlatform, CustomerAppStore> =
	{ ios: 'app_store', android: 'play_store' }

/** Stores are read at most once in this window per app (the daily job). */
export const STORE_HEALTH_INTERVAL_MS = 23 * 60 * 60 * 1000

/** Stars times 100 (4.5 stars is 450) as "4.5", or null when there is none. */
export function formatRating(
	ratingX100: number | null | undefined,
): string | null {
	if (ratingX100 === null || ratingX100 === undefined) return null
	return (ratingX100 / 100).toFixed(1)
}

/**
 * The stores visitors may be sent to: a store link is on the record AND the
 * last known state of that store is live. A store that could not be reached
 * keeps its last known state, so an outage never hides a live listing.
 */
export function liveStores(input: {
	status: CustomerAppStatus
	storeUrls: StoreUrls
	health: Array<{ store: string; status: string }>
}): StoreUrls {
	if (input.status === 'archived') return {}
	const live: StoreUrls = {}
	for (const store of CUSTOMER_APP_STORES) {
		const url = input.storeUrls[store]
		if (!url) continue
		const row = input.health.find((entry) => entry.store === store)
		if (row?.status === 'live') live[store] = url
	}
	return live
}

// Website invites ("Get the app") -------------------------------------------

/**
 * Where a "Get the app" invitation can be tapped. `print` is a printed QR code
 * whose target is the site path `/get-app?p=print` (Print shop, site target).
 */
export const INVITE_PLACEMENTS = ['banner', 'footer', 'block', 'print'] as const
export type InvitePlacement = (typeof INVITE_PLACEMENTS)[number]

/** Placements an organization switches on or off (a block follows its page). */
export const INVITE_SWITCHES = ['banner', 'footer'] as const

export const INVITE_BANNER_TEXT_MAX = 90

export type InviteSettings = {
	banner: boolean
	footer: boolean
	/** The organization's own banner text; empty uses the default wording. */
	bannerText: string
}

export const DEFAULT_INVITE_SETTINGS: InviteSettings = {
	banner: true,
	footer: true,
	bannerText: '',
}

export const inviteSettingsSchema = z.object({
	banner: z.boolean(),
	footer: z.boolean(),
	bannerText: z.string().trim().max(INVITE_BANNER_TEXT_MAX),
})

/** Tolerant reader for `CustomerApp.inviteSettings`: defaults when unset or unreadable. */
export function readInviteSettings(
	raw: string | null | undefined,
): InviteSettings {
	if (!raw) return { ...DEFAULT_INVITE_SETTINGS }
	try {
		const parsed = inviteSettingsSchema
			.partial()
			.safeParse(JSON.parse(raw) as unknown)
		return parsed.success
			? { ...DEFAULT_INVITE_SETTINGS, ...parsed.data }
			: { ...DEFAULT_INVITE_SETTINGS }
	} catch {
		return { ...DEFAULT_INVITE_SETTINGS }
	}
}

/** A counted tap: where, and which store. Nothing about the visitor. */
export const tapSchema = z.object({
	placement: z.enum(INVITE_PLACEMENTS),
	store: z.enum(CUSTOMER_APP_STORES),
})

/** Days a dismissed banner stays hidden on that device. */
export const INVITE_BANNER_DISMISS_DAYS = 30

/**
 * Marks a site page opened inside the customer app: the app adds
 * `?inapp=1` to the pages it opens, or this token to its user agent. The
 * banner never shows there.
 */
export const IN_APP_QUERY_PARAM = 'inapp'
export const IN_APP_USER_AGENT_TOKEN = 'BrandedCustomerApp'

/** The public "Get the app" facts the site payload carries; null without a live app. */
export type PublicCustomerAppInvite = {
	displayName: string
	/** Only stores that are live. */
	stores: StoreUrls
	invite: InviteSettings
}

// Lifecycle -------------------------------------------------------------------

export type AppLifecycle = {
	status: CustomerAppStatus
	publishedAt: Date | number | null
}

/** Bundle ids and the package are immutable once an app was published. */
export function identifiersLocked(app: AppLifecycle): boolean {
	return app.publishedAt !== null && app.publishedAt !== undefined
}

/** Deleting is allowed only before the first publish; afterwards archive. */
export function canDeleteApp(app: AppLifecycle): boolean {
	return !identifiersLocked(app)
}

/** Archived apps take no builds and serve no build config. */
export function canBuildApp(app: AppLifecycle): boolean {
	return app.status !== 'archived'
}

// Build configuration (what `apps/customer/tenants/<slug>.json` holds) --------

export type TenantApiEndpoints = {
	appUrl: string
	brandDomain: string
	tenantApiUs: string
	tenantApiKsa: string
}

export type BuildConfigApp = {
	slug: string
	displayName: string
	marketingVersion: string
	iconBackground: string
}

export type BuildConfigOrganization = {
	slug: string
	dataRegion: string
	/** The published site's primary host (custom domain or `<slug>.<apex>`), no scheme. */
	siteHost: string
	siteOrigin: string
}

export type CustomerAppBuildConfig = {
	slug: string
	displayName: string
	bundleId: string
	androidPackage: string
	marketingVersion: string
	appUrl: string
	brandDomain: string
	/** Only the organization's own region is filled; a region change needs a new build. */
	tenantApiUs: string
	tenantApiKsa: string
	dataRegion: 'us' | 'ksa'
	iconBackground: string
	useTls: boolean
	site: { slug: string; host: string; origin: string }
	/**
	 * Claim the site's https links. On once the binding can serve an
	 * association file (an Apple team id or an Android fingerprint is set).
	 */
	appLinks: boolean
}

/**
 * The fields `tenants/<slug>.json` holds, from the registry row, the
 * organization's binding (the one source of the bundle id and package) and the
 * platform endpoints. A white-label app claims only its own site's host.
 */
export function buildCustomerAppConfig(
	app: BuildConfigApp,
	binding: CustomerAppBinding,
	organization: BuildConfigOrganization,
	endpoints: TenantApiEndpoints,
): CustomerAppBuildConfig {
	const region: 'us' | 'ksa' = organization.dataRegion === 'ksa' ? 'ksa' : 'us'
	const useTls = !/^(localhost|127\.|10\.0\.2\.2|\[::1\])/.test(
		endpoints.appUrl,
	)
	return {
		slug: app.slug,
		displayName: app.displayName,
		bundleId: binding.iosBundleId,
		androidPackage: binding.androidPackage,
		marketingVersion: app.marketingVersion,
		appUrl: endpoints.appUrl,
		brandDomain: endpoints.brandDomain,
		tenantApiUs: region === 'us' ? endpoints.tenantApiUs : '',
		tenantApiKsa: region === 'ksa' ? endpoints.tenantApiKsa : '',
		dataRegion: region,
		iconBackground: app.iconBackground,
		useTls,
		site: {
			slug: organization.slug,
			host: organization.siteHost,
			origin: organization.siteOrigin,
		},
		appLinks:
			organization.siteOrigin.startsWith('https://') &&
			(binding.appleTeamId !== null || binding.androidSha256.length > 0),
	}
}

/** True when the organization moved regions after the last good build. */
export function rebuildRequired(input: {
	organizationRegion: string
	lastBuiltRegion: string | null
}): boolean {
	return (
		input.lastBuiltRegion !== null &&
		input.lastBuiltRegion !== input.organizationRegion
	)
}

/**
 * Rebuild needed when any platform's most recent successful build targets
 * another region than the organization's: after a move, a rebuild of one
 * platform does not clear the warning while the other still points at the
 * old region. `builds` may be in any order.
 */
export function rebuildRequiredForBuilds(
	organizationRegion: string,
	builds: ReadonlyArray<{
		platform: string
		status: string
		dataRegion: string
		createdAt: Date | string | number
	}>,
): boolean {
	const latest = new Map<string, { dataRegion: string; at: number }>()
	for (const build of builds) {
		if (build.status !== 'succeeded') continue
		const at = new Date(build.createdAt).getTime()
		const seen = latest.get(build.platform)
		if (!seen || at > seen.at) {
			latest.set(build.platform, { dataRegion: build.dataRegion, at })
		}
	}
	return [...latest.values()].some((build) =>
		rebuildRequired({
			organizationRegion,
			lastBuiltRegion: build.dataRegion,
		}),
	)
}

// Builds and releases ---------------------------------------------------------

export const RELEASE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
export const releaseSchema = z.string().trim().regex(RELEASE_PATTERN)

export type BuildOutcome =
	| {
			appId: string
			ok: true
			buildIds: string[]
			/** Platforms that did not start while another one did. */
			failedPlatforms?: CustomerAppPlatform[]
	  }
	| { appId: string; ok: false; code: string; message: string }

/** What a bulk release reports: per-app success or failure, retried one by one. */
export function summarizeRelease(outcomes: BuildOutcome[]) {
	// A partly started app counts as failed: retrying it rebuilds only the
	// platforms that did not start.
	const failed = outcomes.filter(
		(outcome) => !outcome.ok || (outcome.failedPlatforms?.length ?? 0) > 0,
	)
	return {
		total: outcomes.length,
		succeeded: outcomes.length - failed.length,
		failed: failed.length,
		failedAppIds: failed.map((outcome) => outcome.appId),
	}
}

// Account checks ----------------------------------------------------------------

export const ACCOUNT_CHECK_KINDS = [
	'developer_account',
	'store_terms',
	'payment_terms',
	'store_access',
] as const
export type AccountCheckKind = (typeof ACCOUNT_CHECK_KINDS)[number]

export const ACCOUNT_CHECK_STATUSES = ['pass', 'warn', 'fail'] as const
export type AccountCheckStatus = (typeof ACCOUNT_CHECK_STATUSES)[number]

/** Store account facts, recorded by a platform admin. `null` means not checked. */
export type AccountSnapshot = {
	developerAccountExpiresAt: number | null
	termsAccepted: boolean | null
	paymentTermsAccepted: boolean | null
	accessOk: boolean | null
}

export const accountSnapshotSchema = z.object({
	developerAccountExpiresAt: z.number().int().nullable(),
	termsAccepted: z.boolean().nullable(),
	paymentTermsAccepted: z.boolean().nullable(),
	accessOk: z.boolean().nullable(),
})

/** Tolerant reader for the stored JSON column. */
export function readAccountSnapshot(
	raw: string | null | undefined,
): AccountSnapshot | null {
	if (!raw) return null
	try {
		const parsed = accountSnapshotSchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : null
	} catch {
		return null
	}
}

/** A developer account warns this many days before it expires. */
export const ACCOUNT_EXPIRY_WARN_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

/** Step keys the UI maps to translated instructions. */
export type AccountCheckStepKey =
	| 'renew_developer_account'
	| 'pay_developer_fee'
	| 'accept_store_terms'
	| 'accept_payment_terms'
	| 'restore_store_access'

export type AccountCheckResult = {
	kind: AccountCheckKind
	status: AccountCheckStatus
	/** Whole days until the developer account expires; negative when expired. */
	daysLeft: number | null
	steps: AccountCheckStepKey[]
}

export function daysUntil(expiresAt: number, now: number): number {
	return Math.floor((expiresAt - now) / DAY_MS)
}

/** Turns a snapshot into pass, warning or fail with the fix to follow. */
export function evaluateAccountChecks(
	snapshot: AccountSnapshot,
	now: number,
): AccountCheckResult[] {
	const results: AccountCheckResult[] = []
	if (snapshot.developerAccountExpiresAt !== null) {
		const daysLeft = daysUntil(snapshot.developerAccountExpiresAt, now)
		// The status compares the exact time left; `daysLeft` is for display.
		const remaining = snapshot.developerAccountExpiresAt - now
		const status: AccountCheckStatus =
			remaining <= 0
				? 'fail'
				: remaining <= ACCOUNT_EXPIRY_WARN_DAYS * DAY_MS
					? 'warn'
					: 'pass'
		results.push({
			kind: 'developer_account',
			status,
			daysLeft,
			steps:
				status === 'pass'
					? []
					: ['renew_developer_account', 'pay_developer_fee'],
		})
	}
	const flags: Array<[AccountCheckKind, boolean | null, AccountCheckStepKey]> =
		[
			['store_terms', snapshot.termsAccepted, 'accept_store_terms'],
			['payment_terms', snapshot.paymentTermsAccepted, 'accept_payment_terms'],
			['store_access', snapshot.accessOk, 'restore_store_access'],
		]
	for (const [kind, value, step] of flags) {
		if (value === null) continue
		results.push({
			kind,
			status: value ? 'pass' : 'fail',
			daysLeft: null,
			steps: value ? [] : [step],
		})
	}
	return results
}

/** Expiry alerts go out this many days before a developer account expires, and on expiry. */
export const EXPIRY_ALERT_DAYS = [30, 7] as const
export type ExpiryAlertThreshold = 30 | 7 | 0

/**
 * Which expiry alert is due, or null. `30` and `7` once the time left is at
 * most that many days; `0` once it expired. The caller sends each one once
 * per expiry date (`expiryAlertKey`), so a renewal (a new date) re-arms them.
 */
export function dueExpiryAlert(
	expiresAt: number,
	now: number,
): ExpiryAlertThreshold | null {
	const remaining = expiresAt - now
	if (remaining <= 0) return 0
	if (remaining <= EXPIRY_ALERT_DAYS[1] * DAY_MS) return 7
	if (remaining <= EXPIRY_ALERT_DAYS[0] * DAY_MS) return 30
	return null
}

export function expiryAlertKey(
	threshold: ExpiryAlertThreshold,
	expiresAt: number,
): string {
	return `developer_account:${threshold}:${new Date(expiresAt).toISOString().slice(0, 10)}`
}

/** Apps published under the platform's own account hide the checks from the organization. */
export function showsAccountChecks(publisher: CustomerAppPublisher): boolean {
	return publisher === 'organization'
}

// Credentials (write-only) ----------------------------------------------------

/**
 * The DER bytes of one PKCS#8 PEM private key, or null when the text is not
 * one: a single BEGIN/END PRIVATE KEY block whose body is base64 and decodes
 * to an ASN.1 SEQUENCE. No crypto here (Sites imports this file): the App's
 * credential handler also imports the key (`assertImportableKey`) before it
 * stores it. No network: whether Apple or Google still accept the key is a
 * different question.
 */
export function pkcs8PrivateKeyBytes(
	text: string,
): Uint8Array<ArrayBuffer> | null {
	// Markers by position, not one regex: a lazy body between `\s*` runs
	// backtracks polynomially on crafted input.
	const begin = '-----BEGIN PRIVATE KEY-----'
	const end = '-----END PRIVATE KEY-----'
	const trimmed = text.trim()
	if (
		trimmed.length < begin.length + end.length ||
		!trimmed.startsWith(begin) ||
		!trimmed.endsWith(end)
	) {
		return null
	}
	const inner = trimmed.slice(begin.length, trimmed.length - end.length)
	if (/[^A-Za-z0-9+/=\s]/.test(inner)) return null
	const body = inner.replace(/\s+/g, '')
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) {
		return null
	}
	let bytes: string
	try {
		bytes = atob(body)
	} catch {
		return null
	}
	// PKCS#8 is an ASN.1 SEQUENCE.
	if (bytes.charCodeAt(0) !== 0x30) return null
	return Uint8Array.from(bytes, (char) => char.charCodeAt(0))
}

/** The DER size of one PKCS#8 PEM private key, or null (see `pkcs8PrivateKeyBytes`). */
export function pkcs8PrivateKeySize(text: string): number | null {
	return pkcs8PrivateKeyBytes(text)?.length ?? null
}

/** An APNs `.p8` key is a P-256 key: about 138 bytes of PKCS#8. */
const isApnsKey = (value: string) => {
	const size = pkcs8PrivateKeySize(value)
	return size !== null && size >= 100 && size <= 200
}

/** A Firebase service account key is RSA (2048 bits: about 1,200 bytes). */
const isRsaKey = (value: string) => {
	const size = pkcs8PrivateKeySize(value)
	return size !== null && size >= 600 && size <= 2_500
}

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength

const apnsUploadSchema = z.object({
	/** The `.p8` key file text. */
	key: z
		.string()
		.min(40)
		.max(4_000)
		.refine(isApnsKey, { error: 'This is not an APNs .p8 key' }),
	keyId: z
		.string()
		.regex(/^[A-Z0-9]{10}$/, { error: 'Key id is 10 characters' }),
	teamId: z
		.string()
		.regex(APPLE_TEAM_ID, { error: 'Team id is 10 characters' }),
})

const fcmUploadSchema = z.object({
	type: z.literal('service_account'),
	project_id: z.string().min(1).max(200),
	client_email: z.email().max(300),
	private_key: z.string().min(40).max(4_000).refine(isRsaKey),
})

export type CredentialParse =
	| {
			ok: true
			kind: CustomerAppCredentialKind
			secret: string
			teamId?: string
	  }
	| { ok: false; message: string }

/**
 * Checks an upload and returns the exact text to encrypt: only the validated
 * fields. Messages never echo the secret. The caller encrypts `secret` and
 * stores only the ciphertext.
 */
export function parseCredentialUpload(
	kind: CustomerAppCredentialKind,
	input: unknown,
): CredentialParse {
	if (kind === 'apns') {
		const parsed = apnsUploadSchema.safeParse(input)
		if (!parsed.success) {
			// Zod messages here are the fixed texts above, never the value.
			return {
				ok: false,
				message: parsed.error.issues[0]?.message ?? 'Invalid key',
			}
		}
		return {
			ok: true,
			kind,
			teamId: parsed.data.teamId,
			secret: JSON.stringify(parsed.data),
		}
	}
	let value = input
	if (typeof input === 'string') {
		try {
			value = JSON.parse(input)
		} catch {
			return {
				ok: false,
				message: 'This is not a Firebase service account file',
			}
		}
	}
	const parsed = fcmUploadSchema.safeParse(value)
	if (!parsed.success) {
		return { ok: false, message: 'This is not a Firebase service account file' }
	}
	const secret = JSON.stringify(parsed.data)
	if (utf8Bytes(secret) > CUSTOMER_APP_CREDENTIAL_UPLOAD_MAX_BYTES) {
		return { ok: false, message: 'The service account file is too large' }
	}
	return { ok: true, kind, secret }
}

/** What any API may say about a credential: set or not, and when. Never the value. */
export type CredentialStatus = {
	kind: CustomerAppCredentialKind
	set: boolean
	uploadedAt: string | null
}

export function credentialStatuses(
	rows: Array<{ kind: string; uploadedAt: Date | number }>,
): CredentialStatus[] {
	return CUSTOMER_APP_CREDENTIAL_KINDS.map((kind) => {
		const row = rows.find((candidate) => candidate.kind === kind)
		return {
			kind,
			set: Boolean(row),
			uploadedAt: row ? new Date(row.uploadedAt).toISOString() : null,
		}
	})
}

/** Push readiness per platform: APNs for iOS, FCM for Android. */
export function pushCredentialsReady(statuses: CredentialStatus[]): {
	ios: boolean
	android: boolean
} {
	return {
		ios: statuses.find((status) => status.kind === 'apns')?.set ?? false,
		android: statuses.find((status) => status.kind === 'fcm')?.set ?? false,
	}
}
