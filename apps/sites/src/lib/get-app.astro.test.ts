/**
 * `/get-app` sends the visitor to the store without waiting for the tap to be
 * counted: the count runs after the response (`waitUntil`). Run with
 * `vitest -c vitest.astro.config.ts`.
 */
import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it, vi } from 'vitest'
import { createSiteI18n } from '~/lib/i18n'

const org = vi.hoisted(() => ({ recordAppTap: vi.fn() }))
vi.mock('~/lib/org', () => org)
vi.mock('varlock/env', () => ({ ENV: {} }))

const { default: GetAppPage } = await import('../pages/get-app.astro')

const APP_STORE = 'https://apps.apple.com/app/acme/id123'

const PHONE =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'

async function render(
	ctx?: { waitUntil: (task: unknown) => void },
	userAgent = PHONE,
	options: { url?: string; invite?: Record<string, unknown> } = {},
) {
	const container = await AstroContainer.create()
	return container.renderToResponse(GetAppPage, {
		request: new Request(
			options.url ?? 'https://studio.example/get-app?p=footer&store=app_store',
			{ headers: { 'user-agent': userAgent } },
		),
		locals: {
			organization: {
				id: 'org_1',
				name: 'Studio',
				slug: 'studio',
				locales: ['en'],
				defaultLocale: 'en',
				customerAppInvite: {
					displayName: 'Studio',
					stores: { app_store: APP_STORE },
					invite: options.invite ?? {
						banner: true,
						footer: true,
						bannerText: '',
					},
				},
			},
			orgSlug: 'studio',
			customHost: null,
			i18n: createSiteI18n('en'),
			requestedLocale: 'en',
			defaultLocale: 'en',
			// The Cloudflare adapter's ExecutionContext.
			...(ctx ? { runtime: { ctx } } : {}),
		} as never,
	})
}

describe('/get-app', () => {
	it('redirects to the store without waiting for the tap count', async () => {
		// A count that never finishes must not hold the redirect.
		org.recordAppTap.mockReturnValue(new Promise(() => {}))
		const waitUntil = vi.fn()
		const response = await render({ waitUntil })
		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe(APP_STORE)
		expect(response.headers.get('cache-control')).toBe('private, no-store')
		expect(org.recordAppTap).toHaveBeenCalledWith({
			slug: 'studio',
			host: null,
			placement: 'footer',
			store: 'app_store',
		})
		expect(waitUntil).toHaveBeenCalledWith(
			org.recordAppTap.mock.results[0]!.value,
		)
	})

	it('redirects a link preview without counting it', async () => {
		org.recordAppTap.mockClear()
		const response = await render(undefined, 'Slackbot-LinkExpanding 1.0')
		expect(response.status).toBe(302)
		expect(org.recordAppTap).not.toHaveBeenCalled()
	})

	it('a desktop visitor sees every live store even when that placement is off', async () => {
		org.recordAppTap.mockClear()
		const response = await render(
			undefined,
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
			{
				url: 'https://studio.example/get-app?p=banner',
				invite: { banner: false, footer: false, bannerText: '' },
			},
		)
		expect(response.status).toBe(200)
		const html = await response.text()
		// The store buttons (through /get-app, so a tap is attributed) and the QR code.
		expect(html).toContain('data-app-invite-section="banner"')
		expect(html).toContain('store=app_store')
		expect(html).toContain('data-app-qr')
		expect(org.recordAppTap).not.toHaveBeenCalled()
	})

	it('still redirects without a Workers context', async () => {
		org.recordAppTap.mockReturnValue(new Promise(() => {}))
		const response = await render()
		expect(response.status).toBe(302)
	})
})
