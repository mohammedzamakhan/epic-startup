import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LoyaltyTriggerSettings } from './loyalty-trigger-settings.tsx'

const TIERS = [
	{ id: 't-silver', name: 'Silver' },
	{ id: 't-gold', name: 'Gold' },
]

describe('LoyaltyTriggerSettings', () => {
	it('shows the standing fields, empty by default, without expiring fields', () => {
		const html = renderToStaticMarkup(
			<LoyaltyTriggerSettings
				triggerType="loyalty_tier_reached"
				config={{}}
				onChange={() => {}}
				tiers={TIERS}
			/>,
		)
		expect(html).toContain('Loyalty audience')
		expect(html).toContain('Any tier')
		expect(html).toContain('Lowest balance')
		expect(html).not.toContain('about to expire')
	})

	it('hides the tier picker when the program has no tiers', () => {
		const html = renderToStaticMarkup(
			<LoyaltyTriggerSettings
				triggerType="loyalty_welcome_paid"
				config={{}}
				onChange={() => {}}
			/>,
		)
		expect(html).not.toContain('Any tier')
	})

	it('keeps a saved tier as saved when the tiers could not be read', () => {
		const html = renderToStaticMarkup(
			<LoyaltyTriggerSettings
				triggerType="loyalty_tier_reached"
				config={{ loyaltyAudience: { tierId: 't-silver' } }}
				onChange={() => {}}
			/>,
		)
		expect(html).toContain('Saved tier')
		expect(html).not.toContain('This tier was removed')
	})

	it('shows saved values, the expiring fields, and warns about a removed tier', () => {
		const html = renderToStaticMarkup(
			<LoyaltyTriggerSettings
				triggerType="loyalty_points_expiring"
				config={{
					loyaltyAudience: { tierId: 't-gone', minBalance: 9, maxBalance: 3 },
					expiringNoticeDays: 7,
					minExpiringPoints: 25,
				}}
				onChange={() => {}}
				tiers={TIERS}
			/>,
		)
		expect(html).toContain('value="9"')
		expect(html).toContain('value="25"')
		expect(html).toContain('7 days before')
		expect(html).toContain('This tier was removed')
		expect(html).toContain('cannot be above the highest')
		// The messages are tied to their fields.
		expect(html).toMatch(
			/id="loyaltyMinBalance"[^>]*aria-invalid="true"[^>]*aria-describedby="loyaltyBalanceRangeError"|aria-invalid="true"[^>]*aria-describedby="loyaltyBalanceRangeError"[^>]*id="loyaltyMinBalance"/,
		)
		expect(html).toContain('aria-describedby="loyaltyTierError"')
	})
})
