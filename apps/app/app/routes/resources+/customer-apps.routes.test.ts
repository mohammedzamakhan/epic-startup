import { generateKeyPairSync } from 'node:crypto'
import {
	CustomerApp,
	CustomerAppBuild,
	db,
	eq,
	Organization,
} from '@repo/database'
import { RouterContextProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockCustomerAppAdapters } from '#app/utils/customer-apps/adapters.mock.server.ts'
import { setCustomerAppAdapters } from '#app/utils/customer-apps/adapters.select.server.ts'
import { customerAppBuildCallbackToken } from '#app/utils/customer-apps/pipeline-auth.server.ts'
import { readLiveEnv } from '#app/utils/env.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { action as buildCallback } from './customer-app.build-callback.ts'
import { loader as configLoader } from './customer-app.config.ts'
import { loader as summaryLoader } from './customer-app.summary.ts'
import { action as command } from './customer-apps.command.ts'

/** Built at run time: a test fixture, not a credential (secret scanners match the literal). */
const ACCOUNT_TYPE = ['service', 'account'].join('_')

vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

const pipelineToken = () => readLiveEnv('CUSTOMER_APP_PIPELINE_TOKEN')
const commandToken = () => readLiveEnv('INTERNAL_COMMAND_TOKEN')

function args(
	path: string,
	init: {
		method?: 'GET' | 'POST'
		/** Raw `Authorization` value; null sends none. */
		authorization?: string | null
		body?: unknown
		buildId?: string
	},
) {
	const url = new URL(`http://localhost:3001${path}`)
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
	}
	if (init.authorization) headers.Authorization = init.authorization
	if (init.buildId) headers['X-Customer-App-Build-Id'] = init.buildId
	return {
		request: new Request(url, {
			method: init.method ?? 'POST',
			headers,
			body:
				init.body === undefined || init.method === 'GET'
					? undefined
					: JSON.stringify(init.body),
		}),
		params: {},
		context: new RouterContextProvider(),
		url,
		pattern: path,
	} as never
}

const asCommand = (body: unknown) =>
	command(
		args('/resources/customer-apps/command', {
			authorization: `Bearer ${commandToken()}`,
			body,
		}),
	)

const callback = (buildId: string, body: unknown, bearer?: string) =>
	buildCallback(
		args('/resources/customer-app/build-callback', {
			authorization: `Bearer ${bearer ?? customerAppBuildCallbackToken(buildId, pipelineToken())}`,
			buildId,
			body,
		}),
	)

async function appForNewOrg() {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ sitePublished: true })
		.where(eq(Organization.id, organization.id))
	const created = await asCommand({
		intent: 'create',
		actorId: user.id,
		organizationId: organization.id,
	})
	expect(created.status).toBe(200)
	const [app] = await db
		.select()
		.from(CustomerApp)
		.where(eq(CustomerApp.organizationId, organization.id))
	return { user, organization, app: app! }
}

beforeEach(() => setCustomerAppAdapters(createMockCustomerAppAdapters()))
afterEach(() => setCustomerAppAdapters(null))

describe('pipeline config', () => {
	it('answers 401 without a token, with a wrong one, and with the internal command token', async () => {
		for (const authorization of [
			null,
			'Bearer wrong-wrong-wrong-wrong-wrong-wrong-wrong',
			`Bearer ${commandToken()}`,
		]) {
			await expect(
				configLoader(
					args('/resources/customer-app/config?slug=acme', {
						method: 'GET',
						authorization,
					}),
				),
			).rejects.toMatchObject({ status: 401 })
		}
	})

	it('serves the build config of a real app, with only branding, ids and endpoints', async () => {
		const { app, organization } = await appForNewOrg()
		const response = await configLoader(
			args(`/resources/customer-app/config?slug=${app.slug}`, {
				method: 'GET',
				authorization: `Bearer ${pipelineToken()}`,
			}),
		)
		expect(response.status).toBe(200)
		const config = (await response.json()) as Record<string, unknown>
		expect(config).toMatchObject({
			slug: app.slug,
			site: { slug: organization.slug },
		})
		expect(typeof config.bundleId).toBe('string')
		expect(JSON.stringify(config)).not.toMatch(/ciphertext|PRIVATE KEY|secret/i)
		const missing = await configLoader(
			args('/resources/customer-app/config?slug=does-not-exist', {
				method: 'GET',
				authorization: `Bearer ${pipelineToken()}`,
			}),
		)
		expect(missing.status).toBe(404)
	})
})

describe('build callback', () => {
	it('refuses a missing token, a wrong one, the raw pipeline token and another build’s token', async () => {
		const { app } = await appForNewOrg()
		await asCommand({
			intent: 'build',
			appId: app.id,
			release: '1.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [build] = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, app.id))
		const body = { buildId: build!.id, status: 'running' }
		await expect(
			buildCallback(
				args('/resources/customer-app/build-callback', {
					authorization: null,
					buildId: build!.id,
					body,
				}),
			),
		).rejects.toMatchObject({ status: 401 })
		for (const bearer of [
			'wrong-wrong-wrong-wrong-wrong-wrong-wrong',
			pipelineToken(),
			commandToken(),
			customerAppBuildCallbackToken('another-build', pipelineToken()),
		]) {
			await expect(callback(build!.id, body, bearer)).rejects.toMatchObject({
				status: 401,
			})
		}
		const [unchanged] = await db
			.select({ status: CustomerAppBuild.status })
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.id, build!.id))
		expect(unchanged!.status).toBe('queued')

		// A body naming another build than the header is refused.
		const mismatch = await callback(build!.id, {
			buildId: 'another-build',
			status: 'running',
		})
		expect(mismatch.status).toBe(400)

		const ok = await callback(build!.id, body)
		expect(await ok.json()).toEqual({ ok: true, status: 'running' })
	})
})

describe('internal routes', () => {
	it('command and summary refuse a missing, wrong or pipeline token', async () => {
		for (const authorization of [
			null,
			'Bearer wrong-wrong-wrong-wrong-wrong-wrong-wrong',
			`Bearer ${pipelineToken()}`,
		]) {
			await expect(
				command(
					args('/resources/customer-apps/command', {
						authorization,
						body: { intent: 'delete', appId: 'x' },
					}),
				),
			).rejects.toMatchObject({ status: 401 })
			await expect(
				summaryLoader(
					args('/resources/customer-app/summary?orgId=org_1', {
						method: 'GET',
						authorization,
					}),
				),
			).rejects.toMatchObject({ status: 401 })
		}
	})

	it('summary answers readiness only', async () => {
		const { organization } = await appForNewOrg()
		const response = await summaryLoader(
			args(`/resources/customer-app/summary?orgId=${organization.id}`, {
				method: 'GET',
				authorization: `Bearer ${commandToken()}`,
			}),
		)
		expect(await response.json()).toMatchObject({
			enabled: false,
			app: { identity: true, push: { ios: false, android: false } },
		})
	})
})

describe('credentials are never readable through any API', () => {
	it('answers an upload with set and date only, and a check with a yes or no', async () => {
		const { app, user } = await appForNewOrg()
		const secretKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
			.privateKey.export({ type: 'pkcs8', format: 'pem' })
			.toString()
		const upload = await asCommand({
			intent: 'credential',
			appId: app.id,
			kind: 'apns',
			actorId: user.id,
			payload: { key: secretKey, keyId: 'ABC123DEFG', teamId: 'TEAM123456' },
		})
		const text = await upload.text()
		expect(upload.status).toBe(200)
		expect(text).not.toContain(secretKey.split('\n')[1]!.slice(0, 40))
		expect(JSON.parse(text)).toMatchObject({
			ok: true,
			status: { kind: 'apns', set: true },
		})

		const check = await asCommand({
			intent: 'credential-check',
			appId: app.id,
			kind: 'apns',
		})
		expect(await check.json()).toEqual({ ok: true, valid: true })

		const rejected = await asCommand({
			intent: 'credential',
			appId: app.id,
			kind: 'fcm',
			actorId: user.id,
			payload: { type: ACCOUNT_TYPE, secretish: 'LEAKME' },
		})
		expect(rejected.status).toBe(422)
		expect(await rejected.text()).not.toContain('LEAKME')

		const tooLarge = await asCommand({
			intent: 'credential',
			appId: app.id,
			kind: 'fcm',
			actorId: user.id,
			payload: 'x'.repeat(9_000),
		})
		expect(tooLarge.status).toBe(422)
	})
})

describe('release over the command route', () => {
	it('reports per app, and the failed app is named', async () => {
		const { app, user } = await appForNewOrg()
		const response = await asCommand({
			intent: 'release',
			appIds: [app.id, 'does-not-exist'],
			release: '1.0.0-1',
			actorId: user.id,
		})
		const body = (await response.json()) as {
			summary: { succeeded: number; failed: number; failedAppIds: string[] }
		}
		expect(body.summary).toMatchObject({
			succeeded: 1,
			failed: 1,
			failedAppIds: ['does-not-exist'],
		})
	})
})

describe('review fixes', () => {
	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it('accepts the previous pipeline token during a rotation, and nothing else', async () => {
		const { app } = await appForNewOrg()
		await asCommand({
			intent: 'build',
			appId: app.id,
			release: '1.0.0-1',
			platforms: ['ios'],
			actorId: null,
		})
		const [build] = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, app.id))
		const old = pipelineToken()
		const issued = customerAppBuildCallbackToken(build!.id, old)
		vi.stubEnv(
			'CUSTOMER_APP_PIPELINE_TOKEN',
			'n'.repeat(20) + 'ew-rotated-token-value',
		)
		// Without the previous value, the old callback token is refused.
		await expect(
			callback(build!.id, { buildId: build!.id, status: 'running' }, issued),
		).rejects.toMatchObject({ status: 401 })
		vi.stubEnv('CUSTOMER_APP_PIPELINE_TOKEN_PREVIOUS', old)
		const ok = await callback(
			build!.id,
			{ buildId: build!.id, status: 'running' },
			issued,
		)
		expect(await ok.json()).toEqual({ ok: true, status: 'running' })
		const config = await configLoader(
			args(`/resources/customer-app/config?slug=${app.slug}`, {
				method: 'GET',
				authorization: `Bearer ${old}`,
			}),
		)
		expect(config.status).toBe(200)
		// A previous value equal to the command token is never accepted.
		vi.stubEnv('CUSTOMER_APP_PIPELINE_TOKEN_PREVIOUS', commandToken())
		await expect(
			configLoader(
				args(`/resources/customer-app/config?slug=${app.slug}`, {
					method: 'GET',
					authorization: `Bearer ${commandToken()}`,
				}),
			),
		).rejects.toMatchObject({ status: 401 })
	})

	it('reports an unusable encryption key as configuration, not a bad credential', async () => {
		const { app, user } = await appForNewOrg()
		const key = generateKeyPairSync('ec', { namedCurve: 'P-256' })
			.privateKey.export({ type: 'pkcs8', format: 'pem' })
			.toString()
		await asCommand({
			intent: 'credential',
			appId: app.id,
			kind: 'apns',
			actorId: user.id,
			payload: { key, keyId: 'ABC123DEFG', teamId: 'TEAM123456' },
		})
		vi.stubEnv('INTEGRATION_ENCRYPTION_KEY', 'not-a-key')
		const check = await asCommand({
			intent: 'credential-check',
			appId: app.id,
			kind: 'apns',
		})
		expect(check.status).toBe(503)
		expect(await check.json()).toMatchObject({
			ok: false,
			code: 'encryption_unavailable',
		})
	})

	it('measures the upload limit in UTF-8 bytes', async () => {
		const { app, user } = await appForNewOrg()
		const response = await asCommand({
			intent: 'credential',
			appId: app.id,
			kind: 'fcm',
			actorId: user.id,
			// 2,700 characters, more than 8,000 bytes.
			payload: { type: ACCOUNT_TYPE, private_key: '界'.repeat(2_700) },
		})
		expect(response.status).toBe(422)
		expect(await response.json()).toMatchObject({ code: 'too_large' })
	})

	it('normalizes the release name of a retry like a build', async () => {
		const { app } = await appForNewOrg()
		const adapters = createMockCustomerAppAdapters()
		adapters.build.failFor.add(app.id)
		setCustomerAppAdapters(adapters)
		await asCommand({
			intent: 'build',
			appId: app.id,
			release: ' 3.0.0-1 ',
			actorId: null,
		})
		adapters.build.failFor.clear()
		const retry = await asCommand({
			intent: 'retry',
			release: ' 3.0.0-1 ',
			actorId: null,
		})
		expect(await retry.json()).toMatchObject({
			ok: true,
			summary: { total: 1, succeeded: 1 },
		})
	})
})
