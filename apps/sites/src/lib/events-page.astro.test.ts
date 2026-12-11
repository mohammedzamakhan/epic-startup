/**
 * `/events` answers 503 when the CMS page lookup fails, instead of showing the
 * generated list in place of a page the operator may have built there. Run
 * with `vitest -c vitest.astro.config.ts`.
 */
import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it, vi } from 'vitest'
import { createSiteI18n } from '~/lib/i18n'

const org = vi.hoisted(() => ({
	fetchPublishedSitePageResult: vi.fn(),
	fetchPublishedEventsResult: vi.fn(),
}))
vi.mock('~/lib/org', () => org)
vi.mock('varlock/env', () => ({ ENV: {} }))

const { default: EventsPage } = await import('../pages/events/index.astro')

async function render() {
	const container = await AstroContainer.create()
	return container.renderToResponse(EventsPage, {
		request: new Request('https://studio.example/events'),
		locals: {
			organization: {
				id: 'org_1',
				name: 'Studio',
				slug: 'studio',
				locales: ['en'],
				defaultLocale: 'en',
			},
			orgSlug: 'studio',
			customHost: null,
			i18n: createSiteI18n('en'),
			requestedLocale: 'en',
			defaultLocale: 'en',
		} as never,
	})
}

describe('/events', () => {
	it('answers 503 when the CMS page lookup fails, without reading the events', async () => {
		org.fetchPublishedSitePageResult.mockResolvedValue({
			status: 'unavailable',
		})
		org.fetchPublishedEventsResult.mockResolvedValue({
			status: 'ok',
			data: { events: [] },
		})
		const response = await render()
		expect(response.status).toBe(503)
		expect(org.fetchPublishedEventsResult).not.toHaveBeenCalled()
	})
})
