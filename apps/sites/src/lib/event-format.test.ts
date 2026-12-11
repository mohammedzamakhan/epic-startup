import { describe, expect, it } from 'vitest'
import { formatOccurrence } from './event-format'

describe('formatOccurrence', () => {
	const at = (iso: string) => Date.parse(iso)

	it('keeps a same-day range compact', () => {
		expect(
			formatOccurrence(
				{
					startMs: at('2026-12-20T19:00:00-05:00'),
					endMs: at('2026-12-20T22:00:00-05:00'),
				},
				'America/New_York',
				'en-US',
			),
		).toBe('Sun, Dec 20 · 7:00 PM – 10:00 PM')
	})

	it('names the end date of an event that runs past midnight', () => {
		expect(
			formatOccurrence(
				{
					startMs: at('2026-12-20T19:00:00-05:00'),
					endMs: at('2026-12-21T02:00:00-05:00'),
				},
				'America/New_York',
				'en-US',
			),
		).toBe('Sun, Dec 20 · 7:00 PM – Mon, Dec 21 · 2:00 AM')
		// A whole day: start and end at the same time, a day apart.
		expect(
			formatOccurrence(
				{
					startMs: at('2026-12-20T19:00:00-05:00'),
					endMs: at('2026-12-21T19:00:00-05:00'),
				},
				'America/New_York',
				'en-US',
			),
		).toBe('Sun, Dec 20 · 7:00 PM – Mon, Dec 21 · 7:00 PM')
	})
})
