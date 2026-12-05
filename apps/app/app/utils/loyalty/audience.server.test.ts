import { describe, expect, it } from 'vitest'
import { readLoyaltyAudienceForm } from './audience.server.ts'

function form(entries: Record<string, string>) {
	const data = new FormData()
	for (const [key, value] of Object.entries(entries)) data.set(key, value)
	return data
}

describe('readLoyaltyAudienceForm', () => {
	it('leaves the stored rule alone when the control was not shown', () => {
		expect(readLoyaltyAudienceForm(form({}))).toEqual({ status: 'untouched' })
	})

	it('removes the rule when every field is empty', () => {
		expect(readLoyaltyAudienceForm(form({ loyaltyAudience: '1' }))).toEqual({
			status: 'set',
			filter: null,
		})
	})

	it('builds a filter from the fields', () => {
		expect(
			readLoyaltyAudienceForm(
				form({
					loyaltyAudience: '1',
					loyaltyTierId: 't1',
					loyaltyMinBalance: '10',
					loyaltyMaxBalance: '50',
					loyaltyMinLifetime: '100',
				}),
			),
		).toEqual({
			status: 'set',
			filter: {
				tierId: 't1',
				minBalance: 10,
				maxBalance: 50,
				minLifetimeEarned: 100,
			},
		})
	})

	it('refuses bad numbers and an inverted range', () => {
		expect(
			readLoyaltyAudienceForm(
				form({ loyaltyAudience: '1', loyaltyMinBalance: '-3' }),
			),
		).toEqual({ status: 'invalid' })
		expect(
			readLoyaltyAudienceForm(
				form({
					loyaltyAudience: '1',
					loyaltyMinBalance: '9',
					loyaltyMaxBalance: '2',
				}),
			),
		).toEqual({ status: 'invalid' })
	})
})
