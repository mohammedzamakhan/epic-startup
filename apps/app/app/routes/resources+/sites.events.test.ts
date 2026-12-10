import { describe, it, expect, beforeEach, vi } from 'vitest'
import { buildPublicEventsPayload } from '#app/utils/events/site-events.server.ts'
import {
	checkRateLimit,
	createRateLimitResponse,
} from '#app/utils/rate-limit.server.ts'
import { loader } from './sites.events.ts'

vi.mock('#app/utils/rate-limit.server.ts', () => ({
	PUBLIC_SITE_RATE_LIMIT: {},
	checkRateLimit: vi.fn(),
	createRateLimitResponse: vi.fn(
		() => new Response('Too Many Requests', { status: 429 }),
	),
}))

vi.mock('@repo/security', () => ({
	getClientIp: vi.fn().mockReturnValue('203.0.113.9'),
}))

vi.mock('#app/utils/sites/published-org.server.ts', () => ({
	requirePublishedSiteOrganization: vi.fn(async (request: Request) => ({
		organization: { id: 'org_1', siteDefaultLocale: 'en' },
		url: new URL(request.url),
	})),
}))

vi.mock('#app/utils/events/site-events.server.ts', () => ({
	eventsEnabled: vi.fn().mockResolvedValue(true),
	buildPublicEventsPayload: vi.fn().mockResolvedValue({ events: [] }),
}))

const call = (query: string) =>
	loader({
		request: new Request(`http://localhost/resources/sites/events?${query}`),
		params: {},
		context: {},
	} as never)

describe('sites.events resource route', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true } as never)
	})

	it('answers 429 once the visitor is over the public site limit', async () => {
		vi.mocked(checkRateLimit).mockResolvedValue({
			allowed: false,
			resetAt: new Date(),
		} as never)
		const response = await call('slug=acme')
		expect(response.status).toBe(429)
		expect(createRateLimitResponse).toHaveBeenCalled()
		expect(buildPublicEventsPayload).not.toHaveBeenCalled()
	})

	it('passes a known site language and drops any other value', async () => {
		await call('slug=acme&lng=ar')
		expect(vi.mocked(buildPublicEventsPayload).mock.calls[0]![1]).toMatchObject(
			{ locale: 'ar' },
		)
		await call('slug=acme&lng=xx-made-up')
		expect(vi.mocked(buildPublicEventsPayload).mock.calls[1]![1]).toMatchObject(
			{ locale: null },
		)
	})
})
