/**
 * Reads an iCalendar feed (a Google Calendar's public or secret address) into
 * event occurrences for the website's events. Pure and read-only: it
 * parses text and never fetches or writes anything.
 *
 * - Every text field is untrusted. It is cut to a length, stripped of control
 *   characters and kept as PLAIN TEXT: markup in a title or description stays
 *   inert text and is never interpreted or rendered as HTML.
 * - Recurring events are expanded for a window (the next 90 days) on the
 *   calendar's own wall clock with `@repo/common/zoned-time`, so a weekly 20:00 event
 *   stays at 20:00 across a daylight-saving change.
 * - A cancelled event (`STATUS:CANCELLED`), a cancelled instance (`EXDATE`) and
 *   a moved instance (`RECURRENCE-ID`) are applied; a cancelled one is simply
 *   not in the result, so it disappears from the site at the next update.
 * - Limits keep a hostile or huge feed cheap: size, number of events, length
 *   of every field and a cap on occurrences.
 */
import {
	addDays,
	dayOfWeek,
	formatDate,
	isValidTimeZone,
	localParts,
	parseDate,
	parseLocalTimestamp,
} from '@repo/common/zoned-time'

export const ICAL_MAX_BYTES = 2 * 1024 * 1024
export const ICAL_MAX_EVENTS = 2000
export const ICAL_MAX_OCCURRENCES = 200
export const ICAL_WINDOW_DAYS = 90
export const TITLE_MAX = 200
export const DESCRIPTION_MAX = 2000
export const LOCATION_MAX = 300
const MAX_EVENT_MINUTES = 24 * 60
/** Safety cap on how many rule steps one event may walk. */
const MAX_RULE_STEPS = 4000

export type CalendarOccurrence = {
	/** The calendar's own id for this occurrence: `UID` plus the instance. */
	key: string
	title: string
	description: string
	location: string
	/** Wall clock in `timezone`: `YYYY-MM-DDTHH:mm`. */
	startLocal: string
	endLocal: string
	timezone: string
}

export type ParsedCalendar = {
	ok: true
	name: string | null
	timezone: string | null
	occurrences: CalendarOccurrence[]
	/** Events in the feed that could not be read (bad dates, unsupported rules). */
	skipped: number
	/**
	 * Keys of occurrences that were read but cut by the occurrence cap. They are
	 * still in the calendar, so the sync must not treat them as removed.
	 */
	trimmedKeys: string[]
	/**
	 * True when a limit stopped the expansion early: what is missing from the
	 * result may still be in the calendar, so the sync deletes nothing.
	 */
	partial: boolean
}

export type ParseError = {
	ok: false
	error: 'invalid_calendar' | 'too_large' | 'too_many_events'
}

type Property = { name: string; params: Map<string, string>; value: string }

/** Unfold continuation lines and split into properties. */
function readProperties(text: string): Property[] {
	const lines: string[] = []
	for (const raw of text.replace(/\r\n?/gu, '\n').split('\n')) {
		if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length) {
			lines[lines.length - 1] += raw.slice(1)
		} else {
			lines.push(raw)
		}
	}
	const out: Property[] = []
	for (const line of lines) {
		if (!line) continue
		const colon = findValueColon(line)
		if (colon < 1) continue
		const [name, ...rawParams] = line.slice(0, colon).split(';')
		const params = new Map<string, string>()
		for (const param of rawParams) {
			const eq = param.indexOf('=')
			if (eq > 0) {
				params.set(
					param.slice(0, eq).toUpperCase(),
					param.slice(eq + 1).replace(/^"|"$/gu, ''),
				)
			}
		}
		out.push({
			name: name!.toUpperCase(),
			params,
			value: line.slice(colon + 1),
		})
	}
	return out
}

/** The colon that ends the name and parameters (not one inside quotes). */
function findValueColon(line: string) {
	let quoted = false
	for (let i = 0; i < line.length; i++) {
		const char = line[i]
		if (char === '"') quoted = !quoted
		else if (char === ':' && !quoted) return i
	}
	return -1
}

/** Plain text: iCalendar escapes undone, controls and bidi tricks removed, cut to a length. */
export function plainText(value: string, max: number): string {
	return (
		value
			.replace(/\\n/giu, '\n')
			.replace(/\\([,;\\])/gu, '$1')
			// Control characters (but not a line break) and invisible direction
			// overrides, which can disguise text.
			// eslint-disable-next-line no-control-regex
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/gu, '')
			.replace(/[ \t]+/gu, ' ')
			.replace(/\n{3,}/gu, '\n\n')
			.trim()
			.slice(0, max)
	)
}

/** A title or place is one line: a line break in it would break a file or a list. */
function singleLine(value: string) {
	return value.replace(/\s*\n\s*/gu, ' ').trim()
}

type When =
	| { kind: 'date'; date: string }
	| { kind: 'local'; local: string; timezone: string | null }
	| { kind: 'utc'; ms: number }

/** DTSTART, DTEND, EXDATE, RECURRENCE-ID values. */
function readWhen(property: Property): When | null {
	const value = property.value.trim()
	if (property.params.get('VALUE') === 'DATE' || /^\d{8}$/u.test(value)) {
		const match = /^(\d{4})(\d{2})(\d{2})/u.exec(value)
		if (!match) return null
		const date = `${match[1]}-${match[2]}-${match[3]}`
		return validDate(date) ? { kind: 'date', date } : null
	}
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/u.exec(
		value,
	)
	if (!match) return null
	const date = `${match[1]}-${match[2]}-${match[3]}`
	if (!validDate(date)) return null
	const hour = Number(match[4])
	const minute = Number(match[5])
	if (hour > 23 || minute > 59) return null
	const local = `${date}T${match[4]}:${match[5]}`
	if (match[7]) {
		try {
			return { kind: 'utc', ms: parseLocalTimestamp(local, 'UTC') }
		} catch {
			return null
		}
	}
	const tzid = property.params.get('TZID')
	return {
		kind: 'local',
		local,
		timezone: tzid && isValidTimeZone(tzid) ? tzid : null,
	}
}

function validDate(date: string) {
	const { year, month, day } = parseDate(date)
	const d = new Date(Date.UTC(year, month - 1, day))
	return (
		year >= 1970 &&
		year <= 2100 &&
		d.getUTCMonth() === month - 1 &&
		d.getUTCDate() === day
	)
}

type Wall = { date: string; time: string; timezone: string }

/** A moment on the wall clock of `zone` (UTC moments are converted). */
function toWall(when: When, fallbackZone: string): Wall | null {
	if (when.kind === 'date') {
		return { date: when.date, time: '00:00', timezone: fallbackZone }
	}
	if (when.kind === 'utc') {
		const p = localParts(when.ms, fallbackZone)
		return {
			date: formatDate(p.year, p.month, p.day),
			time: `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`,
			timezone: fallbackZone,
		}
	}
	return {
		date: when.local.slice(0, 10),
		time: when.local.slice(11, 16),
		timezone: when.timezone ?? fallbackZone,
	}
}

function wallMinutes(
	a: { date: string; time: string },
	b: { date: string; time: string },
) {
	return (
		(Date.parse(`${b.date}T${b.time}:00Z`) -
			Date.parse(`${a.date}T${a.time}:00Z`)) /
		60_000
	)
}

type Rule = {
	freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
	interval: number
	count: number | null
	until: string | null
	/** `UNTIL` as a date-time: the last instant an instance may start. */
	untilWhen: When | null
	byDay: Array<{ ordinal: number | null; day: number }>
	byMonthDay: number[]
	byMonth: number[]
}

const DAY_CODES: Record<string, number> = {
	SU: 0,
	MO: 1,
	TU: 2,
	WE: 3,
	TH: 4,
	FR: 5,
	SA: 6,
}

function readRule(value: string): Rule | null {
	const parts = new Map<string, string>()
	for (const part of value.split(';')) {
		const eq = part.indexOf('=')
		if (eq > 0) parts.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1))
	}
	const freq = parts.get('FREQ')
	if (
		freq !== 'DAILY' &&
		freq !== 'WEEKLY' &&
		freq !== 'MONTHLY' &&
		freq !== 'YEARLY'
	) {
		return null
	}
	const interval = Math.max(
		1,
		Math.min(52, Number(parts.get('INTERVAL') ?? 1) || 1),
	)
	const countRaw = parts.get('COUNT')
	const count = countRaw
		? Math.max(1, Math.min(1000, Number(countRaw) || 1))
		: null
	let until: string | null = null
	let untilWhen: When | null = null
	const untilRaw = parts.get('UNTIL')
	if (untilRaw) {
		const m = /^(\d{4})(\d{2})(\d{2})/u.exec(untilRaw)
		if (m) until = `${m[1]}-${m[2]}-${m[3]}`
		// A date-time UNTIL bounds by the instant too (inclusive), not only the
		// date: `UNTIL=...T120000Z` leaves out that day's 18:00 instance.
		if (/T\d{4}/u.test(untilRaw)) {
			untilWhen = readWhen({
				name: 'UNTIL',
				params: new Map(),
				value: untilRaw,
			})
		}
	}
	const byDay: Rule['byDay'] = []
	for (const token of (parts.get('BYDAY') ?? '').split(',')) {
		const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/u.exec(
			token.trim().toUpperCase(),
		)
		if (m)
			byDay.push({
				ordinal: m[1] ? Number(m[1]) : null,
				day: DAY_CODES[m[2]!]!,
			})
	}
	const numbers = (key: string, min: number, max: number) =>
		(parts.get(key) ?? '')
			.split(',')
			.map(Number)
			.filter((n) => Number.isInteger(n) && n >= min && n <= max && n !== 0)
	return {
		freq,
		interval,
		count,
		until,
		untilWhen,
		byDay,
		byMonthDay: numbers('BYMONTHDAY', -31, 31),
		byMonth: numbers('BYMONTH', 1, 12),
	}
}

function daysInMonth(year: number, month: number) {
	return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** The nth weekday of a month (`ordinal` 1..5, or -1 for the last). */
function nthWeekday(year: number, month: number, day: number, ordinal: number) {
	const total = daysInMonth(year, month)
	if (ordinal > 0) {
		const first = dayOfWeek(formatDate(year, month, 1))
		const date = 1 + ((day - first + 7) % 7) + (ordinal - 1) * 7
		return date <= total ? date : null
	}
	const last = dayOfWeek(formatDate(year, month, total))
	const date = total - ((last - day + 7) % 7) + (ordinal + 1) * 7
	return date >= 1 ? date : null
}

function daysBetween(from: string, to: string) {
	return Math.round(
		(Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
			86_400_000,
	)
}

/**
 * Local dates of a rule from its first date, in order. Walks calendar dates,
 * never adds 24 hours, and stops at the end of the window or a safety cap.
 * A rule without COUNT starts walking just before `fromDate` (nothing before
 * the window depends on earlier dates), so an old endless series still reaches
 * the window. When the safety cap stops a walk early, `walk.exhausted` is set:
 * the dates after it are unknown, not absent.
 */
function* ruleDates(
	first: string,
	rule: Rule,
	lastDate: string,
	fromDate: string,
	walk: { exhausted: boolean },
): Generator<string> {
	let produced = 0
	let steps = 0
	// Whole intervals to skip before the window (0 for a counted rule).
	const seekFrom = addDays(fromDate, -2)
	const canSeek = rule.count === null && seekFrom > first
	// A date-time UNTIL is an instant: in a zone ahead of it the last instance
	// can fall on the next local date, so the walk goes a day further and the
	// exact instant check of the caller decides.
	const untilDate =
		rule.until && rule.untilWhen ? addDays(rule.until, 1) : rule.until
	const emit = (date: string) => {
		if (date < first) return false
		if (untilDate && date > untilDate) return null
		if (date > lastDate) return null
		produced++
		return rule.count !== null && produced > rule.count ? null : true
	}
	const start = parseDate(first)
	const exhausted = () => {
		walk.exhausted = true
	}
	if (rule.freq === 'DAILY') {
		const skip = canSeek
			? Math.floor(daysBetween(first, seekFrom) / rule.interval) * rule.interval
			: 0
		for (
			let d = addDays(first, skip);
			steps < MAX_RULE_STEPS;
			d = addDays(d, rule.interval), steps++
		) {
			const verdict = emit(d)
			if (verdict === null) return
			if (verdict) yield d
		}
		return exhausted()
	}
	if (rule.freq === 'WEEKLY') {
		const days = rule.byDay.length
			? rule.byDay.map((d) => d.day)
			: [dayOfWeek(first)]
		// Week starts on Monday: step whole weeks from the week of `first`.
		const firstWeek = addDays(first, -((dayOfWeek(first) + 6) % 7))
		const skipWeeks = canSeek
			? Math.floor(daysBetween(firstWeek, seekFrom) / 7 / rule.interval) *
				rule.interval
			: 0
		const weekStart = addDays(firstWeek, skipWeeks * 7)
		for (
			let week = weekStart;
			steps < MAX_RULE_STEPS;
			week = addDays(week, 7 * rule.interval), steps++
		) {
			if (week > lastDate) return
			const dates = days.map((day) => addDays(week, (day + 6) % 7)).sort()
			for (const date of dates) {
				const verdict = emit(date)
				if (verdict === null) return
				if (verdict) yield date
			}
		}
		return exhausted()
	}
	if (rule.freq === 'MONTHLY') {
		let year = start.year
		let month = start.month
		if (canSeek) {
			const seek = parseDate(seekFrom)
			const months =
				(seek.year - start.year) * 12 + (seek.month - start.month) - 1
			const skip =
				Math.max(0, Math.floor(months / rule.interval)) * rule.interval
			month += skip
			year += Math.floor((month - 1) / 12)
			month = ((month - 1) % 12) + 1
		}
		for (; steps < MAX_RULE_STEPS; steps++) {
			if (formatDate(year, month, 1) > lastDate) return
			const dates: string[] = []
			if (rule.byDay.length) {
				for (const entry of rule.byDay) {
					if (entry.ordinal === null) {
						for (let day = 1; day <= daysInMonth(year, month); day++) {
							if (dayOfWeek(formatDate(year, month, day)) === entry.day) {
								dates.push(formatDate(year, month, day))
							}
						}
					} else {
						const day = nthWeekday(year, month, entry.day, entry.ordinal)
						if (day) dates.push(formatDate(year, month, day))
					}
				}
			} else if (rule.byMonthDay.length) {
				for (const n of rule.byMonthDay) {
					const day = n > 0 ? n : daysInMonth(year, month) + n + 1
					if (day >= 1 && day <= daysInMonth(year, month)) {
						dates.push(formatDate(year, month, day))
					}
				}
			} else if (start.day <= daysInMonth(year, month)) {
				dates.push(formatDate(year, month, start.day))
			}
			for (const date of dates.sort()) {
				const verdict = emit(date)
				if (verdict === null) return
				if (verdict) yield date
			}
			month += rule.interval
			while (month > 12) {
				month -= 12
				year++
			}
		}
		return exhausted()
	}
	// YEARLY
	const skipYears = canSeek
		? Math.max(
				0,
				Math.floor((parseDate(seekFrom).year - start.year - 1) / rule.interval),
			) * rule.interval
		: 0
	for (
		let year = start.year + skipYears;
		steps < MAX_RULE_STEPS;
		year += rule.interval, steps++
	) {
		if (formatDate(year, 1, 1) > lastDate) return
		const months = rule.byMonth.length ? rule.byMonth : [start.month]
		const dates: string[] = []
		for (const month of months) {
			if (rule.byDay.length) {
				for (const entry of rule.byDay) {
					const day = nthWeekday(year, month, entry.day, entry.ordinal ?? 1)
					if (day) dates.push(formatDate(year, month, day))
				}
			} else if (start.day <= daysInMonth(year, month)) {
				dates.push(formatDate(year, month, start.day))
			}
		}
		for (const date of dates.sort()) {
			const verdict = emit(date)
			if (verdict === null) return
			if (verdict) yield date
		}
	}
	exhausted()
}

type RawEvent = {
	uid: string
	title: string
	description: string
	location: string
	status: string
	start: When | null
	end: When | null
	durationMinutes: number | null
	rule: Rule | null
	exdates: When[]
	rdates: When[]
	recurrenceId: When | null
}

function readDuration(value: string): number | null {
	// RFC 5545 dur-value, seconds included (Outlook writes `PT1H0M0S`).
	const m =
		/^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/u.exec(
			value.trim(),
		)
	if (!m) return null
	return (
		Number(m[1] ?? 0) * 7 * 1440 +
		Number(m[2] ?? 0) * 1440 +
		Number(m[3] ?? 0) * 60 +
		Number(m[4] ?? 0) +
		Math.round(Number(m[5] ?? 0) / 60)
	)
}

/** A one-off event that ended days ago can never reach the window. */
function isLongOver(event: RawEvent, now: number) {
	if (event.rule || event.rdates.length > 0 || event.recurrenceId) return false
	const ref = event.end ?? event.start
	if (!ref) return false
	const cutoffMs = now - 2 * 86_400_000
	if (ref.kind === 'utc') return ref.ms < cutoffMs
	const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10)
	const date = ref.kind === 'date' ? ref.date : ref.local.slice(0, 10)
	return date < cutoffDate
}

function readEvents(
	properties: Property[],
	now: number,
): {
	events: RawEvent[]
	name: string | null
	timezone: string | null
	tooMany: boolean
	/**
	 * A component (an event, a time zone, the calendar) that never closed, or
	 * components that close out of order: the file was cut off or is malformed.
	 */
	incomplete: boolean
} {
	const events: RawEvent[] = []
	let current: RawEvent | null = null
	/** Components open inside the current VEVENT (a VALARM, say), innermost last. */
	const nested: string[] = []
	/**
	 * Components open outside any VEVENT being read (the calendar, a VTIMEZONE,
	 * an event left out past the cap), innermost last.
	 */
	const outer: string[] = []
	/** An END that does not match the component it would close. */
	let mismatched = false
	let name: string | null = null
	let timezone: string | null = null
	let tooMany = false
	for (const property of properties) {
		if (property.name === 'BEGIN') {
			const kind = property.value.trim().toUpperCase()
			if (kind === 'VEVENT' && !current) {
				if (events.length >= ICAL_MAX_EVENTS) {
					tooMany = true
					outer.push(kind)
					continue
				}
				current = {
					uid: '',
					title: '',
					description: '',
					location: '',
					status: '',
					start: null,
					end: null,
					durationMinutes: null,
					rule: null,
					exdates: [],
					rdates: [],
					recurrenceId: null,
				}
				nested.length = 0
			} else if (current) {
				nested.push(kind) // a nested VALARM
			} else {
				outer.push(kind)
			}
			continue
		}
		if (property.name === 'END') {
			const kind = property.value.trim().toUpperCase()
			if (current && nested.length > 0) {
				// Each END must close the component its BEGIN opened, so `END:VTODO`
				// cannot close a VALARM and leave the event looking complete.
				if (nested.pop() !== kind) mismatched = true
			} else if (current && kind !== 'VEVENT') {
				mismatched = true
			} else if (current && kind === 'VEVENT') {
				// A finished one-off is history: it never counts toward the cap, so a
				// calendar with years of past events still reads its upcoming ones.
				if (!isLongOver(current, now)) events.push(current)
				current = null
			} else if (!current && outer.pop() !== kind) {
				mismatched = true
			}
			continue
		}
		if (!current) {
			if (property.name === 'X-WR-CALNAME')
				name = plainText(property.value, 120) || null
			if (
				property.name === 'X-WR-TIMEZONE' &&
				isValidTimeZone(property.value.trim())
			) {
				timezone = property.value.trim()
			}
			continue
		}
		if (nested.length > 0) continue
		switch (property.name) {
			case 'UID':
				current.uid = property.value.trim().slice(0, 300)
				break
			case 'SUMMARY':
				current.title = singleLine(plainText(property.value, TITLE_MAX))
				break
			case 'DESCRIPTION':
				current.description = plainText(property.value, DESCRIPTION_MAX)
				break
			case 'LOCATION':
				current.location = singleLine(plainText(property.value, LOCATION_MAX))
				break
			case 'STATUS':
				current.status = property.value.trim().toUpperCase()
				break
			case 'DTSTART':
				current.start = readWhen(property)
				break
			case 'DTEND':
				current.end = readWhen(property)
				break
			case 'DURATION':
				current.durationMinutes = readDuration(property.value)
				break
			case 'RRULE':
				current.rule = readRule(property.value)
				break
			case 'EXDATE':
				for (const part of property.value.split(',')) {
					const when = readWhen({ ...property, value: part })
					if (when) current.exdates.push(when)
				}
				break
			case 'RDATE':
				for (const part of property.value.split(',')) {
					const when = readWhen({ ...property, value: part })
					if (when) current.rdates.push(when)
				}
				break
			case 'RECURRENCE-ID':
				current.recurrenceId = readWhen(property)
				break
		}
	}
	return {
		events,
		name,
		timezone,
		tooMany,
		incomplete: current !== null || mismatched || outer.length > 0,
	}
}

type Window = { fromMs: number; untilMs: number }

function occurrenceFor(
	wall: Wall,
	minutes: number,
	allDay: boolean,
): { startLocal: string; endLocal: string; timezone: string } | null {
	const startLocal = `${wall.date}T${wall.time}`
	let length = minutes
	let end: string
	if (allDay) {
		// A whole day (or several, cut to one) runs 00:00 to 23:59.
		end = `${wall.date}T23:59`
		length = Math.min(length, MAX_EVENT_MINUTES - 1)
		if (length <= 0) length = MAX_EVENT_MINUTES - 1
		return { startLocal, endLocal: end, timezone: wall.timezone }
	}
	if (!(length > 0)) length = 60
	length = Math.min(length, MAX_EVENT_MINUTES)
	const startMs = Date.parse(`${startLocal}:00Z`)
	end = new Date(startMs + length * 60_000).toISOString().slice(0, 16)
	return { startLocal, endLocal: end, timezone: wall.timezone }
}

/**
 * Reads a feed. `defaultTimezone` is the calendar's zone (the website's):
 * it places floating and UTC times and all-day events.
 */
export function parseCalendar(
	text: string,
	options: {
		defaultTimezone: string
		now?: number
		windowDays?: number
	},
): ParsedCalendar | ParseError {
	if (typeof text !== 'string') return { ok: false, error: 'invalid_calendar' }
	if (text.length > ICAL_MAX_BYTES) return { ok: false, error: 'too_large' }
	const trimmed = text.replace(/^﻿/u, '').trimStart()
	// A feed cut off before its end is refused: it must never look like a calendar
	// with fewer events. The first and the last line are the calendar's own
	// boundaries, exactly, and every event in between is closed.
	if (
		!/^BEGIN:VCALENDAR[ \t]*\r?\n/iu.test(trimmed) ||
		!/(?:^|\n)END:VCALENDAR\s*$/iu.test(trimmed)
	) {
		return { ok: false, error: 'invalid_calendar' }
	}
	const now = options.now ?? Date.now()
	const { events, name, timezone, tooMany, incomplete } = readEvents(
		readProperties(trimmed),
		now,
	)
	if (incomplete) return { ok: false, error: 'invalid_calendar' }
	// Past the limit even after leaving out finished events: what was read is
	// only part of the calendar, and a part must never stand for the whole.
	if (tooMany) return { ok: false, error: 'too_many_events' }
	const defaultZone = isValidTimeZone(options.defaultTimezone)
		? options.defaultTimezone
		: (timezone ?? 'UTC')
	const window: Window = {
		fromMs: now,
		untilMs: now + (options.windowDays ?? ICAL_WINDOW_DAYS) * 86_400_000,
	}
	const lastDate = new Date(window.untilMs).toISOString().slice(0, 10)

	// Moved instances replace the one they point at; cancelled ones are dropped.
	const overrides = new Map<string, RawEvent>()
	const movesOf = new Map<string, RawEvent[]>()
	const masters: RawEvent[] = []
	for (const event of events) {
		if (event.recurrenceId && event.uid) {
			// By instant, not by wall clock: the id may name the instance in UTC or
			// another zone than the master's.
			const at = whenKey(event.recurrenceId, defaultZone)
			if (at) {
				overrides.set(`${event.uid}|${at}`, event)
				const list = movesOf.get(event.uid) ?? []
				list.push(event)
				movesOf.set(event.uid, list)
			}
		} else {
			masters.push(event)
		}
	}

	const out: CalendarOccurrence[] = []
	const seen = new Set<string>()
	let skipped = 0
	let partial = false
	// By instant, across zones (01:00 in Kiritimati is before 20:00 the evening
	// before in New York), then by key compared exactly: `localeCompare` calls
	// some distinct strings equal, and feed order must never decide.
	const startOf = new Map<string, number>()
	const byStart = (a: CalendarOccurrence, b: CalendarOccurrence) =>
		startOf.get(a.key)! - startOf.get(b.key)! ||
		(a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
	// Only the earliest occurrences are kept, whatever order the feed lists its
	// events in: when the list grows past a few times the cap it is cut back to
	// the earliest. What is cut is still in the calendar (`trimmedKeys`).
	const compact = () => {
		if (out.length < ICAL_MAX_OCCURRENCES * 4) return
		out.sort(byStart)
		out.length = ICAL_MAX_OCCURRENCES
	}
	const push = (
		raw: RawEvent,
		uid: string,
		instance: string,
		wall: Wall,
		minutes: number,
		allDay: boolean,
	) => {
		if (raw.status === 'CANCELLED') return
		const times = occurrenceFor(wall, minutes, allDay)
		if (!times) return
		let endMs: number
		let startMs: number
		try {
			startMs = parseLocalTimestamp(times.startLocal, times.timezone)
			endMs = parseLocalTimestamp(times.endLocal, times.timezone)
		} catch {
			skipped++
			return
		}
		// Past the window, or already over.
		if (endMs <= window.fromMs || startMs > window.untilMs) return
		const title = raw.title || 'Untitled event'
		// A one-off event keeps its id when the calendar moves or renames it, and
		// a repeating one is told apart by the date of each instance, never by its
		// time: what the operator added (hidden, photo, link) stays with it.
		const key = instance ? `${uid}|${instance}` : uid
		if (seen.has(key)) return
		seen.add(key)
		startOf.set(key, startMs)
		out.push({
			key,
			title,
			description: raw.description,
			location: raw.location,
			...times,
		})
		compact()
	}
	const fromDate = new Date(window.fromMs).toISOString().slice(0, 10)
	// The walk of an endless rule starts just before the window. An instance
	// from before it that was moved into the window is added by its original
	// date and time (its RECURRENCE-ID), where its replacement is found, so the
	// walk never goes back for it: a long series cannot hit the step cap that
	// way and lose its upcoming dates.
	const movedIntoWindow = (uid: string, zone: string) => {
		const out: Array<{ date: string; time: string }> = []
		for (const move of movesOf.get(uid) ?? []) {
			const movedTo = move.start ? toWallIn(move.start, zone) : null
			if (!movedTo) continue
			// A zone ahead of UTC is already on the next date at the window's
			// end (as for the walk); the exact instant check in `push` decides.
			if (
				movedTo.date < addDays(fromDate, -2) ||
				movedTo.date > addDays(lastDate, 1)
			) {
				continue
			}
			const original = move.recurrenceId
				? toWallIn(move.recurrenceId, zone)
				: null
			if (original && original.date < fromDate) {
				out.push({ date: original.date, time: original.time })
			}
		}
		return out
	}

	for (const raw of masters) {
		if (!raw.uid || !raw.start) {
			skipped++
			continue
		}
		const wall = toWall(raw.start, defaultZone)
		if (!wall) {
			skipped++
			continue
		}
		const allDay = raw.start.kind === 'date'
		let minutes: number
		if (raw.end) {
			// On the start's clock: an end given in another zone is the same
			// instant read there (09:00 New York to 17:00 London is four hours).
			const endWall = toWallIn(raw.end, wall.timezone)
			if (!endWall) {
				skipped++
				continue
			}
			minutes = allDay
				? wallMinutes(wall, endWall)
				: wallMinutes(wall, {
						date: endWall.date,
						time: endWall.time,
					})
		} else if (raw.durationMinutes !== null) {
			minutes = raw.durationMinutes
		} else {
			minutes = allDay ? MAX_EVENT_MINUTES - 1 : 60
		}
		const excluded = new Set(
			raw.exdates.flatMap((when) => {
				const key = whenKey(when, wall.timezone)
				return key ? [key] : []
			}),
		)
		const repeating = Boolean(raw.rule) || raw.rdates.length > 0
		// `extra`: an RDATE. UNTIL bounds only the rule's dates, and an extra date
		// at another time than the rule's is told apart by its time.
		const instances: Array<{ date: string; time: string; extra?: boolean }> = []
		const walk = { exhausted: false }
		// Walk a day past the window's UTC end: a zone ahead of UTC is already on
		// the next date. The exact instant check in `push` decides the edge.
		const walkTo = addDays(lastDate, 1)
		if (raw.rule && raw.start.kind === 'utc') {
			// A UTC start repeats at the same UTC time: each instance is placed on
			// the calendar's wall clock on its own, so after a daylight-saving
			// change it moves with the clock instead of keeping the first wall time.
			const startIso = new Date(raw.start.ms).toISOString()
			const utcDate = startIso.slice(0, 10)
			const utcTime = startIso.slice(11, 16)
			for (const date of ruleDates(utcDate, raw.rule, walkTo, fromDate, walk)) {
				const ms = Date.parse(`${date}T${utcTime}:00Z`)
				const at = toWall({ kind: 'utc', ms }, defaultZone)
				if (at) instances.push({ date: at.date, time: at.time })
			}
			instances.push(...movedIntoWindow(raw.uid, defaultZone))
		} else if (raw.rule) {
			for (const date of ruleDates(
				wall.date,
				raw.rule,
				walkTo,
				fromDate,
				walk,
			)) {
				instances.push({ date, time: wall.time })
			}
			instances.push(...movedIntoWindow(raw.uid, wall.timezone))
		} else {
			instances.push({ date: wall.date, time: wall.time })
		}
		// The safety cap stopped this series before the window's end: what it did
		// not reach may still be in the calendar, so nothing is removed.
		if (walk.exhausted) partial = true
		const untilMs = raw.rule?.untilWhen
			? instantOf(raw.rule.untilWhen, wall.timezone)
			: null
		for (const when of raw.rdates) {
			const w = toWallIn(when, wall.timezone)
			if (w) {
				instances.push({
					date: w.date,
					time: allDay ? '00:00' : w.time,
					extra: true,
				})
			}
		}
		const usedDates = new Set<string>()
		const usedIds = new Set<string>()
		for (const instance of instances) {
			const id = instanceKey(
				instance.date,
				instance.time,
				wall.timezone,
				allDay,
			)
			if (excluded.has(id)) continue
			if (
				untilMs !== null &&
				!instance.extra &&
				!allDay &&
				id.startsWith('t:') &&
				Number(id.slice(2)) > untilMs
			) {
				continue
			}
			// An all-day rule with a date-time UNTIL ends on that date.
			if (
				allDay &&
				!instance.extra &&
				raw.rule?.untilWhen &&
				raw.rule.until &&
				instance.date > raw.rule.until
			) {
				continue
			}
			// Instances are told apart by their date. An extra date at another time
			// than the rule's also carries its time. The key depends only on the
			// instance itself, so removing another one never renames it.
			const instanceId = !repeating
				? ''
				: instance.extra && instance.time !== wall.time
					? `${instance.date}T${instance.time}`
					: instance.date
			// The same instance twice (an RDATE repeating a rule date or instant)
			// is one, and keeps the rule's key: rule dates come first.
			if (repeating) {
				if (usedDates.has(instanceId) || usedIds.has(id)) continue
				usedDates.add(instanceId)
				usedIds.add(id)
			}
			const override = overrides.get(`${raw.uid}|${id}`)
			if (override?.start) {
				const moved = toWall(override.start, wall.timezone)
				if (!moved) continue
				const endWall = override.end
					? toWallIn(override.end, moved.timezone)
					: null
				const movedMinutes = endWall
					? wallMinutes(moved, endWall)
					: (override.durationMinutes ?? minutes)
				push(
					{
						...override,
						title: override.title || raw.title,
						description: override.description || raw.description,
						location: override.location || raw.location,
					},
					raw.uid,
					instanceId,
					moved,
					movedMinutes,
					override.start.kind === 'date',
				)
				continue
			}
			push(
				raw,
				raw.uid,
				instanceId,
				{ date: instance.date, time: instance.time, timezone: wall.timezone },
				minutes,
				allDay,
			)
		}
	}

	out.sort(byStart)
	if (out.length > ICAL_MAX_OCCURRENCES) out.length = ICAL_MAX_OCCURRENCES
	const kept = new Set(out.map((o) => o.key))
	const trimmedKeys = [...seen].filter((key) => !kept.has(key))
	return {
		ok: true,
		name,
		timezone,
		occurrences: out,
		skipped,
		trimmedKeys,
		partial,
	}
}

/** An instant for a moment; a floating one is read in `fallbackZone`. */
function instantOf(when: When, fallbackZone: string): number | null {
	if (when.kind === 'utc') return when.ms
	if (when.kind === 'date') return null
	try {
		return parseLocalTimestamp(when.local, when.timezone ?? fallbackZone)
	} catch {
		return null
	}
}

/**
 * A moment on the wall clock of `zone`: a time given in another zone is
 * converted through its instant (a floating one stays as written).
 */
function toWallIn(when: When, zone: string): Wall | null {
	if (when.kind === 'local' && when.timezone && when.timezone !== zone) {
		const ms = instantOf(when, zone)
		return ms === null ? null : toWall({ kind: 'utc', ms }, zone)
	}
	return toWall(when, zone)
}

/** One moment, comparable across zones: a date for all-day, else the instant. */
function whenKey(when: When, fallbackZone: string): string | null {
	if (when.kind === 'date') return `d:${when.date}`
	if (when.kind === 'utc') return `t:${when.ms}`
	try {
		return `t:${parseLocalTimestamp(when.local, when.timezone ?? fallbackZone)}`
	} catch {
		return null
	}
}

function instanceKey(
	date: string,
	time: string,
	zone: string,
	allDay: boolean,
): string {
	if (allDay) return `d:${date}`
	try {
		return `t:${parseLocalTimestamp(`${date}T${time}`, zone)}`
	} catch {
		return `x:${date}T${time}`
	}
}
