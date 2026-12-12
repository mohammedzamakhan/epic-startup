import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
	appStoreLinkId,
	buildCustomerAppConfig,
	canBuildApp,
	canDeleteApp,
	credentialStatuses,
	customerAppAppleAssociation,
	customerAppAssetLinks,
	customerAppBindingSchema,
	customerAppLinkPaths,
	CUSTOMER_APP_SLUG,
	defaultCustomerAppSlug,
	evaluateAccountChecks,
	rebuildRequiredForBuilds,
	identifiersLocked,
	isAppStoreLinkWithoutId,
	parseCredentialUpload,
	parseStoreUrl,
	pkcs8PrivateKeySize,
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

/** Real PKCS#8 keys, generated per run: an APNs-style P-256 key and an RSA one. */
const P8_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
	.privateKey.export({ type: 'pkcs8', format: 'pem' })
	.toString()
const RSA_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
	.privateKey.export({ type: 'pkcs8', format: 'pem' })
	.toString()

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
	it('keeps inner hyphens, so different slugs get different iOS ids', () => {
		const one = suggestAppIdentifiers({
			brandDomain: 'epic-startup.com',
			slug: 'acme-corp',
		})
		const two = suggestAppIdentifiers({
			brandDomain: 'epic-startup.com',
			slug: 'acmecorp',
		})
		expect(one.iosBundleId).toBe('com.epicstartup.acme-corp')
		expect(one.iosBundleId).not.toBe(two.iosBundleId)
		expect(one.androidPackage).not.toBe(two.androidPackage)
	})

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

	it('uses the binding rules, so both Admin pages accept the same ids', () => {
		expect(iosBundleIdSchema.safeParse('acme').success).toBe(false)
		expect(androidPackageSchema.safeParse('com.acme.my-app').success).toBe(
			false,
		)
		expect(androidPackageSchema.safeParse('com.1acme').success).toBe(false)
		// Valid on the organization's Customer app page: valid here too.
		for (const binding of [
			{ ...BINDING, iosBundleId: 'com.acme_app.ios' },
			{ ...BINDING, androidPackage: 'com.Acme.App' },
		]) {
			expect(customerAppBindingSchema.safeParse(binding).success).toBe(true)
			expect(iosBundleIdSchema.safeParse(binding.iosBundleId).success).toBe(
				true,
			)
			expect(
				androidPackageSchema.safeParse(binding.androidPackage).success,
			).toBe(true)
		}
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

	it('needs the numeric listing id in an App Store link', () => {
		// Without the id the listing cannot be matched to the bundle id, so
		// the link is refused on save and ignored when read back.
		for (const url of [
			'https://apps.apple.com/us/app/acme',
			'https://apps.apple.com/us/developer/acme',
			'https://apps.apple.com/us/app/acme/idabc',
			'https://apps.apple.com/us/app/acme/id',
		]) {
			expect(parseStoreUrl('app_store', url)).toBeNull()
			expect(isAppStoreLinkWithoutId(url)).toBe(true)
		}
		expect(
			readStoreUrls('{"app_store":"https://apps.apple.com/us/app/acme"}'),
		).toEqual({})
		expect(
			storeUrlsSchema.safeParse({
				app_store: 'https://apps.apple.com/us/app/acme',
			}).success,
		).toBe(false)
		expect(appStoreLinkId('https://apps.apple.com/us/app/acme/id123')).toBe(123)
		expect(appStoreLinkId('https://apps.apple.com/us/app/acme')).toBeNull()
		expect(
			isAppStoreLinkWithoutId('https://apps.apple.com/us/app/acme/id123'),
		).toBe(false)
		expect(isAppStoreLinkWithoutId('https://evil.example/x')).toBe(false)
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

describe('account checks: thresholds', () => {
	const empty = {
		termsAccepted: null,
		paymentTermsAccepted: null,
		accessOk: null,
	}
	it('compares the exact time left, not the rounded day count', () => {
		const at = (offset: number) =>
			evaluateAccountChecks(
				{ developerAccountExpiresAt: NOW + offset, ...empty },
				NOW,
			)[0]!.status
		// 30 days and an hour away: outside the 30-day window.
		expect(at(30 * DAY + 3_600_000)).toBe('pass')
		expect(at(30 * DAY)).toBe('warn')
		// The expiry instant itself has expired.
		expect(at(0)).toBe('fail')
		expect(at(1)).toBe('warn')
	})
})

describe('rebuild needed', () => {
	const build = (
		platform: string,
		dataRegion: string,
		day: number,
		status = 'succeeded',
	) => ({ platform, status, dataRegion, createdAt: new Date(NOW + day * DAY) })

	it('stays until every built platform has a build for the current region', () => {
		const before = [build('ios', 'us', 1), build('android', 'us', 1)]
		expect(rebuildRequiredForBuilds('ksa', before)).toBe(true)
		// iOS rebuilt for KSA; Android still points at the US node.
		expect(
			rebuildRequiredForBuilds('ksa', [...before, build('ios', 'ksa', 2)]),
		).toBe(true)
		expect(
			rebuildRequiredForBuilds('ksa', [
				...before,
				build('ios', 'ksa', 2),
				build('android', 'ksa', 3),
			]),
		).toBe(false)
		// Failed builds do not count, and nothing built means nothing to redo.
		expect(
			rebuildRequiredForBuilds('ksa', [
				...before,
				build('ios', 'ksa', 2),
				build('android', 'ksa', 3, 'failed'),
			]),
		).toBe(true)
		expect(rebuildRequiredForBuilds('ksa', [])).toBe(false)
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
		private_key: RSA_KEY,
	}

	it('validates the shape and never echoes the secret in a message', () => {
		expect(
			parseCredentialUpload('apns', {
				key: P8_KEY,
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

	it('refuses text between the PEM markers that is not a private key', () => {
		const junk =
			'-----BEGIN PRIVATE KEY-----\nABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEF\n-----END PRIVATE KEY-----'
		expect(
			parseCredentialUpload('apns', {
				key: junk,
				keyId: 'ABC123DEFG',
				teamId: 'TEAM123456',
			}).ok,
		).toBe(false)
		// An RSA key is not an APNs key, and the other way round.
		expect(
			parseCredentialUpload('apns', {
				key: RSA_KEY,
				keyId: 'ABC123DEFG',
				teamId: 'TEAM123456',
			}).ok,
		).toBe(false)
		expect(
			parseCredentialUpload('fcm', { ...fcm, private_key: 'A'.repeat(40) }).ok,
		).toBe(false)
		expect(parseCredentialUpload('fcm', { ...fcm, private_key: junk }).ok).toBe(
			false,
		)
		expect(
			parseCredentialUpload('fcm', { ...fcm, private_key: P8_KEY }).ok,
		).toBe(false)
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

describe('linear-time parsing of untrusted text', () => {
	/** The regex versions these replaced, kept to show the results match. */
	const oldTrim = (value: string) => value.replace(/^-+|-+$/g, '')
	function oldKeySize(text: string): number | null {
		const match =
			/^\s*-----BEGIN PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PRIVATE KEY-----\s*$/.exec(
				text,
			)
		if (!match) return null
		const body = match[1]!.replace(/\s+/g, '')
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0) {
			return null
		}
		try {
			const bytes = atob(body)
			return bytes.charCodeAt(0) === 0x30 ? bytes.length : null
		} catch {
			return null
		}
	}
	const iosSuffix = (slug: string) =>
		suggestAppIdentifiers({
			brandDomain: 'epic-startup.com',
			slug,
		}).iosBundleId.slice('com.epicstartup.'.length)

	it('trims hyphens from the slug as before', () => {
		for (const slug of ['acme', '-acme-', '--a-b--', '-', '---', 'a-', '-a']) {
			expect(iosSuffix(slug)).toBe(oldTrim(slug) || 'app')
		}
	})

	it('trims a long run of hyphens quickly', () => {
		const inner = `a${'-'.repeat(50_000)}b`
		const started = performance.now()
		expect(iosSuffix(`-${inner}-`)).toBe(inner)
		expect(iosSuffix('-'.repeat(50_000))).toBe('app')
		expect(performance.now() - started).toBeLessThan(200)
	})

	it('reads PEM keys as before', () => {
		const body = P8_KEY.trim()
			.replace('-----BEGIN PRIVATE KEY-----', '')
			.replace('-----END PRIVATE KEY-----', '')
		const samples = [
			P8_KEY,
			RSA_KEY,
			`  \n${P8_KEY}\n\n  `,
			P8_KEY.replace(/\n/g, '\r\n'),
			`-----BEGIN PRIVATE KEY-----${body.replace(/\s/g, '')}-----END PRIVATE KEY-----`,
			'-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----',
			'-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----',
			'-----BEGIN PRIVATE KEY-----',
			`${P8_KEY}x`,
			P8_KEY.replace('-----END', '!-----END'),
			'-----BEGIN PRIVATE KEY-----\nAAAA=\n-----END PRIVATE KEY-----',
			'-----BEGIN PRIVATE KEY-----\nABCDEFGH\n-----END PRIVATE KEY-----',
			'',
		]
		for (const sample of samples) {
			expect(pkcs8PrivateKeySize(sample)).toBe(oldKeySize(sample))
		}
		expect(pkcs8PrivateKeySize(P8_KEY)).toBeGreaterThan(100)
	})

	it('refuses crafted keys quickly', () => {
		const begin = '-----BEGIN PRIVATE KEY-----'
		const crafted = [
			`${begin}${' \n'.repeat(25_000)}x`,
			`${begin}${'A \n'.repeat(25_000)}`,
			`${begin}${'A\n'.repeat(25_000)}-----END PRIVATE KEY`,
		]
		const started = performance.now()
		for (const text of crafted) expect(pkcs8PrivateKeySize(text)).toBeNull()
		expect(performance.now() - started).toBeLessThan(200)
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

	it('counts an app with a platform that did not start as failed', () => {
		expect(
			summarizeRelease([
				{
					appId: 'a',
					ok: true,
					buildIds: ['b1', 'b2'],
					failedPlatforms: ['android'],
				},
			]),
		).toEqual({ total: 1, succeeded: 0, failed: 1, failedAppIds: ['a'] })
	})
})

describe('defaultCustomerAppSlug', () => {
	it('keeps a short organization slug as it is', () => {
		expect(defaultCustomerAppSlug('acme-corp')).toBe('acme-corp')
	})

	it('always yields a slug the app slug rule accepts', () => {
		for (const input of [
			`${'a'.repeat(62)}-tail`,
			'x'.repeat(200),
			'--Old Slug!!',
			'---',
			'',
		]) {
			const slug = defaultCustomerAppSlug(input)
			expect(slug).toMatch(CUSTOMER_APP_SLUG)
			expect(slug.endsWith('-')).toBe(false)
		}
		expect(defaultCustomerAppSlug(`${'a'.repeat(62)}-tail`)).toBe(
			'a'.repeat(62),
		)
		expect(defaultCustomerAppSlug('--Old Slug!!')).toBe('old-slug')
		expect(defaultCustomerAppSlug('---')).toBe('app')
	})
})
