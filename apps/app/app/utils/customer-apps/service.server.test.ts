import { readCustomerAppBinding } from '@repo/common/customer-app'
import {
	and,
	CustomerApp,
	CustomerAppBuild,
	CustomerAppCredential,
	db,
	eq,
	Organization,
} from '@repo/database'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertTestUser } from '#tests/dashboard-utils.ts'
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

	it('rejects a store link that is not a store', async () => {
		const { appId } = await newApp()
		expect(
			await updateCustomerApp({
				appId,
				storeUrls: { app_store: 'https://evil.example/app' },
			}),
		).toMatchObject({ ok: false, code: 'invalid_store_url' })
	})
})

describe('credentials are write-only', () => {
	const apns = {
		key: '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----',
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
				key: '-----BEGIN PRIVATE KEY-----\nSUMMARYSECRETKEYMATERIAL0123456789ABCDEF\n-----END PRIVATE KEY-----',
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
		expect(JSON.stringify(summary)).not.toMatch(/SUMMARYSECRET|ciphertext/)
		await archiveCustomerApp(appId, true)
		expect((await loadCustomerAppSummary(organization.id)).app).toBeNull()
	})
})
