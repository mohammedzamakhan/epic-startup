import { ENV } from 'varlock/env'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { bindAppService } from './app-service.server.ts'
import { requestSiteCachePurge } from './sites-cache-purge.server.ts'

afterEach(() => {
	bindAppService(undefined)
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('requestSiteCachePurge', () => {
	it('posts the organization to App and resolves once App answers', async () => {
		let answered = false
		const fetchMock = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5))
			answered = true
			return Response.json({ purged: true })
		})
		vi.stubGlobal('fetch', fetchMock)

		await requestSiteCachePurge({ organizationId: 'org_1' })

		expect(answered).toBe(true)
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		]
		expect(url).toBe(
			`${ENV.APP_URL!.replace(/\/$/, '')}/resources/sites/cache-purge`,
		)
		expect(init.method).toBe('POST')
		expect((init.headers as Record<string, string>).Authorization).toBe(
			`Bearer ${ENV.INTERNAL_COMMAND_TOKEN}`,
		)
		expect(JSON.parse(init.body as string)).toEqual({
			organizationId: 'org_1',
		})
	})

	it('uses the APP service binding when the Worker has one', async () => {
		const publicFetch = vi.fn()
		vi.stubGlobal('fetch', publicFetch)
		const service = {
			fetch: vi.fn(async () => Response.json({ purged: true })),
		}
		bindAppService(service)

		await requestSiteCachePurge({ organizationId: 'org_1' })

		expect(service.fetch).toHaveBeenCalledTimes(1)
		expect(publicFetch).not.toHaveBeenCalled()
	})

	it('never rejects when App is down or refuses', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new Error('connection refused')
			}),
		)
		await expect(
			requestSiteCachePurge({ organizationId: 'org_1' }),
		).resolves.toBeUndefined()
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('nope', { status: 503 })),
		)
		await expect(
			requestSiteCachePurge({ organizationId: 'org_1' }),
		).resolves.toBeUndefined()
		expect(log).toHaveBeenCalledTimes(2)
	})
})
