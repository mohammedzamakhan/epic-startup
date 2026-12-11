import { parseLocalTimestamp } from '@repo/common/zoned-time'
import { describe, expect, it } from 'vitest'
import {
	ICAL_MAX_BYTES,
	ICAL_MAX_EVENTS,
	ICAL_MAX_OCCURRENCES,
	parseCalendar,
	plainText,
	TITLE_MAX,
} from './ical.ts'

const NOW = Date.UTC(2026, 2, 1, 12, 0, 0) // 1 March 2026

function calendar(...events: string[]) {
	return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nX-WR-CALNAME:Pub nights\r\n${events.join('\r\n')}\r\nEND:VCALENDAR\r\n`
}
function event(lines: string[]) {
	return `BEGIN:VEVENT\r\n${lines.join('\r\n')}\r\nEND:VEVENT`
}
function parse(text: string, defaultTimezone = 'Asia/Riyadh') {
	const result = parseCalendar(text, { defaultTimezone, now: NOW })
	if (!result.ok) throw new Error(result.error)
	return result
}

describe('one-off events', () => {
	it('reads a title, description and a time in the event time zone', () => {
		const { occurrences, name } = parse(
			calendar(
				event([
					'UID:quiz-1@google.com',
					'SUMMARY:Quiz night',
					'DESCRIPTION:Bring a team\\, win a prize\\nStarts at 8',
					'LOCATION:Back room',
					'DTSTART;TZID=Europe/London:20260312T200000',
					'DTEND;TZID=Europe/London:20260312T220000',
				]),
			),
		)
		expect(name).toBe('Pub nights')
		expect(occurrences).toEqual([
			{
				key: 'quiz-1@google.com',
				title: 'Quiz night',
				description: 'Bring a team, win a prize\nStarts at 8',
				location: 'Back room',
				startLocal: '2026-03-12T20:00',
				endLocal: '2026-03-12T22:00',
				timezone: 'Europe/London',
			},
		])
	})

	it('puts UTC times and floating times on the calendar zone', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:utc@x',
					'SUMMARY:Utc',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T190000Z',
				]),
				event([
					'UID:float@x',
					'SUMMARY:Floating',
					'DTSTART:20260313T200000',
					'DURATION:PT90M',
				]),
			),
			'Asia/Riyadh',
		)
		const byTitle = Object.fromEntries(occurrences.map((o) => [o.title, o]))
		// Riyadh is UTC+3 all year.
		expect(byTitle.Utc).toMatchObject({
			startLocal: '2026-03-12T20:00',
			endLocal: '2026-03-12T22:00',
			timezone: 'Asia/Riyadh',
		})
		expect(byTitle.Floating).toMatchObject({
			startLocal: '2026-03-13T20:00',
			endLocal: '2026-03-13T21:30',
		})
	})

	it('reads a duration written with seconds, as Outlook does', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:outlook@x',
					'SUMMARY:Outlook',
					'DTSTART:20260314T200000',
					'DURATION:P0DT2H30M0S',
				]),
				event([
					'UID:short@x',
					'SUMMARY:Short',
					'DTSTART:20260315T200000',
					'DURATION:PT1H0M0S',
				]),
			),
		)
		const byTitle = Object.fromEntries(occurrences.map((o) => [o.title, o]))
		expect(byTitle.Outlook).toMatchObject({ endLocal: '2026-03-14T22:30' })
		expect(byTitle.Short).toMatchObject({ endLocal: '2026-03-15T21:00' })
	})

	it('treats an unknown TZID as the calendar zone and an all-day event as the whole day', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:win@x',
					'SUMMARY:Windows zone',
					'DTSTART;TZID=Eastern Standard Time:20260312T200000',
					'DTEND;TZID=Eastern Standard Time:20260312T210000',
				]),
				event([
					'UID:day@x',
					'SUMMARY:Open day',
					'DTSTART;VALUE=DATE:20260320',
					'DTEND;VALUE=DATE:20260321',
				]),
			),
		)
		expect(occurrences.find((o) => o.title === 'Windows zone')?.timezone).toBe(
			'Asia/Riyadh',
		)
		expect(occurrences.find((o) => o.title === 'Open day')).toMatchObject({
			startLocal: '2026-03-20T00:00',
			endLocal: '2026-03-20T23:59',
		})
	})

	it('leaves out events that are over or beyond the 90 day window', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:past@x',
					'SUMMARY:Past',
					'DTSTART:20260101T100000Z',
					'DTEND:20260101T110000Z',
				]),
				event([
					'UID:far@x',
					'SUMMARY:Far',
					'DTSTART:20261001T100000Z',
					'DTEND:20261001T110000Z',
				]),
				event([
					'UID:soon@x',
					'SUMMARY:Soon',
					'DTSTART:20260401T100000Z',
					'DTEND:20260401T110000Z',
				]),
			),
		)
		expect(occurrences.map((o) => o.title)).toEqual(['Soon'])
	})
})

describe('stable ids', () => {
	it('a one-off keeps its id when the calendar moves or renames it', () => {
		const a = parse(
			calendar(
				event([
					'UID:one@x',
					'SUMMARY:A',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T180000Z',
				]),
			),
		)
		const b = parse(
			calendar(
				event([
					'UID:one@x',
					'SUMMARY:B',
					'DTSTART:20260315T150000Z',
					'DTEND:20260315T160000Z',
				]),
			),
		)
		expect(a.occurrences[0]!.key).toBe('one@x')
		expect(b.occurrences[0]!.key).toBe('one@x')
	})
	it('a repeating event is told apart by the date of each instance, not its time', () => {
		const rule = (time: string) =>
			parse(
				calendar(
					event([
						'UID:rep@x',
						'SUMMARY:R',
						`DTSTART:20260303T${time}00Z`,
						`DTEND:20260303T${time}00Z`,
						'RRULE:FREQ=WEEKLY;COUNT=3',
					]),
				),
			)
		expect(rule('1800').occurrences.map((o) => o.key)).toEqual(
			rule('1900').occurrences.map((o) => o.key),
		)
		expect(rule('1800').occurrences[0]!.key).toBe('rep@x|2026-03-03')
	})
})

describe('recurring events', () => {
	const weekly = (extra: string[] = [], zone = 'America/New_York') =>
		event([
			'UID:trivia@x',
			'SUMMARY:Trivia Thursday',
			`DTSTART;TZID=${zone}:20260226T200000`,
			`DTEND;TZID=${zone}:20260226T220000`,
			'RRULE:FREQ=WEEKLY;BYDAY=TH',
			...extra,
		])

	it('expands a weekly event for the next 90 days', () => {
		const { occurrences } = parse(calendar(weekly()), 'America/New_York')
		expect(occurrences.length).toBeGreaterThanOrEqual(12)
		expect(occurrences.length).toBeLessThanOrEqual(14)
		expect(occurrences.every((o) => o.startLocal.endsWith('T20:00'))).toBe(true)
		// Thursdays only.
		for (const o of occurrences) {
			expect(
				new Date(`${o.startLocal.slice(0, 10)}T00:00:00Z`).getUTCDay(),
			).toBe(4)
		}
		expect(occurrences[0]!.startLocal).toBe('2026-03-05T20:00')
	})

	it('keeps 20:00 local across a daylight-saving change (never adds 7 x 24 hours)', () => {
		const { occurrences } = parse(calendar(weekly()), 'America/New_York')
		const before = occurrences.find((o) => o.startLocal === '2026-03-05T20:00')!
		const after = occurrences.find((o) => o.startLocal === '2026-03-12T20:00')!
		const gap =
			parseLocalTimestamp(after.startLocal, after.timezone) -
			parseLocalTimestamp(before.startLocal, before.timezone)
		// The US changed to summer time on 8 March: that week is one hour shorter.
		expect(gap).toBe(7 * 86_400_000 - 3_600_000)
	})

	it('handles a Riyadh event, which has no daylight saving', () => {
		const { occurrences } = parse(
			calendar(weekly([], 'Asia/Riyadh')),
			'Asia/Riyadh',
		)
		const a = occurrences[0]!
		const b = occurrences[1]!
		expect(
			parseLocalTimestamp(b.startLocal, b.timezone) -
				parseLocalTimestamp(a.startLocal, a.timezone),
		).toBe(7 * 86_400_000)
	})

	it('skips an EXDATE and drops a cancelled instance', () => {
		const { occurrences } = parse(
			calendar(weekly(['EXDATE;TZID=America/New_York:20260312T200000'])),
			'America/New_York',
		)
		const days = occurrences.map((o) => o.startLocal.slice(0, 10))
		expect(days).toContain('2026-03-05')
		expect(days).not.toContain('2026-03-12')
		expect(days).toContain('2026-03-19')
	})

	it('moves one instance with RECURRENCE-ID and keeps the rest', () => {
		const moved = event([
			'UID:trivia@x',
			'RECURRENCE-ID;TZID=America/New_York:20260312T200000',
			'SUMMARY:Trivia Thursday (special)',
			'DTSTART;TZID=America/New_York:20260312T190000',
			'DTEND;TZID=America/New_York:20260312T210000',
		])
		const { occurrences } = parse(calendar(weekly(), moved), 'America/New_York')
		const special = occurrences.find((o) => o.title.includes('special'))!
		expect(special.startLocal).toBe('2026-03-12T19:00')
		expect(
			occurrences.filter((o) => o.startLocal.startsWith('2026-03-12')),
		).toHaveLength(1)
		expect(occurrences.some((o) => o.startLocal === '2026-03-19T20:00')).toBe(
			true,
		)
	})

	it('a cancelled event leaves nothing behind, and a cancelled override removes only its instance', () => {
		const cancelledSeries = event([
			'UID:gone@x',
			'SUMMARY:Gone',
			'STATUS:CANCELLED',
			'DTSTART:20260312T170000Z',
			'DTEND:20260312T180000Z',
		])
		expect(parse(calendar(cancelledSeries)).occurrences).toEqual([])
		const cancelledInstance = event([
			'UID:trivia@x',
			'RECURRENCE-ID;TZID=America/New_York:20260312T200000',
			'STATUS:CANCELLED',
			'DTSTART;TZID=America/New_York:20260312T200000',
			'DTEND;TZID=America/New_York:20260312T220000',
		])
		const { occurrences } = parse(
			calendar(weekly(), cancelledInstance),
			'America/New_York',
		)
		const days = occurrences.map((o) => o.startLocal.slice(0, 10))
		expect(days).not.toContain('2026-03-12')
		expect(days).toContain('2026-03-19')
	})

	it('keeps an extra same-day time under one key whether or not the rule date is there', () => {
		const base = [
			'UID:same@x',
			'SUMMARY:Same day',
			'DTSTART:20260303T180000Z',
			'DTEND:20260303T190000Z',
			'RRULE:FREQ=WEEKLY;COUNT=2',
			'RDATE:20260310T220000Z',
		]
		const keysOf = (lines: string[]) =>
			parse(calendar(event(lines)), 'UTC')
				.occurrences.map((o) => o.key)
				.sort()
		const all = keysOf(base)
		// Excluding the rule's 10 March leaves the extra time with its own key.
		const without = keysOf([...base, 'EXDATE:20260310T180000Z'])
		const extra = all.find((key) => key.includes('2026-03-10T'))
		expect(extra).toBeDefined()
		expect(without).toContain(extra)
		expect(without).toHaveLength(all.length - 1)
	})

	it('UNTIL bounds the rule, not the extra dates', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:until@x',
					'SUMMARY:Until',
					'DTSTART:20260303T180000Z',
					'DTEND:20260303T190000Z',
					'RRULE:FREQ=WEEKLY;UNTIL=20260310T180000Z',
					'RDATE:20260320T180000Z',
				]),
			),
			'UTC',
		)
		expect(occurrences.map((o) => o.startLocal)).toEqual([
			'2026-03-03T18:00',
			'2026-03-10T18:00',
			'2026-03-20T18:00',
		])
	})

	it('reads COUNT, UNTIL, interval, monthly weekday and monthly date rules', () => {
		const count = parse(
			calendar(
				event([
					'UID:count@x',
					'SUMMARY:Count',
					'DTSTART:20260303T180000Z',
					'DTEND:20260303T190000Z',
					'RRULE:FREQ=DAILY;COUNT=3',
				]),
			),
		)
		expect(count.occurrences).toHaveLength(3)
		const until = parse(
			calendar(
				event([
					'UID:until@x',
					'SUMMARY:Until',
					'DTSTART:20260303T180000Z',
					'DTEND:20260303T190000Z',
					'RRULE:FREQ=WEEKLY;UNTIL=20260320T000000Z',
				]),
			),
		)
		expect(until.occurrences.map((o) => o.startLocal.slice(0, 10))).toEqual([
			'2026-03-03',
			'2026-03-10',
			'2026-03-17',
		])
		const biweekly = parse(
			calendar(
				event([
					'UID:bi@x',
					'SUMMARY:Bi',
					'DTSTART:20260303T180000Z',
					'DTEND:20260303T190000Z',
					'RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=3',
				]),
			),
		)
		expect(biweekly.occurrences.map((o) => o.startLocal.slice(0, 10))).toEqual([
			'2026-03-03',
			'2026-03-17',
			'2026-03-31',
		])
		const secondFriday = parse(
			calendar(
				event([
					'UID:ff@x',
					'SUMMARY:Second Friday',
					'DTSTART;TZID=Asia/Riyadh:20260313T200000',
					'DTEND;TZID=Asia/Riyadh:20260313T220000',
					'RRULE:FREQ=MONTHLY;BYDAY=2FR',
				]),
			),
		)
		expect(
			secondFriday.occurrences.map((o) => o.startLocal.slice(0, 10)),
		).toEqual(
			['2026-03-13', '2026-04-10', '2026-05-08', '2026-06-12'].filter(
				(d) => d <= '2026-05-30',
			),
		)
		const lastDay = parse(
			calendar(
				event([
					'UID:ld@x',
					'SUMMARY:Last day',
					'DTSTART;TZID=Asia/Riyadh:20260331T200000',
					'DTEND;TZID=Asia/Riyadh:20260331T210000',
					'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1',
				]),
			),
		)
		expect(lastDay.occurrences.map((o) => o.startLocal.slice(0, 10))).toEqual(
			['2026-03-31', '2026-04-30', '2026-05-31'].filter(
				(d) => d <= '2026-05-30',
			),
		)
	})

	it('caps the occurrences of a feed', () => {
		const text = calendar(
			event([
				'UID:daily@x',
				'SUMMARY:Daily',
				'DTSTART:20260302T180000Z',
				'DTEND:20260302T190000Z',
				'RRULE:FREQ=DAILY',
			]),
			...Array.from({ length: 150 }, (_, i) =>
				event([
					`UID:e${i}@x`,
					`SUMMARY:E${i}`,
					`DTSTART:2026031${(i % 9) + 1}T100000Z`,
					`DTEND:2026031${(i % 9) + 1}T110000Z`,
				]),
			),
		)
		expect(parse(text).occurrences.length).toBeLessThanOrEqual(
			ICAL_MAX_OCCURRENCES,
		)
	})
})

describe('untrusted content stays inert', () => {
	it('keeps markup as plain text and strips control and direction characters', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:xss@x',
					'SUMMARY:<script>alert(1)</script> Trivia‮',
					'DESCRIPTION:<img src=x onerror=alert(1)>\\nline\u0000two',
					'LOCATION:<b>Hall</b>',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T180000Z',
				]),
			),
		)
		const [o] = occurrences
		// Text, not markup: it is a string that every renderer escapes.
		expect(typeof o!.title).toBe('string')
		expect(o!.title).toBe('<script>alert(1)</script> Trivia')
		expect(o!.title).not.toMatch(/[‮\u0000]/u)
		expect(o!.description).toBe('<img src=x onerror=alert(1)>\nlinetwo')
		expect(o!.description).not.toContain('\u0000')
	})

	it('cuts long text and ignores a nested alarm and unknown properties', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:long@x',
					`SUMMARY:${'A'.repeat(TITLE_MAX + 100)}`,
					'X-EVIL:javascript:alert(1)',
					'BEGIN:VALARM',
					'ACTION:EMAIL',
					'SUMMARY:alarm title must not leak',
					'END:VALARM',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T180000Z',
				]),
			),
		)
		expect(occurrences[0]!.title).toHaveLength(TITLE_MAX)
		expect(JSON.stringify(occurrences)).not.toContain('alarm title')
		expect(JSON.stringify(occurrences)).not.toContain('javascript')
	})

	it('keeps a title and a place on one line, so no line break can reach a file', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:nl@x',
					'SUMMARY:Quiz\\nBEGIN:VEVENT\\nSUMMARY:Injected',
					'LOCATION:Hall\\nFloor 2',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T180000Z',
				]),
			),
		)
		expect(occurrences[0]!.title).toBe('Quiz BEGIN:VEVENT SUMMARY:Injected')
		expect(occurrences[0]!.title).not.toContain('\n')
		expect(occurrences[0]!.location).toBe('Hall Floor 2')
	})

	it('plainText unescapes iCalendar and trims', () => {
		expect(plainText('a\\, b\\; c\\\\ d\\nE', 50)).toBe('a, b; c\\ d\nE')
		expect(plainText('  spaced   out  ', 50)).toBe('spaced out')
	})
})

describe('what is not a calendar', () => {
	it('refuses HTML, JSON, empty, truncated and oversized input', () => {
		for (const text of [
			'',
			'<html><script>alert(1)</script></html>',
			'{"a":1}',
			'BEGIN:VEVENT\nEND:VEVENT',
			'BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:cut@x',
		]) {
			expect(parseCalendar(text, { defaultTimezone: 'UTC', now: NOW })).toEqual(
				{
					ok: false,
					error: 'invalid_calendar',
				},
			)
		}
		expect(
			parseCalendar(
				`BEGIN:VCALENDAR\n${'X'.repeat(ICAL_MAX_BYTES)}\nEND:VCALENDAR`,
				{
					defaultTimezone: 'UTC',
					now: NOW,
				},
			),
		).toEqual({ ok: false, error: 'too_large' })
	})

	it('refuses components that close out of order', () => {
		const opts = { defaultTimezone: 'UTC', now: NOW }
		// `END:VTODO` would close the VALARM, then `END:VEVENT` the event.
		const mismatched = calendar(
			event([
				'UID:alarm@x',
				'SUMMARY:With alarm',
				'DTSTART:20260312T170000Z',
				'BEGIN:VALARM',
				'TRIGGER:-PT15M',
				'END:VTODO',
			]),
		)
		expect(parseCalendar(mismatched, opts)).toEqual({
			ok: false,
			error: 'invalid_calendar',
		})
		// A stray END inside an event is refused too.
		expect(
			parseCalendar(
				calendar(
					event(['UID:stray@x', 'DTSTART:20260312T170000Z', 'END:VALARM']),
				),
				opts,
			),
		).toEqual({ ok: false, error: 'invalid_calendar' })
		// A well-formed alarm still reads.
		const ok = parseCalendar(
			calendar(
				event([
					'UID:fine@x',
					'SUMMARY:Fine',
					'DTSTART:20260312T170000Z',
					'BEGIN:VALARM',
					'TRIGGER:-PT15M',
					'END:VALARM',
				]),
			),
			opts,
		)
		expect(ok.ok && ok.occurrences.map((o) => o.title)).toEqual(['Fine'])
	})

	it('survives a feed of garbage events and counts what it could not read', () => {
		const result = parse(
			calendar(
				event(['UID:nodate@x', 'SUMMARY:No date']),
				event(['SUMMARY:No uid', 'DTSTART:20260312T170000Z']),
				event(['UID:baddate@x', 'SUMMARY:Bad', 'DTSTART:20261399T170000Z']),
				event([
					'UID:ok@x',
					'SUMMARY:Fine',
					'DTSTART:20260312T170000Z',
					'DTEND:20260312T180000Z',
				]),
			),
		)
		expect(result.occurrences.map((o) => o.title)).toEqual(['Fine'])
		expect(result.skipped).toBeGreaterThanOrEqual(3)
	})

	const upcoming = (i: number, extra: string[] = []) =>
		event([
			`UID:m${i}@x`,
			`SUMMARY:M${i}`,
			'DTSTART:20260312T170000Z',
			'DTEND:20260312T180000Z',
			...extra,
		])

	it('refuses a feed with more upcoming events than the limit, instead of reading part of it', () => {
		const many = Array.from({ length: ICAL_MAX_EVENTS + 50 }, (_, i) =>
			upcoming(i),
		)
		const result = parseCalendar(calendar(...many), {
			defaultTimezone: 'Asia/Riyadh',
			now: NOW,
		})
		expect(result).toEqual({ ok: false, error: 'too_many_events' })
	})

	it('does not count events that are long over toward the limit', () => {
		const history = Array.from({ length: ICAL_MAX_EVENTS + 500 }, (_, i) =>
			event([
				`UID:old${i}@x`,
				'SUMMARY:Old',
				'DTSTART:20240312T170000Z',
				'DTEND:20240312T180000Z',
			]),
		)
		const result = parse(calendar(...history, upcoming(1), upcoming(2)))
		expect(result.occurrences.map((o) => o.title)).toEqual(['M1', 'M2'])
		expect(result.partial).toBe(false)
	})

	it('names what the occurrence cap cut, so it is not mistaken for removed', () => {
		const some = Array.from({ length: ICAL_MAX_OCCURRENCES + 30 }, (_, i) =>
			upcoming(i),
		)
		const result = parse(calendar(...some))
		expect(result.occurrences).toHaveLength(ICAL_MAX_OCCURRENCES)
		expect(result.trimmedKeys).toHaveLength(30)
		const kept = new Set(result.occurrences.map((o) => o.key))
		expect(result.trimmedKeys.some((key) => kept.has(key))).toBe(false)
	})
})

describe('zones and instants', () => {
	it('a UTC weekly event moves with the wall clock after a daylight-saving change', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:utc@x',
					'SUMMARY:Utc weekly',
					'DTSTART:20260312T180000Z',
					'DTEND:20260312T190000Z',
					'RRULE:FREQ=WEEKLY;BYDAY=TH',
				]),
			),
			'Europe/London',
		)
		const before = occurrences.find((o) =>
			o.startLocal.startsWith('2026-03-19'),
		)!
		const after = occurrences.find((o) =>
			o.startLocal.startsWith('2026-04-02'),
		)!
		// The clocks went forward on 29 March: the same UTC moment is an hour later.
		expect(before.startLocal).toBe('2026-03-19T18:00')
		expect(after.startLocal).toBe('2026-04-02T19:00')
	})

	it('an EXDATE in UTC cancels the right instance after the change too', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:utc@x',
					'SUMMARY:Utc weekly',
					'DTSTART:20260312T180000Z',
					'DTEND:20260312T190000Z',
					'RRULE:FREQ=WEEKLY;BYDAY=TH',
					'EXDATE:20260402T180000Z',
				]),
			),
			'Europe/London',
		)
		const days = occurrences.map((o) => o.startLocal.slice(0, 10))
		expect(days).toContain('2026-03-26')
		expect(days).not.toContain('2026-04-02')
		expect(days).toContain('2026-04-09')
	})

	it('a moved instance named in UTC is found on a master that has its own zone', () => {
		const master = event([
			'UID:trivia@x',
			'SUMMARY:Trivia',
			'DTSTART;TZID=America/New_York:20260226T200000',
			'DTEND;TZID=America/New_York:20260226T220000',
			'RRULE:FREQ=WEEKLY;BYDAY=TH',
		])
		// 20:00 in New York on 12 March (summer time) is 00:00 UTC on the 13th.
		const moved = event([
			'UID:trivia@x',
			'RECURRENCE-ID:20260313T000000Z',
			'SUMMARY:Trivia (special)',
			'DTSTART;TZID=America/New_York:20260312T190000',
			'DTEND;TZID=America/New_York:20260312T210000',
		])
		const { occurrences } = parse(calendar(master, moved), 'Asia/Riyadh')
		const onThe12th = occurrences.filter((o) =>
			o.startLocal.startsWith('2026-03-12'),
		)
		expect(onThe12th).toHaveLength(1)
		expect(onThe12th[0]!.title).toBe('Trivia (special)')
	})
})

describe('review follow-ups', () => {
	it('refuses a calendar whose boundaries are not exact or whose event never closes', () => {
		const one = event([
			'UID:a@x',
			'SUMMARY:A',
			'DTSTART:20260312T170000Z',
			'DTEND:20260312T180000Z',
		])
		for (const text of [
			calendar(one).replace(
				/END:VCALENDAR\r\n$/u,
				'END:VCALENDAR-INCOMPLETE\r\n',
			),
			`BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${one}\r\nBEGIN:VEVENT\r\nUID:b@x\r\nEND:VCALENDAR\r\n`,
		]) {
			expect(parseCalendar(text, { defaultTimezone: 'UTC', now: NOW })).toEqual(
				{ ok: false, error: 'invalid_calendar' },
			)
		}
		// LF line endings stay fine.
		expect(
			parse(calendar(one).replace(/\r\n/gu, '\n')).occurrences,
		).toHaveLength(1)
	})

	it('an endless daily series that started years ago still reaches the window', () => {
		const result = parse(
			calendar(
				event([
					'UID:old@x',
					'SUMMARY:Old daily',
					'DTSTART;TZID=UTC:20100101T090000',
					'DTEND;TZID=UTC:20100101T100000',
					'RRULE:FREQ=DAILY',
				]),
			),
			'UTC',
		)
		expect(result.partial).toBe(false)
		expect(result.occurrences[0]!.startLocal).toBe('2026-03-02T09:00')
		expect(result.occurrences).toHaveLength(90)
	})

	it('applies the time of a date-time UNTIL', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:until@x',
					'SUMMARY:Until noon',
					'DTSTART:20260302T180000Z',
					'DTEND:20260302T190000Z',
					'RRULE:FREQ=DAILY;UNTIL=20260305T120000Z',
				]),
				event([
					'UID:until-exact@x',
					'SUMMARY:Until exact',
					'DTSTART:20260302T180000Z',
					'DTEND:20260302T190000Z',
					'RRULE:FREQ=DAILY;UNTIL=20260305T180000Z',
				]),
			),
			'UTC',
		)
		const dates = (uid: string) =>
			occurrences
				.filter((o) => o.key.startsWith(uid))
				.map((o) => o.startLocal.slice(0, 10))
		expect(dates('until@x')).toEqual(['2026-03-02', '2026-03-03', '2026-03-04'])
		expect(dates('until-exact@x')).toEqual([
			'2026-03-02',
			'2026-03-03',
			'2026-03-04',
			'2026-03-05',
		])
	})

	it('keeps two instances on the same date apart', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:twice@x',
					'SUMMARY:Twice',
					'DTSTART;TZID=UTC:20260310T100000',
					'DTEND;TZID=UTC:20260310T110000',
					'RDATE;TZID=UTC:20260310T160000',
				]),
			),
			'UTC',
		)
		expect(occurrences.map((o) => [o.key, o.startLocal])).toEqual([
			['twice@x|2026-03-10', '2026-03-10T10:00'],
			['twice@x|2026-03-10T16:00', '2026-03-10T16:00'],
		])
	})

	it('an old instance moved into the window does not cost a long series its upcoming dates', () => {
		// A daily series from 2009; its instance of 1 January 2010, more than
		// 4,000 steps before the sync, was moved to 5 March 2026.
		const result = parseCalendar(
			calendar(
				event([
					'UID:old@x',
					'SUMMARY:Daily',
					'DTSTART;TZID=UTC:20090101T100000',
					'DTEND;TZID=UTC:20090101T110000',
					'RRULE:FREQ=DAILY',
				]),
				event([
					'UID:old@x',
					'RECURRENCE-ID;TZID=UTC:20100101T100000',
					'DTSTART;TZID=UTC:20260305T150000',
					'DTEND;TZID=UTC:20260305T160000',
				]),
			),
			{ defaultTimezone: 'UTC', now: NOW },
		)
		if (!result.ok) throw new Error(result.error)
		expect(result.partial).toBe(false)
		const starts = result.occurrences.map((o) => o.startLocal)
		expect(starts).toContain('2026-03-02T10:00')
		expect(starts).toContain('2026-03-05T15:00')
		expect(
			result.occurrences.find((o) => o.startLocal === '2026-03-05T15:00')?.key,
		).toBe('old@x|2010-01-01')
	})

	it('an old instance moved to the last local day of the window, ahead of UTC, is kept', () => {
		// Window: 1 March 12:00 UTC + 90 days = 30 May 12:00 UTC, which is
		// already 31 May in Kiritimati (UTC+14).
		const result = parseCalendar(
			calendar(
				event([
					'UID:kiri@x',
					'SUMMARY:Daily',
					'DTSTART;TZID=Pacific/Kiritimati:20090101T090000',
					'DTEND;TZID=Pacific/Kiritimati:20090101T100000',
					'RRULE:FREQ=DAILY',
				]),
				event([
					'UID:kiri@x',
					'RECURRENCE-ID;TZID=Pacific/Kiritimati:20100101T090000',
					'DTSTART;TZID=Pacific/Kiritimati:20260531T010000',
					'DTEND;TZID=Pacific/Kiritimati:20260531T020000',
				]),
			),
			{ defaultTimezone: 'UTC', now: NOW },
		)
		if (!result.ok) throw new Error(result.error)
		expect(
			result.occurrences.find((o) => o.key === 'kiri@x|2010-01-01')?.startLocal,
		).toBe('2026-05-31T01:00')
	})

	it('a moved instance uses its own DURATION', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:dur@x',
					'SUMMARY:Weekly',
					'DTSTART;TZID=UTC:20260303T100000',
					'DTEND;TZID=UTC:20260303T110000',
					'RRULE:FREQ=WEEKLY;COUNT=2',
				]),
				event([
					'UID:dur@x',
					'RECURRENCE-ID;TZID=UTC:20260310T100000',
					'DTSTART;TZID=UTC:20260310T120000',
					'DURATION:PT2H',
				]),
			),
			'UTC',
		)
		expect(occurrences[1]).toMatchObject({
			startLocal: '2026-03-10T12:00',
			endLocal: '2026-03-10T14:00',
		})
	})

	it('reads an end in another zone on the start zone clock', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:zones@x',
					'SUMMARY:Zones',
					'DTSTART;TZID=America/New_York:20260312T090000',
					'DTEND;TZID=Europe/London:20260312T170000',
				]),
			),
		)
		// 17:00 London on 12 March 2026 is 13:00 in New York (EDT, London on GMT).
		expect(occurrences[0]).toMatchObject({
			startLocal: '2026-03-12T09:00',
			endLocal: '2026-03-12T13:00',
			timezone: 'America/New_York',
		})
	})

	it('expands a local rule up to the window end in its own zone', () => {
		const now = Date.UTC(2026, 2, 1, 12, 0, 0)
		const result = parseCalendar(
			calendar(
				event([
					'UID:kiri@x',
					'SUMMARY:Kiritimati',
					'DTSTART;TZID=Pacific/Kiritimati:20260302T010000',
					'DTEND;TZID=Pacific/Kiritimati:20260302T020000',
					'RRULE:FREQ=DAILY',
				]),
			),
			{ defaultTimezone: 'UTC', now, windowDays: 3 },
		)
		if (!result.ok) throw new Error(result.error)
		// The window ends 4 March 12:00 UTC: 5 March 02:00 in Kiritimati (UTC+14),
		// so the 5 March 01:00 instance (4 March 11:00 UTC) is inside it. The
		// 2 March one (1 March 11:00 UTC) is over.
		expect(result.occurrences.map((o) => o.startLocal.slice(0, 10))).toEqual([
			'2026-03-03',
			'2026-03-04',
			'2026-03-05',
		])
	})

	it('keeps the earliest occurrences whatever order the feed lists them in', () => {
		const filler = Array.from({ length: ICAL_MAX_OCCURRENCES * 4 }, (_, i) =>
			event([
				`UID:late${i}@x`,
				`SUMMARY:Late ${i}`,
				'DTSTART:20260520T170000Z',
				'DTEND:20260520T180000Z',
			]),
		)
		const daily = event([
			'UID:daily@x',
			'SUMMARY:Daily',
			'DTSTART:20260302T090000Z',
			'DTEND:20260302T100000Z',
			'RRULE:FREQ=DAILY;COUNT=5',
		])
		const first = parse(calendar(daily, ...filler), 'UTC')
		const last = parse(calendar(...filler, daily), 'UTC')
		const dailyDates = (r: typeof first) =>
			r.occurrences.filter((o) => o.key.startsWith('daily@x')).length
		expect(dailyDates(first)).toBe(5)
		expect(dailyDates(last)).toBe(5)
		expect(last.occurrences.map((o) => o.key)).toEqual(
			first.occurrences.map((o) => o.key),
		)
	})
})

describe('second review follow-ups', () => {
	it('a date-time UNTIL keeps an instance that falls on the next local date', () => {
		// 01:00 on 10 March in Kiritimati is 11:00 UTC on 9 March: before UNTIL.
		const { occurrences } = parse(
			calendar(
				event([
					'UID:kiri@x',
					'SUMMARY:Sunrise',
					'DTSTART;TZID=Pacific/Kiritimati:20260309T010000',
					'DTEND;TZID=Pacific/Kiritimati:20260309T020000',
					'RRULE:FREQ=DAILY;UNTIL=20260309T120000Z',
				]),
			),
		)
		expect(occurrences.map((o) => o.startLocal)).toEqual([
			'2026-03-09T01:00',
			'2026-03-10T01:00',
		])
	})

	it('an instance from before the window moved into it is still found', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:daily-move@x',
					'SUMMARY:Daily',
					'DTSTART;TZID=Europe/London:20260201T090000',
					'DTEND;TZID=Europe/London:20260201T100000',
					'RRULE:FREQ=DAILY',
				]),
				event([
					'UID:daily-move@x',
					'SUMMARY:Daily (moved)',
					'RECURRENCE-ID;TZID=Europe/London:20260220T090000',
					'DTSTART;TZID=Europe/London:20260310T150000',
					'DTEND;TZID=Europe/London:20260310T160000',
				]),
			),
		)
		expect(
			occurrences.find((o) => o.key === 'daily-move@x|2026-02-20'),
		).toMatchObject({ title: 'Daily (moved)', startLocal: '2026-03-10T15:00' })
	})

	it('refuses a component left open or closed outside an event', () => {
		const one = event(['UID:one@x', 'SUMMARY:One', 'DTSTART:20260312T170000Z'])
		const zone =
			'BEGIN:VTIMEZONE\r\nTZID:Europe/London\r\nBEGIN:STANDARD\r\nDTSTART:19701025T020000\r\nEND:STANDARD\r\nEND:VTIMEZONE'
		expect(parse(calendar(zone, one)).occurrences).toHaveLength(1)
		for (const broken of [
			calendar(one, 'BEGIN:VTIMEZONE'),
			calendar(one, 'END:VTIMEZONE'),
			calendar('BEGIN:VTIMEZONE\r\nEND:STANDARD', one),
		]) {
			expect(
				parseCalendar(broken, { defaultTimezone: 'UTC', now: NOW }),
			).toEqual({ ok: false, error: 'invalid_calendar' })
		}
	})

	it('cuts occurrences past the cap by instant, not by wall clock', () => {
		// 20:00 on 9 March in New York is 00:00 UTC on 10 March; 01:00 on
		// 10 March in Kiritimati is 11:00 UTC on 9 March, so it comes first.
		const evenings = Array.from({ length: ICAL_MAX_OCCURRENCES }, (_, i) =>
			event([
				`UID:ny${i}@x`,
				'SUMMARY:Evening',
				'DTSTART;TZID=America/New_York:20260309T200000',
			]),
		)
		const early = event([
			'UID:kiri-early@x',
			'SUMMARY:Early',
			'DTSTART;TZID=Pacific/Kiritimati:20260310T010000',
		])
		const result = parse(calendar(...evenings, early), 'UTC')
		expect(result.occurrences.map((o) => o.key)).toContain('kiri-early@x')
		expect(result.trimmedKeys).toHaveLength(1)
		expect(result.trimmedKeys[0]).toMatch(/^ny\d+@x$/)
	})

	it('breaks a tie between keys exactly, whatever the feed order', () => {
		const earlier = Array.from({ length: ICAL_MAX_OCCURRENCES - 1 }, (_, i) =>
			event([`UID:early${i}@x`, 'SUMMARY:Early', 'DTSTART:20260305T170000Z']),
		)
		// Two distinct ids that `localeCompare` calls equal.
		const a = event(['UID:é@x', 'SUMMARY:A', 'DTSTART:20260312T170000Z'])
		const b = event(['UID:é@x', 'SUMMARY:B', 'DTSTART:20260312T170000Z'])
		const ab = parse(calendar(...earlier, a, b), 'UTC')
		const ba = parse(calendar(...earlier, b, a), 'UTC')
		expect(ab.occurrences.map((o) => o.key)).toEqual(
			ba.occurrences.map((o) => o.key),
		)
	})

	it('an RDATE at the same instant as a rule date is one occurrence under the rule key', () => {
		const { occurrences } = parse(
			calendar(
				event([
					'UID:utc-weekly@x',
					'SUMMARY:Weekly',
					'DTSTART:20260303T180000Z',
					'RRULE:FREQ=WEEKLY;COUNT=3',
					'RDATE:20260310T180000Z',
				]),
			),
			'America/New_York',
		)
		expect(occurrences.map((o) => [o.key, o.startLocal])).toEqual([
			['utc-weekly@x|2026-03-03', '2026-03-03T13:00'],
			['utc-weekly@x|2026-03-10', '2026-03-10T14:00'],
			['utc-weekly@x|2026-03-17', '2026-03-17T14:00'],
		])
	})
})
