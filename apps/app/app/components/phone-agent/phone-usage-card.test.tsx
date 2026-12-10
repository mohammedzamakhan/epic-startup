// @vitest-environment jsdom

import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type PhoneUsageView } from '#app/utils/phone-agent/usage.server.ts'
import { PhoneUsageCard } from './phone-usage-card.tsx'

const usage = (overrides: Partial<PhoneUsageView> = {}): PhoneUsageView => ({
	periodKey: '2026-11',
	final: false,
	calls: 42,
	minutesUsed: 120,
	minutesIncluded: 100,
	minutesExtra: 20,
	extraMinuteMinor: 15,
	estimatedCostMinor: 300,
	currency: 'USD',
	projectedMinutes: 360,
	projectedExtraMinutes: 260,
	projectedCostMinor: 3900,
	percentUsed: 1.2,
	locations: [],
	daily: [],
	resetsAt: Date.parse('2026-12-01T00:00:00Z'),
	...overrides,
})

function renderCard(value: PhoneUsageView) {
	render(
		<I18nProvider i18n={i18n}>
			<PhoneUsageCard usage={value} scopes={[]} />
		</I18nProvider>,
	)
}

describe('PhoneUsageCard', () => {
	beforeEach(() => i18n.loadAndActivate({ locale: 'en', messages: {} }))
	afterEach(() => cleanup())

	it('shows minutes against the plan, the extra cost and the projection', () => {
		renderCard(usage())
		expect(screen.getByText('of 100 included minutes')).toBeInTheDocument()
		expect(screen.getByText('20 · $3.00')).toBeInTheDocument()
		expect(screen.getByText('360 minutes · about $39.00')).toBeInTheDocument()
		expect(screen.getByText('Estimate · resets December 1')).toBeInTheDocument()
		expect(
			screen.getByRole('progressbar', { name: 'Included minutes used' }),
		).toHaveAttribute('aria-valuetext', '120% of included minutes')
	})

	it('reads as final and within the plan when nothing is extra', () => {
		renderCard(
			usage({
				final: true,
				minutesUsed: 40,
				minutesExtra: 0,
				estimatedCostMinor: 0,
				percentUsed: 0.4,
			}),
		)
		expect(screen.getByText('Final for the month')).toBeInTheDocument()
		expect(screen.getByText('None')).toBeInTheDocument()
		expect(screen.queryByText('At this pace')).toBeNull()
	})

	it('has no bar when the plan includes no minutes', () => {
		renderCard(usage({ minutesIncluded: 0, percentUsed: null }))
		expect(
			screen.getByText('minutes (your plan includes none)'),
		).toBeInTheDocument()
		expect(screen.queryByRole('progressbar')).toBeNull()
	})
})
