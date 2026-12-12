import { generateKeyPairSync } from 'node:crypto'
import { readCustomerAppBinding } from '@repo/common/customer-app'
import { guardedBindingUpdate } from '@repo/common/customer-app-server'
import {
	and,
	CustomerApp,
	CustomerAppBuild,
	CustomerAppCredential,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	Organization,
} from '@repo/database'
import { encryptAsync, getEncryptionKey } from '@repo/security'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { consoleError } from '#tests/setup/setup-test-env.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { WorkflowBuildAdapter } from './adapters.live.server.ts'
import {
	createMockCustomerAppAdapters,
	type MockBuildAdapter,
} from './adapters.mock.server.ts'
import { setCustomerAppAdapters } from './adapters.select.server.ts'
import {
	checkStoredCredential,
	listCredentialStatuses,
	storeCredential,
} from './credentials.server.ts'
import {
	applyBuildCallback,
	archiveCustomerApp,
	cancelBuild,
	createCustomerApp,
	deleteCustomerApp,
	loadBuildConfig,
	markCustomerAppPublished,
	retryFailedBuilds,
	startAppBuild,
	startRelease,
	updateCustomerApp,
} from './service.server.ts'
import { loadCustomerAppSummary } from './summary.server.ts'

/** A real PKCS#8 P-256 key (APNs-style), generated per run. */
const P8_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
	.privateKey.export({ type: 'pkcs8', format: 'pem' })
	.toString()

vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

let adapters: ReturnType<typeof createMockCustomerAppAdapters>

async function publishedOrg() {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ sitePublished: true })
		.where(eq(Organization.id, organization.id))
	return { user, organization }
}

async function bindingOf(organizationId: string) {
	const [row] = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(eq(Organization.id, organizationId))
	return readCustomerAppBinding(row?.customerApp)
}

async function newApp(
	overrides: Partial<Parameters<typeof createCustomerApp>[0]> = {},
) {
	const { user, organization } = await publishedOrg()
	const created = await createCustomerApp({
		organizationId: organization.id,
		actorId: user.id,
		...overrides,
	})
	if (!created.ok) throw new Error(created.message)
	return { user, organization, appId: created.appId }
}

beforeEach(() => {
	adapters = createMockCustomerAppAdapters()
	setCustomerAppAdapters(adapters)
})
afterEach(() => setCustomerAppAdapters(null))

describe('create', () => {
	it('creates an app from the published website and writes the identity to the organization binding', async () => {
		const { appId, organization } = await newApp()
		const [app] = await db
			.select()
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(app!.slug).toBe(organization.slug)
		expect(app!.displayName.length).toBeLessThanOrEqual(30)
		expect(app!.status).toBe('draft')
		const binding = await bindingOf(organization.id)
		expect(binding?.iosBundleId).toMatch(
			/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$/,
		)
		expect(binding?.androidPackage).toMatch(
			/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/,
		)
		expect(binding).toMatchObject({ appleTeamId: null, androidSha256: [] })
	})

	it('adopts an identity a platform admin already entered on the organization', async () => {
		const { user, organization } = await publishedOrg()
		const existing = {
			appleTeamId: 'ABCDE12345',
			iosBundleId: 'com.acme.adopted',
			androidPackage: 'com.acme.adopted',
			androidSha256: [],
		}
		await db
			.update(Organization)
			.set({ customerApp: JSON.stringify(existing) })
			.where(eq(Organization.id, organization.id))
		const created = await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
		})
		expect(created.ok).toBe(true)
		expect(await bindingOf(organization.id)).toEqual(existing)
	})

	it('refuses an organization without a published site', async () => {
		const user = await insertTestUser()
		const organization = await createTestOrganization(user.id)
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: false, code: 'site_not_published' })
	})

	it('keeps bundle ids unique across organizations', async () => {
		await newApp({
			iosBundleId: 'com.acme.one',
			androidPackage: 'com.acme.one',
		})
		const { user, organization } = await publishedOrg()
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
				iosBundleId: 'com.acme.one',
				androidPackage: 'com.acme.other',
			}),
		).toMatchObject({ ok: false, code: 'bundle_id_taken' })
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
				iosBundleId: 'com.acme.other',
				androidPackage: 'com.acme.one',
			}),
		).toMatchObject({ ok: false, code: 'package_taken' })
		expect(await bindingOf(organization.id)).toBeNull()
	})

	it('allows one app per organization', async () => {
		const { user, organization } = await newApp()
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: false, code: 'app_exists' })
	})
})

describe('lifecycle', () => {
	it('freezes the ids once published, refuses delete, and archived apps do not build', async () => {
		const { appId, organization } = await newApp({
			iosBundleId: 'com.acme.live',
			androidPackage: 'com.acme.live',
		})
		// Before publishing, the ids (and the binding) can change.
		expect(
			await updateCustomerApp({ appId, iosBundleId: 'com.acme.live2' }),
		).toMatchObject({ ok: true })
		expect((await bindingOf(organization.id))?.iosBundleId).toBe(
			'com.acme.live2',
		)

		expect(await markCustomerAppPublished(appId)).toMatchObject({ ok: true })
		expect(
			await updateCustomerApp({ appId, iosBundleId: 'com.acme.renamed' }),
		).toMatchObject({ ok: false, code: 'identifiers_locked' })
		// Other identity parts still change: they are not store keys.
		expect(
			await updateCustomerApp({ appId, appleTeamId: 'ABCDE12345' }),
		).toMatchObject({ ok: true })
		expect(await bindingOf(organization.id)).toMatchObject({
			iosBundleId: 'com.acme.live2',
			appleTeamId: 'ABCDE12345',
		})
		expect(await deleteCustomerApp(appId)).toMatchObject({
			ok: false,
			code: 'already_published',
		})
		expect(await archiveCustomerApp(appId, true)).toMatchObject({ ok: true })
		expect(
			await startAppBuild({ appId, release: '1.0.1-1', actorId: null }),
		).toMatchObject({ ok: false, code: 'archived' })
		// Restoring a published app keeps it published.
		await archiveCustomerApp(appId, false)
		const [restored] = await db
			.select({ status: CustomerApp.status })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(restored!.status).toBe('published')
	})

	it('deletes an app that was never published and keeps the organization identity', async () => {
		const { appId, organization } = await newApp()
		expect(await deleteCustomerApp(appId)).toMatchObject({ ok: true })
		expect(
			await db.select().from(CustomerApp).where(eq(CustomerApp.id, appId)),
		).toHaveLength(0)
		expect(await bindingOf(organization.id)).not.toBeNull()
	})

	it('refuses a Google Play link for another package, either way round', async () => {
		const { appId, organization } = await newApp()
		const binding = await bindingOf(organization.id)
		const pkg = binding!.androidPackage
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: {
					play_store:
						'https://play.google.com/store/apps/details?id=com.someone.else',
				},
			}),
		).toMatchObject({ ok: false, code: 'store_url_mismatch' })
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: {
					play_store: `https://play.google.com/store/apps/details?id=${pkg}`,
				},
			}),
		).toMatchObject({ ok: true })
		expect(
			await updateCustomerApp({ appId, androidPackage: 'com.acme.renamed' }),
		).toMatchObject({ ok: false, code: 'store_url_mismatch' })
	})

	it('forgets store health and reviews read for an identity or a link that changed', async () => {
		const { appId, organization } = await newApp()
		const pkg = (await bindingOf(organization.id))!.androidPackage
		const seed = async () => {
			await db
				.delete(CustomerAppStoreHealth)
				.where(eq(CustomerAppStoreHealth.appId, appId))
			await db
				.delete(CustomerAppStoreReview)
				.where(eq(CustomerAppStoreReview.appId, appId))
			await db.insert(CustomerAppStoreHealth).values([
				{ appId, store: 'app_store', country: 'us', status: 'live' },
				{ appId, store: 'play_store', country: 'us', status: 'live' },
			])
			await db.insert(CustomerAppStoreReview).values([
				{
					appId,
					store: 'app_store',
					externalId: 'a',
					rating: 5,
					body: 'x',
					reviewedAt: new Date(),
				},
				{
					appId,
					store: 'play_store',
					externalId: 'p',
					rating: 5,
					body: 'x',
					reviewedAt: new Date(),
				},
			])
		}
		const stores = async () => ({
			health: (
				await db
					.select({ store: CustomerAppStoreHealth.store })
					.from(CustomerAppStoreHealth)
					.where(eq(CustomerAppStoreHealth.appId, appId))
			)
				.map((row) => row.store)
				.sort(),
			reviews: (
				await db
					.select({ store: CustomerAppStoreReview.store })
					.from(CustomerAppStoreReview)
					.where(eq(CustomerAppStoreReview.appId, appId))
			)
				.map((row) => row.store)
				.sort(),
		})

		await seed()
		// A new App Store link: that store must be read again.
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: { app_store: 'https://apps.apple.com/app/acme/id1' },
			}),
		).toMatchObject({ ok: true })
		expect(await stores()).toEqual({
			health: ['play_store'],
			reviews: ['app_store', 'play_store'],
		})

		await seed()
		// The same link again changes nothing.
		await updateCustomerApp({
			appId,
			storeUrls: { app_store: 'https://apps.apple.com/app/acme/id1' },
		})
		expect((await stores()).health).toEqual(['app_store', 'play_store'])

		await seed()
		// A new bundle id: the App Store health and reviews were another app's.
		expect(
			await updateCustomerApp({ appId, iosBundleId: 'com.acme.newios' }),
		).toMatchObject({ ok: true })
		expect(await stores()).toEqual({
			health: ['play_store'],
			reviews: ['play_store'],
		})

		await seed()
		expect(
			await updateCustomerApp({ appId, androidPackage: `${pkg}.v2` }),
		).toMatchObject({ ok: true })
		expect(await stores()).toEqual({
			health: ['app_store'],
			reviews: ['app_store'],
		})
	})

	it('rejects a store link that is not a store', async () => {
		const { appId } = await newApp()
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: { app_store: 'https://evil.example/app' },
			}),
		).toMatchObject({ ok: false, code: 'invalid_store_url' })
	})

	it('rejects an App Store link without the numeric listing id', async () => {
		const { appId } = await newApp()
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: { app_store: 'https://apps.apple.com/us/app/acme' },
			}),
		).toMatchObject({ ok: false, code: 'app_store_link_without_id' })
	})

	it('drops a stored App Store link without an id and saves around it', async () => {
		const { appId } = await newApp()
		// A row saved before ids were required.
		await db
			.update(CustomerApp)
			.set({
				storeUrls: JSON.stringify({
					app_store: 'https://apps.apple.com/us/app/acme',
				}),
			})
			.where(eq(CustomerApp.id, appId))
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: { play_store: null },
			}),
		).toMatchObject({ ok: true })
		const [row] = await db
			.select({ storeUrls: CustomerApp.storeUrls })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(JSON.parse(row!.storeUrls!)).toEqual({})
	})
})

describe('credentials are write-only', () => {
	const apns = {
		key: P8_KEY,
		keyId: 'ABC123DEFG',
		teamId: 'TEAM123456',
	}

	it('stores ciphertext, reports only set and date, and never the value', async () => {
		const { appId } = await newApp()
		expect(
			await storeCredential({
				appId,
				kind: 'apns',
				payload: apns,
				uploadedById: null,
			}),
		).toMatchObject({ ok: true })
		const statuses = await listCredentialStatuses(appId)
		expect(statuses).toEqual([
			{ kind: 'apns', set: true, uploadedAt: expect.any(String) },
			{ kind: 'fcm', set: false, uploadedAt: null },
		])
		expect(JSON.stringify(statuses)).not.toContain('PRIVATE KEY')
		const [row] = await db
			.select()
			.from(CustomerAppCredential)
			.where(
				and(
					eq(CustomerAppCredential.appId, appId),
					eq(CustomerAppCredential.kind, 'apns'),
				),
			)
		expect(row!.ciphertext).not.toContain('PRIVATE KEY')
		expect(row!.ciphertext).not.toContain(apns.keyId)
		expect(await checkStoredCredential(appId, 'apns')).toBe(true)
		expect(await checkStoredCredential(appId, 'fcm')).toBe(false)
	})

	it('reports a damaged ciphertext as not working', async () => {
		const { appId } = await newApp()
		await db
			.insert(CustomerAppCredential)
			.values({ appId, kind: 'fcm', ciphertext: 'not-a-ciphertext' })
		expect(await checkStoredCredential(appId, 'fcm')).toBe(false)
	})

	it('refuses junk without echoing it', async () => {
		const { appId } = await newApp()
		const bad = await storeCredential({
			appId,
			kind: 'fcm',
			payload: '{"type":"nope","secret":"sekrit-value"}',
			uploadedById: null,
		})
		expect(bad.ok).toBe(false)
		expect(JSON.stringify(bad)).not.toContain('sekrit-value')
		expect(
			await db
				.select()
				.from(CustomerAppCredential)
				.where(eq(CustomerAppCredential.appId, appId)),
		).toHaveLength(0)
	})
})

describe('builds and releases', () => {
	it('starts a build for one app and records the job', async () => {
		const { appId } = await newApp()
		expect(
			await startAppBuild({ appId, release: '1.0.0-1', actorId: null }),
		).toMatchObject({ ok: true })
		const builds = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, appId))
		expect(builds.map((build) => build.platform).sort()).toEqual([
			'android',
			'ios',
		])
		expect(builds.every((build) => build.status === 'queued')).toBe(true)
		expect(builds[0]!.externalBuildId).toMatch(/^mock-/)
		const started = (adapters.build as MockBuildAdapter).started
		expect(started).toHaveLength(2)
		// The callback bearer is per build, never the pipeline token itself.
		expect(started[0]!.callbackAuthorization).toMatch(/^Bearer [0-9a-f]{64}$/)
		expect(started[0]!.callbackAuthorization).not.toContain(
			process.env.CUSTOMER_APP_PIPELINE_TOKEN ?? 'dev-customer-app-pipeline',
		)
	})

	it('refuses to build without an identity', async () => {
		const { appId, organization } = await newApp()
		await db
			.update(Organization)
			.set({ customerApp: null })
			.where(eq(Organization.id, organization.id))
		expect(
			await startAppBuild({ appId, release: '1.0.0-1', actorId: null }),
		).toMatchObject({ ok: false, code: 'identity_missing' })
	})

	it('reports per app, keeps going after a failure, and retries only the failed app', async () => {
		const a = await newApp()
		const b = await newApp()
		const c = await newApp()
		;(adapters.build as MockBuildAdapter).failFor.add(b.appId)

		const run = await startRelease({
			appIds: [a.appId, b.appId, c.appId],
			release: '2.0.0-1',
			actorId: null,
		})
		expect(run.summary).toMatchObject({
			total: 3,
			succeeded: 2,
			failed: 1,
			failedAppIds: [b.appId],
		})
		expect(run.outcomes.find((o) => o.appId === b.appId)).toMatchObject({
			ok: false,
			code: 'pipeline_refused',
		})

		;(adapters.build as MockBuildAdapter).failFor.clear()
		const before = (adapters.build as MockBuildAdapter).started.length
		const retry = await retryFailedBuilds({ release: '2.0.0-1', actorId: null })
		expect(retry.summary).toMatchObject({ total: 1, succeeded: 1, failed: 0 })
		expect(retry.outcomes[0]!.appId).toBe(b.appId)
		expect((adapters.build as MockBuildAdapter).started.length - before).toBe(2)
		const rows = await db
			.select()
			.from(CustomerAppBuild)
			.where(
				and(
					eq(CustomerAppBuild.appId, b.appId),
					eq(CustomerAppBuild.release, '2.0.0-1'),
				),
			)
		expect(rows.every((r) => r.attempts === 2 && r.status === 'queued')).toBe(
			true,
		)
		const aRows = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, a.appId))
		expect(aRows.every((r) => r.attempts === 1)).toBe(true)
	})

	it('applies callbacks forward only and keeps only safe log links', async () => {
		const { appId } = await newApp()
		const started = await startAppBuild({
			appId,
			release: '3.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		if (!started.ok) throw new Error('start')
		const buildId = started.buildIds[0]!
		await applyBuildCallback({ buildId, status: 'running' })
		await applyBuildCallback({
			buildId,
			status: 'succeeded',
			logUrl: 'https://expo.dev/accounts/acme/builds/1',
		})
		expect(
			await applyBuildCallback({ buildId, status: 'running' }),
		).toMatchObject({ ok: true, status: 'succeeded' })
		const [row] = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.id, buildId))
		expect(row!.logUrl).toBe('https://expo.dev/accounts/acme/builds/1')
		expect(row!.finishedAt).not.toBeNull()

		const other = await startAppBuild({
			appId,
			release: '3.0.1-1',
			platforms: ['ios'],
			actorId: null,
		})
		if (!other.ok) throw new Error('start')
		await applyBuildCallback({
			buildId: other.buildIds[0]!,
			status: 'failed',
			logUrl: 'javascript:alert(1)',
			error: 'eas_failed',
		})
		const [failed] = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.id, other.buildIds[0]!))
		expect(failed).toMatchObject({
			status: 'failed',
			error: 'eas_failed',
			logUrl: expect.stringContaining('builds.mock.test'),
		})
	})

	it('records the region at build time and serves only that region in the config', async () => {
		const { appId, organization } = await newApp()
		await startAppBuild({ appId, release: '4.0.0-1', actorId: null })
		const rows = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, appId))
		expect(rows.every((row) => row.dataRegion === 'us')).toBe(true)
		const [app] = await db
			.select()
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		const binding = await bindingOf(organization.id)
		const usConfig = await loadBuildConfig(app!.slug)
		expect(usConfig).toMatchObject({
			dataRegion: 'us',
			tenantApiKsa: '',
			bundleId: binding!.iosBundleId,
			androidPackage: binding!.androidPackage,
		})
		expect(usConfig!.tenantApiUs).not.toBe('')
		await db
			.update(Organization)
			.set({ dataRegion: 'ksa' })
			.where(eq(Organization.id, organization.id))
		const ksaConfig = await loadBuildConfig(app!.slug)
		expect(ksaConfig).toMatchObject({ dataRegion: 'ksa', tenantApiUs: '' })
		expect(ksaConfig!.tenantApiKsa).not.toBe('')
	})
})

describe('the live build adapter', () => {
	const request = {
		appId: 'a',
		buildId: 'b',
		slug: 'acme',
		release: '1.0.0-1',
		platform: 'ios' as const,
		configUrl: 'https://app.example/resources/customer-app/config?slug=acme',
		callbackUrl: 'https://app.example/resources/customer-app/build-callback',
		callbackAuthorization: 'Bearer abc',
	}

	it('only records the build when no workflow is configured', async () => {
		const adapter = new WorkflowBuildAdapter(null, () => {
			throw new Error('no network expected')
		})
		expect(await adapter.start(request)).toEqual({
			dispatched: false,
			externalBuildId: null,
			logUrl: null,
		})
	})

	it('dispatches the workflow with the per-build callback token and reports refusals', async () => {
		const calls: Array<{ url: string; body: unknown }> = []
		const adapter = new WorkflowBuildAdapter(
			{ repo: 'acme/apps', workflow: 'build.yml', ref: 'main', token: 'gh' },
			async (url, init) => {
				calls.push({ url, body: JSON.parse(String(init?.body)) })
				return new Response(null, { status: calls.length === 1 ? 204 : 422 })
			},
		)
		expect(await adapter.start(request)).toMatchObject({
			logUrl: 'https://github.com/acme/apps/actions/workflows/build.yml',
		})
		expect(calls[0]).toMatchObject({
			url: 'https://api.github.com/repos/acme/apps/actions/workflows/build.yml/dispatches',
			body: { ref: 'main', inputs: { build_id: 'b', callback_token: 'abc' } },
		})
		await expect(adapter.start(request)).rejects.toThrow('dispatch_422')
	})
})

describe('summary', () => {
	it('answers readiness booleans only', async () => {
		const { appId, organization } = await newApp()
		await storeCredential({
			appId,
			kind: 'apns',
			payload: {
				key: P8_KEY,
				keyId: 'ABC123DEFG',
				teamId: 'TEAM123456',
			},
			uploadedById: null,
		})
		const summary = await loadCustomerAppSummary(organization.id)
		expect(summary).toMatchObject({
			enabled: false,
			app: {
				status: 'draft',
				identity: true,
				push: { ios: true, android: false },
			},
		})
		expect(JSON.stringify(summary)).not.toMatch(/PRIVATE KEY|ciphertext/)
		await archiveCustomerApp(appId, true)
		expect((await loadCustomerAppSummary(organization.id)).app).toBeNull()
	})
})

/**
 * The drizzle instance behind the `db` proxy, so a test can wrap one of its
 * methods to land a competing write between a check and a commit.
 */
function drizzleInstance(): typeof db {
	void db.select
	const store = (globalThis as { __remember_epic_web?: Map<string, unknown> })
		.__remember_epic_web
	const instance = store?.get('drizzle')
	if (!instance) throw new Error('no drizzle instance')
	return instance as typeof db
}

describe('review fixes', () => {
	const buildsOf = (appId: string) =>
		db.select().from(CustomerAppBuild).where(eq(CustomerAppBuild.appId, appId))

	it('adopts an identity the organization page accepts (one rule set)', async () => {
		const { user, organization } = await publishedOrg()
		const existing = {
			appleTeamId: null,
			iosBundleId: `com.acme_${organization.id.slice(-6)}.app`,
			androidPackage: `com.Acme${organization.id.slice(-6)}.App`,
			androidSha256: [],
		}
		await db
			.update(Organization)
			.set({ customerApp: JSON.stringify(existing) })
			.where(eq(Organization.id, organization.id))
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: true })
		expect(await bindingOf(organization.id)).toEqual(existing)
	})

	it('purges the site cache on every identity save, so saving again retries a failed purge', async () => {
		const { appId, organization } = await newApp()
		const binding = await bindingOf(organization.id)
		vi.mocked(purgeOrganizationSiteCache).mockClear()
		expect(
			await updateCustomerApp({ appId, iosBundleId: binding!.iosBundleId }),
		).toMatchObject({ ok: true })
		expect(purgeOrganizationSiteCache).toHaveBeenCalledWith(
			organization.id,
			organization.slug,
		)
	})

	it('refuses to publish an app without a readable identity', async () => {
		const { appId, organization } = await newApp()
		await db
			.update(Organization)
			.set({ customerApp: null })
			.where(eq(Organization.id, organization.id))
		expect(await markCustomerAppPublished(appId)).toMatchObject({
			ok: false,
			code: 'identity_missing',
		})
		const [app] = await db
			.select({ publishedAt: CustomerApp.publishedAt })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(app!.publishedAt).toBeNull()
	})

	it('reports a one-platform refusal as partial, and retry starts only that platform', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.failPlatforms.add('android')
		const started = await startAppBuild({
			appId,
			release: '5.0.0-1',
			actorId: null,
		})
		expect(started).toMatchObject({ ok: true, failedPlatforms: ['android'] })
		if (!started.ok) throw new Error('start')
		expect(started.buildIds).toHaveLength(2)
		const rows = await buildsOf(appId)
		expect(
			Object.fromEntries(rows.map((row) => [row.platform, row.status])),
		).toEqual({ ios: 'queued', android: 'failed' })

		mock.failPlatforms.clear()
		const before = mock.started.length
		const retry = await retryFailedBuilds({
			release: '5.0.0-1',
			actorId: null,
		})
		expect(retry.summary).toMatchObject({ total: 1, failed: 0 })
		expect(mock.started.slice(before).map((r) => r.platform)).toEqual([
			'android',
		])
	})

	it('dispatches a recorded job once a pipeline is set up, and never twice', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.recordOnly = true
		await startAppBuild({ appId, release: '6.0.0-1', actorId: null })
		expect(mock.started).toHaveLength(0)
		expect((await buildsOf(appId)).every((r) => r.dispatchedAt === null)).toBe(
			true,
		)
		mock.recordOnly = false
		await startAppBuild({ appId, release: '6.0.0-1', actorId: null })
		expect(mock.started).toHaveLength(2)
		await startAppBuild({ appId, release: '6.0.0-1', actorId: null })
		expect(mock.started).toHaveLength(2)
		expect((await buildsOf(appId)).every((r) => r.attempts === 1)).toBe(true)
	})

	it('keeps a callback’s status when the dispatch metadata is written late', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		const original = mock.start.bind(mock)
		// The workflow reports `running` before the dispatch call returns.
		vi.spyOn(mock, 'start').mockImplementation(async (request) => {
			const answer = await original(request)
			await applyBuildCallback({ buildId: request.buildId, status: 'running' })
			return answer
		})
		await startAppBuild({ appId, release: '7.0.0-1', actorId: null })
		expect((await buildsOf(appId)).map((r) => r.status)).toEqual([
			'running',
			'running',
		])
	})

	it('does not turn an accepted dispatch into a refusal when its metadata write fails', async () => {
		const { appId } = await newApp()
		consoleError.mockImplementation(() => {})
		const realUpdate = drizzleInstance().update.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'update').mockImplementation(((
			table: unknown,
		) => {
			const builder = realUpdate(table as typeof CustomerAppBuild)
			if (table !== CustomerAppBuild) return builder
			const set = builder.set.bind(builder)
			return Object.assign(builder, {
				set: (values: Record<string, unknown>) =>
					'logUrl' in values
						? {
								where: () => Promise.reject(new Error('db down')),
							}
						: set(values as never),
			})
		}) as typeof db.update)
		const result = await startAppBuild({
			appId,
			release: '8.0.0-1',
			actorId: null,
		})
		spy.mockRestore()
		expect(result).toMatchObject({ ok: true, failedPlatforms: [] })
		expect(consoleError).toHaveBeenCalledWith(
			'customer-app: build accepted but its metadata was not saved',
			expect.objectContaining({ error: 'Error' }),
		)
		expect(
			(await buildsOf(appId)).every((r) => r.status === 'queued' && !r.error),
		).toBe(true)
	})

	it('retries an app that failed before any build row existed', async () => {
		const { appId, organization } = await newApp()
		const binding = await bindingOf(organization.id)
		await db
			.update(Organization)
			.set({ customerApp: null })
			.where(eq(Organization.id, organization.id))
		const run = await startRelease({
			appIds: [appId],
			release: '9.0.0-1',
			actorId: null,
		})
		expect(run.summary.failedAppIds).toEqual([appId])
		await db
			.update(Organization)
			.set({ customerApp: JSON.stringify(binding) })
			.where(eq(Organization.id, organization.id))
		const retry = await retryFailedBuilds({
			release: ' 9.0.0-1 ',
			appIds: [appId],
			actorId: null,
		})
		expect(retry.summary).toMatchObject({ total: 1, succeeded: 1 })
		expect(await buildsOf(appId)).toHaveLength(2)
	})

	it('does not delete an app that was published after the check', async () => {
		const { appId } = await newApp()
		const realDelete = drizzleInstance().delete.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'delete').mockImplementation(((
			table: never,
		) => {
			spy.mockRestore()
			// A publish lands between the check and the delete.
			return {
				where: (condition: never) => ({
					returning: async (fields: never) => {
						await db
							.update(CustomerApp)
							.set({ status: 'published', publishedAt: new Date() })
							.where(eq(CustomerApp.id, appId))
						return realDelete(table).where(condition).returning(fields)
					},
				}),
			}
		}) as unknown as typeof db.delete)
		expect(await deleteCustomerApp(appId)).toMatchObject({
			ok: false,
			code: 'already_published',
		})
		expect(
			await db.select().from(CustomerApp).where(eq(CustomerApp.id, appId)),
		).toHaveLength(1)
	})

	it('keeps published ids when the publish lands between the check and the save', async () => {
		const { appId, organization } = await newApp({
			iosBundleId: 'com.race.one',
			androidPackage: 'com.race.one',
		})
		const realBatch = drizzleInstance().batch.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'batch').mockImplementation((async (
			statements: never,
		) => {
			spy.mockRestore()
			await markCustomerAppPublished(appId)
			return realBatch(statements)
		}) as unknown as typeof db.batch)
		expect(
			await updateCustomerApp({
				appId,
				iosBundleId: 'com.race.two',
				displayName: 'Renamed',
			}),
		).toMatchObject({ ok: false, code: 'identifiers_locked' })
		expect((await bindingOf(organization.id))?.iosBundleId).toBe('com.race.one')
		const [app] = await db
			.select({ displayName: CustomerApp.displayName })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		// The registry fields are saved with the identity or not at all.
		expect(app!.displayName).not.toBe('Renamed')
	})

	it('refuses ids another organization claimed after the check, and creates nothing', async () => {
		const { user, organization } = await publishedOrg()
		const other = await publishedOrg()
		const realBatch = drizzleInstance().batch.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'batch').mockImplementation((async (
			statements: never,
		) => {
			spy.mockRestore()
			// The other organization saves the same ids first.
			await db
				.update(Organization)
				.set({
					customerApp: JSON.stringify({
						appleTeamId: null,
						iosBundleId: 'com.claimed.app',
						androidPackage: 'com.claimed.other',
						androidSha256: [],
					}),
				})
				.where(eq(Organization.id, other.organization.id))
			return realBatch(statements)
		}) as unknown as typeof db.batch)
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
				iosBundleId: 'com.claimed.app',
				androidPackage: 'com.claimed.mine',
			}),
		).toMatchObject({ ok: false, code: 'bundle_id_taken' })
		expect(
			await db
				.select()
				.from(CustomerApp)
				.where(eq(CustomerApp.organizationId, organization.id)),
		).toHaveLength(0)
		expect(await bindingOf(organization.id)).toBeNull()
	})
})

describe('create failures', () => {
	it('gives two organizations whose long slugs share a 63-character prefix distinct app slugs', async () => {
		const prefix = `${'b'.repeat(55)}-${crypto.randomUUID().slice(0, 7)}`
		const slugs: string[] = []
		for (const tail of ['north', 'south']) {
			const { user, organization } = await publishedOrg()
			await db
				.update(Organization)
				.set({ slug: `${prefix}-${tail}` })
				.where(eq(Organization.id, organization.id))
			const created = await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			})
			expect(created).toMatchObject({ ok: true })
			const [app] = await db
				.select({ slug: CustomerApp.slug })
				.from(CustomerApp)
				.where(eq(CustomerApp.organizationId, organization.id))
			slugs.push(app!.slug)
		}
		expect(slugs).toEqual([prefix, `${prefix.slice(0, 61)}-2`])
	})

	it('a slug the operator typed is never changed: a taken one is refused', async () => {
		const first = await publishedOrg()
		const slug = `typed-${crypto.randomUUID().slice(0, 8)}`
		expect(
			await createCustomerApp({
				organizationId: first.organization.id,
				actorId: first.user.id,
				slug,
			}),
		).toMatchObject({ ok: true })
		const second = await publishedOrg()
		expect(
			await createCustomerApp({
				organizationId: second.organization.id,
				actorId: second.user.id,
				slug,
			}),
		).toMatchObject({ ok: false, code: 'slug_taken' })
	})

	it('derives a valid app slug from an organization slug longer than an app slug may be', async () => {
		const { user, organization } = await publishedOrg()
		// Organization slugs have no length limit; app slugs stop at 63.
		const long = `${'a'.repeat(62)}-${organization.id.toLowerCase()}`
		await db
			.update(Organization)
			.set({ slug: long })
			.where(eq(Organization.id, organization.id))
		const created = await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
		})
		expect(created).toMatchObject({ ok: true })
		const [app] = await db
			.select({ slug: CustomerApp.slug })
			.from(CustomerApp)
			.where(eq(CustomerApp.organizationId, organization.id))
		// Cut to 63 characters, with the hyphen it would end on dropped.
		expect(app!.slug).toBe('a'.repeat(62))
	})

	it('answers app_exists only for a unique conflict and rethrows anything else', async () => {
		const { user, organization } = await publishedOrg()
		const instance = drizzleInstance()
		const spy = vi
			.spyOn(instance, 'batch')
			.mockRejectedValueOnce(new Error('D1_ERROR: disk I/O error'))
		await expect(
			createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).rejects.toThrow('disk I/O error')
		spy.mockRestore()
		expect(
			await db
				.select()
				.from(CustomerApp)
				.where(eq(CustomerApp.organizationId, organization.id)),
		).toHaveLength(0)
	})
})

describe('cancelling a build that will never report back', () => {
	const rows = (appId: string) =>
		db.select().from(CustomerAppBuild).where(eq(CustomerAppBuild.appId, appId))

	it('cancels only a queued or running build of that app', async () => {
		const { appId } = await newApp()
		await startAppBuild({ appId, release: '10.0.0-1', actorId: null })
		const [ios, android] = (await rows(appId)).sort((a, b) =>
			a.platform.localeCompare(b.platform),
		)
		expect(
			await applyBuildCallback({ buildId: android!.id, status: 'running' }),
		).toEqual({ ok: true, status: 'running' })
		expect(
			(await rows(appId)).find((row) => row.id === android!.id),
		).toMatchObject({ status: 'running' })
		expect(await cancelBuild({ appId, buildId: ios!.id })).toMatchObject({
			ok: true,
		})
		expect(await cancelBuild({ appId, buildId: android!.id })).toMatchObject({
			ok: true,
		})
		const cancelled = await rows(appId)
		expect(
			cancelled.every(
				(row) =>
					row.status === 'cancelled' &&
					row.error === 'cancelled_by_admin' &&
					row.finishedAt !== null,
			),
		).toBe(true)
		// Finished: cancelled again, or succeeded, is refused.
		expect(await cancelBuild({ appId, buildId: ios!.id })).toMatchObject({
			ok: false,
			code: 'build_finished',
		})
		const other = await newApp()
		await startAppBuild({
			appId: other.appId,
			release: '10.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [done] = await rows(other.appId)
		await applyBuildCallback({ buildId: done!.id, status: 'succeeded' })
		expect(
			await cancelBuild({ appId: other.appId, buildId: done!.id }),
		).toMatchObject({ ok: false, code: 'build_finished' })
		// Another app's build is not found from this app, and an active one
		// stays as it is (an update without the app filter would cancel it).
		expect(await cancelBuild({ appId, buildId: done!.id })).toMatchObject({
			ok: false,
			code: 'not_found',
		})
		await startAppBuild({
			appId: other.appId,
			release: '10.0.0-2',
			platforms: ['ios'],
			actorId: null,
		})
		const foreign = (await rows(other.appId)).find(
			(row) => row.release === '10.0.0-2',
		)
		expect(foreign!.status).toBe('queued')
		expect(await cancelBuild({ appId, buildId: foreign!.id })).toMatchObject({
			ok: false,
			code: 'not_found',
		})
		expect(
			(await rows(other.appId)).find((row) => row.id === foreign!.id)!.status,
		).toBe('queued')
	})

	it('a late callback cannot reopen it, and Retry starts it again under a new id', async () => {
		const { appId } = await newApp()
		await startAppBuild({
			appId,
			release: '11.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [stuck] = await rows(appId)
		await cancelBuild({ appId, buildId: stuck!.id })
		for (const status of ['running', 'succeeded'] as const) {
			expect(
				await applyBuildCallback({ buildId: stuck!.id, status }),
			).toMatchObject({ ok: true, status: 'cancelled' })
		}
		const retry = await retryFailedBuilds({
			release: '11.0.0-1',
			actorId: null,
		})
		expect(retry.summary).toMatchObject({ total: 1, succeeded: 1 })
		const [again] = await rows(appId)
		expect(again).toMatchObject({ status: 'queued', attempts: 2, error: null })
		expect(again!.id).not.toBe(stuck!.id)
		// The cancelled run reports late: nothing to change, the retry is untouched.
		expect(
			await applyBuildCallback({ buildId: stuck!.id, status: 'succeeded' }),
		).toMatchObject({ ok: false, code: 'not_found' })
		const [after] = await rows(appId)
		expect(after!.status).toBe('queued')
	})

	it('a cancel that lands while a callback is being applied wins', async () => {
		const { appId } = await newApp()
		await startAppBuild({
			appId,
			release: '12.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [build] = await rows(appId)
		const instance = drizzleInstance()
		const realUpdate = instance.update.bind(instance)
		const spy = vi.spyOn(instance, 'update').mockImplementation(((
			table: typeof CustomerAppBuild,
		) => {
			spy.mockRestore()
			// The admin's cancel commits after the callback read the row.
			return {
				set: (values: never) => ({
					where: (condition: never) => ({
						returning: async (fields: never) => {
							await cancelBuild({ appId, buildId: build!.id })
							return realUpdate(table)
								.set(values)
								.where(condition)
								.returning(fields)
						},
					}),
				}),
			}
		}) as unknown as typeof db.update)
		expect(
			await applyBuildCallback({ buildId: build!.id, status: 'succeeded' }),
		).toMatchObject({ ok: true, status: 'cancelled' })
		const [after] = await rows(appId)
		expect(after!.status).toBe('cancelled')
	})
})

/**
 * Intercepts the next `db.insert(table)` or `db.update(table)` and runs
 * `before` just before that statement executes: a concurrent request that
 * commits between this request's read and its write.
 */
function beforeNextWrite(
	method: 'insert' | 'update',
	table: unknown,
	before: () => Promise<unknown>,
) {
	const instance = drizzleInstance()
	const real = (instance[method] as (table: never) => unknown).bind(instance)
	const spy = vi.spyOn(instance, method).mockImplementation(((
		target: never,
	) => {
		if (target !== table) return real(target)
		spy.mockRestore()
		const calls: Array<[string | symbol, unknown[]]> = []
		const chain: unknown = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === 'then') {
						return (
							resolve: (value: unknown) => void,
							reject: (error: unknown) => void,
						) =>
							before()
								.then(() => {
									let builder = real(target) as Record<
										string | symbol,
										(...args: unknown[]) => unknown
									>
									for (const [name, args] of calls) {
										builder = builder[name]!(...args) as typeof builder
									}
									return builder
								})
								.then(resolve, reject)
					}
					return (...args: unknown[]) => {
						calls.push([prop, args])
						return chain
					}
				},
			},
		)
		return chain
	}) as never)
	return spy
}

describe('second full review', () => {
	const rows = (appId: string) =>
		db.select().from(CustomerAppBuild).where(eq(CustomerAppBuild.appId, appId))

	it('create does not adopt an identity cleared after it was read', async () => {
		const { user, organization } = await publishedOrg()
		const existing = {
			appleTeamId: null,
			iosBundleId: `com.acme.r${organization.id.slice(-8)}`,
			androidPackage: `com.acme.r${organization.id.slice(-8)}`,
			androidSha256: [],
		}
		await db
			.update(Organization)
			.set({ customerApp: JSON.stringify(existing) })
			.where(eq(Organization.id, organization.id))
		beforeNextWrite('insert', CustomerApp, () =>
			db
				.update(Organization)
				.set({ customerApp: null })
				.where(eq(Organization.id, organization.id)),
		)
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: false, code: 'identity_changed' })
		expect(
			await db
				.select()
				.from(CustomerApp)
				.where(eq(CustomerApp.organizationId, organization.id)),
		).toHaveLength(0)
		// Reading again works: the next create adopts nothing and suggests ids.
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: true })
	})

	it('does not write the identity of a draft deleted after the save read it', async () => {
		const { appId, organization } = await newApp()
		const before = await bindingOf(organization.id)
		vi.mocked(purgeOrganizationSiteCache).mockClear()
		// The identity write commits in a batch with the stale health deletes.
		const realBatch = drizzleInstance().batch.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'batch').mockImplementation((async (
			statements: never,
		) => {
			spy.mockRestore()
			await deleteCustomerApp(appId)
			return realBatch(statements)
		}) as unknown as typeof db.batch)
		expect(
			await updateCustomerApp({
				appId,
				iosBundleId: `${before!.iosBundleId}.next`,
			}),
		).toMatchObject({ ok: false, code: 'not_found' })
		expect(await bindingOf(organization.id)).toEqual(before)
		expect(purgeOrganizationSiteCache).not.toHaveBeenCalled()
	})

	it('reports a refused identity write as locked only when the lock blocks it now', async () => {
		const { appId, organization } = await newApp()
		const stored = await bindingOf(organization.id)
		const other = { ...stored!, iosBundleId: `${stored!.iosBundleId}.x` }
		// Nothing blocks this write any more (the race that refused it is over).
		expect(
			await guardedBindingUpdate({
				organizationId: organization.id,
				binding: other,
				appId,
			}).explain(),
		).toBe('conflict')
		await markCustomerAppPublished(appId)
		expect(
			await guardedBindingUpdate({
				organizationId: organization.id,
				binding: other,
				appId,
			}).explain(),
		).toBe('identifiers_locked')
		// Same ids, published: not the lock either.
		expect(
			await guardedBindingUpdate({
				organizationId: organization.id,
				binding: { ...stored!, appleTeamId: 'ABCDE12345' },
				appId,
			}).explain(),
		).toBe('conflict')
	})

	it('keeps a cancel that lands while the dispatch is failing', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		vi.spyOn(mock, 'start').mockImplementation(async (request) => {
			await cancelBuild({ appId, buildId: request.buildId })
			throw new Error('pipeline_refused')
		})
		await startAppBuild({
			appId,
			release: '20.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [build] = await rows(appId)
		expect(build).toMatchObject({
			status: 'cancelled',
			error: 'cancelled_by_admin',
		})
	})

	it('reports a recorded job whose claim could not be released as failed', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.recordOnly = true
		const realUpdate = drizzleInstance().update.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'update').mockImplementation(((
			table: unknown,
		) => {
			const builder = realUpdate(table as typeof CustomerAppBuild)
			if (table !== CustomerAppBuild) return builder
			const set = builder.set.bind(builder)
			return Object.assign(builder, {
				set: (values: Record<string, unknown>) =>
					'dispatchedAt' in values && values.dispatchedAt === null
						? { where: () => Promise.reject(new Error('db down')) }
						: set(values as never),
			})
		}) as typeof db.update)
		const result = await startAppBuild({
			appId,
			release: '21.0.0-1',
			actorId: null,
		})
		spy.mockRestore()
		expect(result).toMatchObject({ ok: false, code: 'claim_not_released' })
	})

	it('fills the log link a running callback did not send, and keeps one it did', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		const original = mock.start.bind(mock)
		vi.spyOn(mock, 'start').mockImplementation(async (request) => {
			const answer = await original(request)
			await applyBuildCallback({
				buildId: request.buildId,
				status: 'running',
				logUrl:
					request.platform === 'android'
						? 'https://expo.dev/builds/from-callback'
						: null,
			})
			return answer
		})
		await startAppBuild({ appId, release: '22.0.0-1', actorId: null })
		const byPlatform = Object.fromEntries(
			(await rows(appId)).map((row) => [row.platform, row]),
		)
		expect(byPlatform.ios).toMatchObject({
			status: 'running',
			logUrl: `https://builds.mock.test/log/${byPlatform.ios!.id}`,
			externalBuildId: `mock-${byPlatform.ios!.id}`,
		})
		expect(byPlatform.android).toMatchObject({
			status: 'running',
			logUrl: 'https://expo.dev/builds/from-callback',
		})
	})

	it('does not build an app archived after Start read it', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		beforeNextWrite('insert', CustomerAppBuild, () =>
			archiveCustomerApp(appId, true),
		)
		expect(
			await startAppBuild({ appId, release: '23.0.0-1', actorId: null }),
		).toMatchObject({ ok: false, code: 'archived' })
		expect(await rows(appId)).toHaveLength(0)
		expect(mock.started).toHaveLength(0)
	})

	it('a retry that loses the claim names the build that won, and dispatches once', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.failFor.add(appId)
		await startAppBuild({
			appId,
			release: '24.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		mock.failFor.delete(appId)
		const [failed] = await rows(appId)
		let winner: Awaited<ReturnType<typeof startAppBuild>> | null = null
		beforeNextWrite('update', CustomerAppBuild, async () => {
			winner = await startAppBuild({
				appId,
				release: '24.0.0-1',
				platforms: ['ios'],
				actorId: null,
			})
		})
		const loser = await startAppBuild({
			appId,
			release: '24.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [current] = await rows(appId)
		expect(current!.id).not.toBe(failed!.id)
		expect(winner).toMatchObject({ ok: true, buildIds: [current!.id] })
		expect(loser).toMatchObject({ ok: true, buildIds: [current!.id] })
		expect(mock.started).toHaveLength(1)
	})

	it('retries a platform that failed before it had a build row', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.failFor.add(appId)
		// iOS failed at dispatch; Android has no row (its claim never ran).
		await startAppBuild({
			appId,
			release: '25.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		mock.failFor.delete(appId)
		const retry = await retryFailedBuilds({
			release: '25.0.0-1',
			appIds: [appId],
			actorId: null,
		})
		expect(retry.summary).toMatchObject({ total: 1, succeeded: 1 })
		expect((await rows(appId)).map((row) => row.platform).sort()).toEqual([
			'android',
			'ios',
		])
		expect(mock.started.map((request) => request.platform).sort()).toEqual([
			'android',
			'ios',
		])
	})

	it('applies a success callback that lost the write to a running callback', async () => {
		const { appId } = await newApp()
		await startAppBuild({
			appId,
			release: '26.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [build] = await rows(appId)
		beforeNextWrite('update', CustomerAppBuild, () =>
			applyBuildCallback({ buildId: build!.id, status: 'running' }),
		)
		expect(
			await applyBuildCallback({ buildId: build!.id, status: 'succeeded' }),
		).toEqual({ ok: true, status: 'succeeded' })
		const [after] = await rows(appId)
		expect(after).toMatchObject({ status: 'succeeded' })
		expect(after!.finishedAt).not.toBeNull()
	})

	it('dates a retried build by its new attempt', async () => {
		const { appId } = await newApp()
		const mock = adapters.build as MockBuildAdapter
		mock.failFor.add(appId)
		await startAppBuild({
			appId,
			release: '27.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		mock.failFor.delete(appId)
		const old = new Date('2026-01-01T00:00:00Z')
		await db
			.update(CustomerAppBuild)
			.set({ createdAt: old })
			.where(eq(CustomerAppBuild.appId, appId))
		await retryFailedBuilds({ release: '27.0.0-1', actorId: null })
		const [retried] = await rows(appId)
		expect(retried!.status).toBe('queued')
		expect(retried!.createdAt.getTime()).toBeGreaterThan(old.getTime())
	})

	it('refuses key blobs that only look like keys, on upload and when checked', async () => {
		const { appId } = await newApp()
		const pem = (der: Buffer) =>
			`-----BEGIN PRIVATE KEY-----\n${der.toString('base64')}\n-----END PRIVATE KEY-----`
		const forged = pem(Buffer.concat([Buffer.from([0x30]), Buffer.alloc(137)]))
		const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' })
			.privateKey.export({ type: 'pkcs8', format: 'pem' })
			.toString()
		for (const key of [forged, p384]) {
			expect(
				await storeCredential({
					appId,
					kind: 'apns',
					payload: { key, keyId: 'ABC123DEFG', teamId: 'TEAM123456' },
					uploadedById: null,
				}),
			).toMatchObject({ ok: false, code: 'invalid' })
		}
		// A blob stored before this check is reported as not working.
		await db.insert(CustomerAppCredential).values({
			appId,
			kind: 'apns',
			ciphertext: await encryptAsync(
				JSON.stringify({
					key: forged,
					keyId: 'ABC123DEFG',
					teamId: 'TEAM123456',
				}),
				getEncryptionKey('INTEGRATION_ENCRYPTION_KEY'),
			),
		})
		expect(await checkStoredCredential(appId, 'apns')).toBe(false)
		await db
			.delete(CustomerAppCredential)
			.where(eq(CustomerAppCredential.appId, appId))
		expect(
			await storeCredential({
				appId,
				kind: 'apns',
				payload: { key: P8_KEY, keyId: 'ABC123DEFG', teamId: 'TEAM123456' },
				uploadedById: null,
			}),
		).toMatchObject({ ok: true })
		expect(await checkStoredCredential(appId, 'apns')).toBe(true)
	})
})

describe('saves computed from a stale read', () => {
	/** Runs `between` after the save read the app, just before it commits. */
	function beforeNextBatch(between: () => Promise<unknown>) {
		const realBatch = drizzleInstance().batch.bind(drizzleInstance())
		const spy = vi.spyOn(drizzleInstance(), 'batch').mockImplementation((async (
			statements: never,
		) => {
			spy.mockRestore()
			await between()
			return realBatch(statements)
		}) as unknown as typeof db.batch)
	}

	async function healthOf(appId: string) {
		return db
			.select({
				store: CustomerAppStoreHealth.store,
				status: CustomerAppStoreHealth.status,
			})
			.from(CustomerAppStoreHealth)
			.where(eq(CustomerAppStoreHealth.appId, appId))
	}

	it('refuses an identity save whose binding another save replaced meanwhile', async () => {
		const { appId, organization } = await newApp()
		const before = await bindingOf(organization.id)
		const moved = `${before!.iosBundleId}.y`
		// Save A changes only the team id. Before it commits, save B moves the
		// bundle id and a store read records the new id live.
		beforeNextBatch(async () => {
			expect(
				await updateCustomerApp({ appId, iosBundleId: moved }),
			).toMatchObject({ ok: true })
			await db
				.insert(CustomerAppStoreHealth)
				.values({ appId, store: 'app_store', country: 'us', status: 'live' })
		})
		expect(
			await updateCustomerApp({ appId, appleTeamId: 'ABCDE12345' }),
		).toMatchObject({ ok: false, code: 'identity_changed' })
		expect((await bindingOf(organization.id))?.iosBundleId).toBe(moved)
		expect(await healthOf(appId)).toEqual([
			{ store: 'app_store', status: 'live' },
		])
		// Uncontended, the same save keeps the health.
		expect(
			await updateCustomerApp({ appId, appleTeamId: 'ABCDE12345' }),
		).toMatchObject({ ok: true })
		expect(await healthOf(appId)).toHaveLength(1)
	})

	it('refuses a save that lost the race to another save of the same new ids with other links', async () => {
		const X = 'https://apps.apple.com/app/acme/id1'
		const Y = 'https://apps.apple.com/app/acme/id2'
		const { appId, organization } = await newApp()
		const moved = `${(await bindingOf(organization.id))!.iosBundleId}.n`
		// Save A asks for the new bundle id with link X. Before it commits,
		// save B commits the same new bundle id with link Y, and a store read
		// records Y live.
		beforeNextBatch(async () => {
			expect(
				await updateCustomerApp({
					appId,
					iosBundleId: moved,
					storeUrls: { app_store: Y },
				}),
			).toMatchObject({ ok: true })
			await db
				.insert(CustomerAppStoreHealth)
				.values({ appId, store: 'app_store', country: 'us', status: 'live' })
		})
		const result = await updateCustomerApp({
			appId,
			iosBundleId: moved,
			displayName: 'From A',
			storeUrls: { app_store: X },
		})
		expect(result.ok).toBe(false)
		expect(['identity_changed', 'store_links_changed']).toContain(
			!result.ok && result.code,
		)
		// Nothing of A applied: B's link, its health and the name stay.
		const [row] = await db
			.select({
				storeUrls: CustomerApp.storeUrls,
				displayName: CustomerApp.displayName,
			})
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(JSON.parse(row!.storeUrls!)).toEqual({ app_store: Y })
		expect(row!.displayName).not.toBe('From A')
		expect(await healthOf(appId)).toEqual([
			{ store: 'app_store', status: 'live' },
		])
	})

	it('a save that lost the race to the same new ids deletes nothing', async () => {
		const { appId, organization } = await newApp()
		const moved = `${(await bindingOf(organization.id))!.iosBundleId}.same`
		// Both saves read X and ask for Y. Save 1 commits Y and a store read
		// records Y live; save 2 commits last.
		beforeNextBatch(async () => {
			expect(
				await updateCustomerApp({ appId, iosBundleId: moved }),
			).toMatchObject({ ok: true })
			await db
				.insert(CustomerAppStoreHealth)
				.values({ appId, store: 'app_store', country: 'us', status: 'live' })
		})
		expect(
			await updateCustomerApp({
				appId,
				iosBundleId: moved,
				displayName: 'Second',
			}),
		).toMatchObject({ ok: false, code: 'identity_changed' })
		expect((await bindingOf(organization.id))?.iosBundleId).toBe(moved)
		expect(await healthOf(appId)).toEqual([
			{ store: 'app_store', status: 'live' },
		])
		const [row] = await db
			.select({ displayName: CustomerApp.displayName })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(row!.displayName).not.toBe('Second')
	})

	it('refuses a link save whose links another save replaced meanwhile', async () => {
		const X = 'https://apps.apple.com/app/acme/id1'
		const Y = 'https://apps.apple.com/app/acme/id2'
		const { appId } = await newApp()
		expect(
			await updateCustomerApp({ appId, storeUrls: { app_store: X } }),
		).toMatchObject({ ok: true })
		// Save A re-sends X (no change seen, so nothing to drop). Before it
		// commits, save B sets Y and a store read records Y live.
		beforeNextBatch(async () => {
			expect(
				await updateCustomerApp({ appId, storeUrls: { app_store: Y } }),
			).toMatchObject({ ok: true })
			await db
				.insert(CustomerAppStoreHealth)
				.values({ appId, store: 'app_store', country: 'us', status: 'live' })
		})
		expect(
			await updateCustomerApp({
				appId,
				displayName: 'Renamed',
				storeUrls: { app_store: X },
			}),
		).toMatchObject({ ok: false, code: 'store_links_changed' })
		const [row] = await db
			.select({
				storeUrls: CustomerApp.storeUrls,
				displayName: CustomerApp.displayName,
			})
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(JSON.parse(row!.storeUrls!)).toEqual({ app_store: Y })
		expect(row!.displayName).not.toBe('Renamed')
		expect(await healthOf(appId)).toEqual([
			{ store: 'app_store', status: 'live' },
		])
		// Uncontended, re-sending the same link keeps its health.
		expect(
			await updateCustomerApp({ appId, storeUrls: { app_store: Y } }),
		).toMatchObject({ ok: true })
		expect(await healthOf(appId)).toHaveLength(1)
	})
})
