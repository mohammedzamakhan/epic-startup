/**
 * `/profile/rewards` renders. The Sites `msg` runtime throws on a template
 * with interpolations, so every message names its placeholders in braces and
 * the page passes them back as literal values for the page script to fill.
 * Run with `vitest -c vitest.astro.config.ts`.
 */
import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it, vi } from 'vitest'
import { createSiteI18n } from '~/lib/i18n'
import { REWARDS_PLACEHOLDERS } from '~/lib/loyalty-wallet'

vi.mock('varlock/env', () => ({ ENV: {} }))

const { default: RewardsPage } = await import('../pages/profile/rewards.astro')

async function render(locale: 'en' | 'ar') {
	const container = await AstroContainer.create()
	return container.renderToResponse(RewardsPage, {
		request: new Request('https://studio.example/profile/rewards'),
		locals: {
			organization: {
				id: 'org_1',
				name: 'Studio',
				slug: 'studio',
				locales: ['en', 'ar'],
				defaultLocale: 'en',
			},
			orgSlug: 'studio',
			customHost: null,
			i18n: createSiteI18n(locale),
			requestedLocale: locale,
			defaultLocale: 'en',
		} as never,
	})
}

function labelsOf(html: string): Record<string, string> {
	const match = /data-labels="([^"]*)"/.exec(html)
	expect(match, 'data-labels attribute').toBeTruthy()
	const json = match![1]!
		.replaceAll('&quot;', '"')
		.replaceAll('&#39;', "'")
		.replaceAll('&amp;', '&')
	return JSON.parse(json) as Record<string, string>
}

describe('/profile/rewards', () => {
	it('renders, keeping the placeholders for the page script', async () => {
		const response = await render('en')
		expect(response.status).toBe(200)
		const labels = labelsOf(await response.text())
		expect(labels.tierCurrent).toBe('Your tier: {tier}')
		expect(labels.tierNext).toBe('{count} more {unit} to reach {tier}.')
		expect(labels.referralApplied).toBe(
			'Code applied. You will get {points} {unit} when you first earn.',
		)
	})

	it('uses the existing translations', async () => {
		const response = await render('ar')
		expect(response.status).toBe(200)
		const labels = labelsOf(await response.text())
		expect(labels.tierCurrent).toBe('مستواك: {tier}')
	})

	it.each(['en', 'ar'] as const)(
		'leaves only known placeholders in every %s label',
		async (locale) => {
			const labels = labelsOf(await (await render(locale)).text())
			const allowed = new Set<string>(REWARDS_PLACEHOLDERS)
			const problems = Object.entries(labels).flatMap(([key, text]) => [
				...(text.includes('undefined') ? [`${key}: undefined`] : []),
				...[...text.matchAll(/\{([A-Za-z]+)\}/g)]
					.map((match) => match[1]!)
					.filter((name) => !allowed.has(name))
					.map((name) => `${key}: {${name}}`),
			])
			expect(problems).toEqual([])
		},
	)
})
