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
