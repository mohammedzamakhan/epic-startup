// @vitest-environment jsdom

import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderStaff } from '#tests/staff-render.tsx'
import { LoyaltyAudienceField } from './loyalty-audience-field.tsx'

afterEach(cleanup)

describe('LoyaltyAudienceField', () => {
	it('prefills the inputs and marks the control as rendered', () => {
		const { container } = renderStaff(
			<LoyaltyAudienceField
				tiers={[{ id: 't1', name: 'Silver' }]}
				defaults={{ tierId: 't1', minBalance: 5 }}
			/>,
		)
		expect(
			(screen.getByLabelText('Minimum balance') as HTMLInputElement).value,
		).toBe('5')
		expect(
			container.querySelector<HTMLInputElement>('[name=loyaltyAudience]')
				?.value,
		).toBe('1')
		expect(
			container.querySelector<HTMLInputElement>('[name=loyaltyTierId]')?.value,
		).toBe('t1')
	})
})
