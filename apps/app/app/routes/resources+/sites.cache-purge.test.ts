import { RouterContextProvider } from 'react-router'
import { ENV } from 'varlock/env'
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
	process.env.SESSION_SECRET = 'test-session-secret'
	process.env.JWT_SECRET = 'test-jwt-secret-key'
	const workerId =
		process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '0'
	process.env.DATABASE_URL = `file:./tests/database/data.${workerId}.db`
	process.env.AWS_ENDPOINT_URL_S3 = 'http://localhost:9000'
	process.env.AWS_REGION = 'us-east-1'
	process.env.AWS_ACCESS_KEY_ID = 'test'
	process.env.AWS_SECRET_ACCESS_KEY = 'test'
	process.env.BUCKET_NAME = 'test'
})

const purge = vi.hoisted(() => vi.fn(async () => true))
vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: purge,
}))

import { setupTestOrgWithUser } from '#tests/test-utils.ts'
import { action } from './sites.cache-purge.ts'

function call(body: unknown, authorized = true) {
	return action({
		request: new Request('http://localhost:3001/resources/sites/cache-purge', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(authorized
					? { Authorization: `Bearer ${ENV.INTERNAL_COMMAND_TOKEN}` }
					: {}),
			},
			body: JSON.stringify(body),
		}),
		params: {},
		context: new RouterContextProvider(),
		unstable_pattern: '/resources/sites/cache-purge',
	} as never) as Promise<Response>
}

describe('POST /resources/sites/cache-purge', () => {
	it('purges the organization by id and slug', async () => {
		const { organization } = await setupTestOrgWithUser('admin')
		purge.mockClear()
		const response = await call({ organizationId: organization.id })
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ purged: true })
		expect(purge).toHaveBeenCalledWith(organization.id, organization.slug)
	})

	it('answers 503 when the purge did not complete, so the caller logs it', async () => {
		const { organization } = await setupTestOrgWithUser('admin')
		purge.mockResolvedValueOnce(false)
		expect((await call({ organizationId: organization.id })).status).toBe(503)
	})

	it('refuses a missing token and a malformed body, and ignores an unknown organization', async () => {
		purge.mockClear()
		expect((await call({ organizationId: 'x' }, false)).status).toBe(401)
		expect((await call({ organizationId: 1 })).status).toBe(400)
		expect((await call({ organizationId: 'x', extra: 1 })).status).toBe(400)
		const unknown = await call({ organizationId: 'no-such-org' })
		expect(await unknown.json()).toEqual({ purged: false })
		expect(purge).not.toHaveBeenCalled()
	})
})
