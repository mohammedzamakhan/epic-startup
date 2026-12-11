import { describe, expect, it, vi } from 'vitest'

vi.mock('~/lib/worker-env', () => ({
	getAppServiceBinding: () => null,
	getPublicAppUrl: () => 'https://app.example.test',
}))

vi.mock('varlock/env', () => ({
	ENV: { PUBLIC_APP_URL: 'https://app.example.test/' },
}))

const { applyVerifiedPreview, resolveSeoImageUrl } =
	await import('./page-preview')

function cookies(values: Record<string, string>) {
	return {
		get: (name: string) =>
			name in values ? { value: values[name] } : undefined,
	} as never
}

describe('applyVerifiedPreview', () => {
	it('falls back to the site default language, as the published page does', async () => {
		const page = {
			previewVerified: true,
			sections: [],
		} as unknown as Parameters<typeof applyVerifiedPreview>[0] & {
			sections: Array<{ config: unknown }>
		}
		const sections = [
			{
				type: 'events',
				config: { heading: { fr: 'À venir', en: 'Upcoming' } },
			},
		]
		await applyVerifiedPreview(page, { defaultLocale: 'fr' } as never, {
			url: new URL('https://studio.example/events?preview=true'),
			request: new Request('https://studio.example/events'),
			cookies: cookies({
				epic_preview_sections: encodeURIComponent(JSON.stringify(sections)),
			}),
			requestedLocale: 'de',
		})
		expect(page!.sections[0]!.config).toEqual({ heading: 'À venir' })
	})
})

describe('resolveSeoImageUrl', () => {
	it('keeps an absolute address in any letter case and makes an App path absolute', () => {
		expect(resolveSeoImageUrl('HTTPS://cdn.example/a.png')).toBe(
			'HTTPS://cdn.example/a.png',
		)
		expect(resolveSeoImageUrl('https://cdn.example/a.png')).toBe(
			'https://cdn.example/a.png',
		)
		expect(resolveSeoImageUrl('/resources/images?id=1')).toBe(
			'https://app.example.test/resources/images?id=1',
		)
		expect(resolveSeoImageUrl(null)).toBeNull()
	})
})
