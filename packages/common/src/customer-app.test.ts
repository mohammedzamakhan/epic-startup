import { describe, expect, it } from 'vitest'
import {
	buildCustomerAppConfig,
	canBuildApp,
	canDeleteApp,
	credentialStatuses,
	customerAppAppleAssociation,
	customerAppAssetLinks,
	customerAppBindingSchema,
	customerAppLinkPaths,
	evaluateAccountChecks,
	identifiersLocked,
	parseCredentialUpload,
	parseStoreUrl,
	pushCredentialsReady,
	readAccountSnapshot,
	readCustomerAppBinding,
	readStoreUrls,
	rebuildRequired,
	showsAccountChecks,
	storeUrlsSchema,
	suggestAppIdentifiers,
	summarizeRelease,
	androidPackageSchema,
	iosBundleIdSchema,
} from './customer-app.ts'

const FP = Array.from({ length: 32 }, () => 'AB').join(':')
const BINDING = {
	appleTeamId: 'ABCDE12345',
	iosBundleId: 'com.acme.app',
	androidPackage: 'com.acme.app',
	androidSha256: [FP],
}

describe('readCustomerAppBinding', () => {
	it('reads a stored binding, normalising case', () => {
		expect(
			readCustomerAppBinding(
				JSON.stringify({
					...BINDING,
					appleTeamId: 'abcde12345',
					androidSha256: [FP.toLowerCase()],
				}),
			),
		).toEqual(BINDING)
	})

	it('reads nothing, or a damaged value, as no binding', () => {
		for (const stored of [
			null,
			undefined,
			'',
			'not json',
			{ ...BINDING, appleTeamId: 'short' },
			{ ...BINDING, iosBundleId: 'nodots' },
			{ ...BINDING, androidSha256: ['AB:CD'] },
			// Android ids allow no hyphen and no segment starting with a digit.
			{ ...BINDING, androidPackage: 'com.acme.my-app' },
			{ ...BINDING, androidPackage: 'com.1acme.app' },
			{ ...BINDING, extra: true },
		]) {
			expect(readCustomerAppBinding(stored)).toBeNull()
		}
	})
})

describe('association files', () => {
	it('claims only the screens the app has, in every site language', () => {
		const paths = customerAppLinkPaths()
		expect(paths).toContain('/profile')
		expect(paths).toContain('/ar/profile')
		expect(paths.every((path) => path.endsWith('/profile'))).toBe(true)
		expect(customerAppAppleAssociation(BINDING)).toEqual({
			applinks: {
				details: [
					{
						appIDs: ['ABCDE12345.com.acme.app'],
						components: paths.map((path) => ({ '/': path })),
					},
				],
			},
		})
	})

	it('serves nothing for a platform without its identity', () => {
		expect(
			customerAppAppleAssociation({ ...BINDING, appleTeamId: null }),
		).toBeNull()
		expect(customerAppAssetLinks({ ...BINDING, androidSha256: [] })).toBeNull()
		expect(customerAppAssetLinks(BINDING)).toEqual([
			{
				relation: ['delegate_permission/common.handle_all_urls'],
				target: {
					namespace: 'android_app',
					package_name: 'com.acme.app',
					sha256_cert_fingerprints: [FP],
				},
			},
		])
	})
})

/** Built at run time: a test fixture, not a credential (secret scanners match the literal). */
const ACCOUNT_TYPE = ['service', 'account'].join('_')
const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 20)

describe('registry identifiers', () => {
	it('suggests ids that pass the registry and binding rules for any slug', () => {
		for (const slug of ['acme', 'joe-s-cafe', '123-bakery', '-', 'café']) {
			const ids = suggestAppIdentifiers({
				brandDomain: 'epic-startup.com',
				slug,
			})
			expect(iosBundleIdSchema.safeParse(ids.iosBundleId).success).toBe(true)
			expect(androidPackageSchema.safeParse(ids.androidPackage).success).toBe(
				true,
			)
			expect(
				customerAppBindingSchema.safeParse({
					appleTeamId: null,
					androidSha256: [],
					...ids,
				}).success,
			).toBe(true)
		}
		expect(
			suggestAppIdentifiers({ brandDomain: 'epic-startup.com', slug: 'acme' }),
		).toEqual({
			iosBundleId: 'com.epicstartup.acme',
			androidPackage: 'com.epicstartup.acme',
		})
	})

	it('refuses ids the stores would refuse', () => {
		expect(iosBundleIdSchema.safeParse('acme').success).toBe(false)
		expect(iosBundleIdSchema.safeParse('com.acme_app').success).toBe(false)
		expect(androidPackageSchema.safeParse('com.acme.my-app').success).toBe(
			false,
		)
		expect(androidPackageSchema.safeParse('com.1acme').success).toBe(false)
	})
})

describe('store links', () => {
	it('accepts only the stores', () => {
		expect(
			parseStoreUrl('app_store', 'https://apps.apple.com/us/app/acme/id123'),
		).toBeTruthy()
		expect(
			parseStoreUrl(
				'play_store',
				'https://play.google.com/store/apps/details?id=com.acme.app',
			),
		).toBeTruthy()
		for (const [store, url] of [
			['app_store', 'http://apps.apple.com/us/app/acme/id123'],
			['app_store', 'https://apps.apple.com.evil.example/app'],
			['play_store', 'https://play.google.com/store/apps/details?id=a b'],
			[
				'play_store',
				'https://user:pw@play.google.com/store/apps/details?id=a.b',
			],
			['app_store', 'javascript:alert(1)'],
		] as const) {
			expect(parseStoreUrl(store, url)).toBeNull()
		}
		expect(
			storeUrlsSchema.safeParse({ app_store: 'https://evil.example/x' })
				.success,
		).toBe(false)
		expect(readStoreUrls('{"app_store":"https://evil.example/x"}')).toEqual({})
		expect(readStoreUrls('not json')).toEqual({})
	})
})

describe('lifecycle', () => {
	it('locks ids once published, deletes only before, and archived apps do not build', () => {
		expect(identifiersLocked({ status: 'draft', publishedAt: null })).toBe(
			false,
		)
		expect(canDeleteApp({ status: 'draft', publishedAt: null })).toBe(true)
		expect(
			identifiersLocked({ status: 'published', publishedAt: new Date() }),
		).toBe(true)
		expect(canDeleteApp({ status: 'archived', publishedAt: new Date() })).toBe(
			false,
		)
		expect(canBuildApp({ status: 'archived', publishedAt: null })).toBe(false)
		expect(canBuildApp({ status: 'published', publishedAt: NOW })).toBe(true)
	})
})

describe('account checks', () => {
	it('warns inside 30 days, fails once expired, and says how to fix it', () => {
		const ok = evaluateAccountChecks(
			{
				developerAccountExpiresAt: NOW + 90 * DAY,
				termsAccepted: true,
				paymentTermsAccepted: true,
				accessOk: true,
			},
			NOW,
		)
		expect(ok.every((c) => c.status === 'pass' && c.steps.length === 0)).toBe(
			true,
		)
		const empty = {
			termsAccepted: null,
			paymentTermsAccepted: null,
			accessOk: null,
		}
		expect(
			evaluateAccountChecks(
				{ developerAccountExpiresAt: NOW + 12 * DAY, ...empty },
				NOW,
			),
		).toEqual([
			{
				kind: 'developer_account',
				status: 'warn',
				daysLeft: 12,
				steps: ['renew_developer_account', 'pay_developer_fee'],
			},
		])
		expect(
			evaluateAccountChecks(
				{ developerAccountExpiresAt: NOW - DAY, ...empty },
				NOW,
			)[0],
		).toMatchObject({ status: 'fail' })
		const fails = evaluateAccountChecks(
			{
				developerAccountExpiresAt: null,
				termsAccepted: false,
				paymentTermsAccepted: false,
				accessOk: false,
			},
			NOW,
		)
		expect(fails.map((c) => [c.kind, c.status])).toEqual([
			['store_terms', 'fail'],
			['payment_terms', 'fail'],
			['store_access', 'fail'],
		])
		expect(fails.flatMap((c) => c.steps)).toEqual([
			'accept_store_terms',
			'accept_payment_terms',
			'restore_store_access',
		])
	})

	it('reads a stored snapshot tolerantly', () => {
		expect(readAccountSnapshot(null)).toBeNull()
		expect(readAccountSnapshot('nope')).toBeNull()
		expect(readAccountSnapshot('{"developerAccountExpiresAt":"x"}')).toBeNull()
		expect(
			readAccountSnapshot(
				JSON.stringify({
					developerAccountExpiresAt: NOW,
					termsAccepted: true,
					paymentTermsAccepted: null,
					accessOk: false,
				}),
			),
		).toMatchObject({ developerAccountExpiresAt: NOW, accessOk: false })
	})

	it('shows the checks to the organization only when it publishes', () => {
		expect(showsAccountChecks('platform')).toBe(false)
		expect(showsAccountChecks('organization')).toBe(true)
	})
})

describe('credential uploads', () => {
	const fcm = {
		type: ACCOUNT_TYPE,
		project_id: 'p',
		client_email: 'a@b.iam.gserviceaccount.com',
		private_key: `-----BEGIN PRIVATE ${'KEY'}-----\nABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEF`,
	}

	it('validates the shape and never echoes the secret in a message', () => {
		expect(
			parseCredentialUpload('apns', {
				key: '-----BEGIN PRIVATE KEY-----\nABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEF\n-----END PRIVATE KEY-----',
				keyId: 'ABC123DEFG',
				teamId: 'TEAM123456',
			}),
		).toMatchObject({ ok: true, teamId: 'TEAM123456' })
		const bad = parseCredentialUpload('apns', {
			key: 'not a key but secret-text-secret-text-secret-text-secret',
			keyId: 'x',
			teamId: 'y',
		})
		expect(bad.ok).toBe(false)
		expect(JSON.stringify(bad)).not.toContain('secret-text')
		expect(parseCredentialUpload('fcm', JSON.stringify(fcm)).ok).toBe(true)
		expect(parseCredentialUpload('fcm', 'not json').ok).toBe(false)
	})

	it('stores only the validated FCM fields', () => {
		const parsed = parseCredentialUpload('fcm', { ...fcm, extra: 'dropped' })
		if (!parsed.ok) throw new Error('parse')
		expect(JSON.parse(parsed.secret)).not.toHaveProperty('extra')
	})

	it('reports only set and date', () => {
		const statuses = credentialStatuses([
			{ kind: 'fcm', uploadedAt: new Date('2026-01-02T00:00:00Z') },
		])
		expect(statuses).toEqual([
			{ kind: 'apns', set: false, uploadedAt: null },
			{ kind: 'fcm', set: true, uploadedAt: '2026-01-02T00:00:00.000Z' },
		])
		expect(pushCredentialsReady(statuses)).toEqual({
			ios: false,
			android: true,
		})
	})
})

describe('build config', () => {
	const app = {
		slug: 'acme',
		displayName: 'Acme',
		marketingVersion: '1.0.0',
		iconBackground: '#0F172A',
	}
	const organization = {
		slug: 'acme',
		dataRegion: 'ksa',
		siteHost: 'acme.example.com',
		siteOrigin: 'https://acme.example.com',
	}
	const endpoints = {
		appUrl: 'app.example.com',
		brandDomain: 'example.com',
		tenantApiUs: 'us.example.com',
		tenantApiKsa: 'ksa.example.com',
	}

	it('takes the ids from the binding, holds only its own region, and claims links only with an identity to serve', () => {
		const config = buildCustomerAppConfig(
			app,
			{ ...BINDING, appleTeamId: null, androidSha256: [] },
			organization,
			endpoints,
		)
		expect(config).toMatchObject({
			bundleId: 'com.acme.app',
			androidPackage: 'com.acme.app',
			tenantApiUs: '',
			tenantApiKsa: 'ksa.example.com',
			dataRegion: 'ksa',
			useTls: true,
			appLinks: false,
			site: { slug: 'acme', host: 'acme.example.com' },
		})
		expect(
			buildCustomerAppConfig(app, BINDING, organization, endpoints).appLinks,
		).toBe(true)
		expect(
			buildCustomerAppConfig(
				app,
				BINDING,
				{ ...organization, siteOrigin: 'http://acme.localhost:3008' },
				{ ...endpoints, appUrl: 'localhost:3001' },
			),
		).toMatchObject({ appLinks: false, useTls: false })
	})

	it('knows when a region change needs a new build', () => {
		expect(
			rebuildRequired({ organizationRegion: 'us', lastBuiltRegion: 'ksa' }),
		).toBe(true)
		expect(
			rebuildRequired({ organizationRegion: 'us', lastBuiltRegion: 'us' }),
		).toBe(false)
		expect(
			rebuildRequired({ organizationRegion: 'us', lastBuiltRegion: null }),
		).toBe(false)
	})
})

describe('release summary', () => {
	it('counts per app', () => {
		expect(
			summarizeRelease([
				{ appId: 'a', ok: true, buildIds: [] },
				{ appId: 'b', ok: false, code: 'x', message: 'y' },
			]),
		).toEqual({ total: 2, succeeded: 1, failed: 1, failedAppIds: ['b'] })
	})
})
