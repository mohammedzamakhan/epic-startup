import { describe, expect, it } from 'vitest'
import { parseDateList } from './date-list.ts'

describe('parseDateList', () => {
	it('splits on Latin commas, Arabic commas and spaces', () => {
		expect(
			parseDateList('2027-05-01، 2027-05-02,2027-05-03  2027-05-04'),
		).toEqual({
			dates: ['2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04'],
			invalid: [],
		})
	})

	it('returns what is not a date instead of dropping it', () => {
		expect(parseDateList('2027-05-01, 2027-02-30, 1/5/2027, ')).toEqual({
			dates: ['2027-05-01'],
			invalid: ['2027-02-30', '1/5/2027'],
		})
	})
})
