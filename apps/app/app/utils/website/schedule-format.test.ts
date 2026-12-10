import { describe, expect, it } from 'vitest'
import { resolveFormInstant, toDateTimeInputValue } from './schedule-format.ts'

const NEW_YORK = 'America/New_York'

describe('resolveFormInstant (#721)', () => {
	// Clocks went back on 2026-11-01: 01:30 happened twice.
	const firstPass = new Date('2026-11-01T05:30:00Z') // EDT
	const secondPass = new Date('2026-11-01T06:30:00Z') // EST

	it('shows both instants as the same wall time', () => {
		expect(toDateTimeInputValue(firstPass, NEW_YORK)).toBe('2026-11-01T01:30')
		expect(toDateTimeInputValue(secondPass, NEW_YORK)).toBe('2026-11-01T01:30')
	})

	it('keeps the stored instant of the repeated hour when it was not edited', () => {
		for (const stored of [firstPass, secondPass]) {
			const resolved = resolveFormInstant(
				'2026-11-01T01:30',
				stored.toISOString(),
				NEW_YORK,
			)
			expect(resolved?.toISOString()).toBe(stored.toISOString())
		}
	})

	it('converts the wall time when there is no stored instant', () => {
		expect(
			resolveFormInstant('2026-07-04T18:00', '', NEW_YORK)?.toISOString(),
		).toBe('2026-07-04T22:00:00.000Z')
	})

	it('ignores a stored instant that no longer matches the wall time (it was edited)', () => {
		expect(
			resolveFormInstant(
				'2026-07-04T19:00',
				'2026-07-04T22:00:00.000Z',
				NEW_YORK,
			)?.toISOString(),
		).toBe('2026-07-04T23:00:00.000Z')
	})

	it('ignores a damaged stored instant', () => {
		expect(
			resolveFormInstant(
				'2026-07-04T18:00',
				'not a date',
				NEW_YORK,
			)?.toISOString(),
		).toBe('2026-07-04T22:00:00.000Z')
	})

	it('is null for an empty field and for a time that does not exist', () => {
		expect(
			resolveFormInstant('', '2026-07-04T22:00:00.000Z', NEW_YORK),
		).toBeNull()
		// 02:30 on 2026-03-08 is skipped when clocks go forward.
		expect(resolveFormInstant('2026-03-08T02:30', '', NEW_YORK)).toBeNull()
	})
})
