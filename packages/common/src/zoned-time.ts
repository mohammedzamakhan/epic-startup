/**
 * Small, dependency-free time zone helpers built on Intl, for website events
 * and calendar import. Instants are epoch milliseconds (UTC); "local" values
 * are wall-clock values in an IANA zone; dates are `YYYY-MM-DD` strings.
 *
 * The math matches `@repo/staffing`'s `tz.ts` (kept separate so `@repo/common`
 * does not depend on a domain package):
 *  - A wall-clock time that does not exist (spring-forward gap) resolves to the
 *    instant after the gap, using the offset in force before the change.
 *  - A wall-clock time that happens twice (fall-back) resolves to the first
 *    (earlier) instant.
 */
const MS_PER_DAY = 86_400_000

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
	let formatter = formatters.get(timeZone)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: 'numeric',
			day: 'numeric',
			hour: 'numeric',
			minute: 'numeric',
			second: 'numeric',
		})
		formatters.set(timeZone, formatter)
	}
	return formatter
}

export function isValidTimeZone(value: string): boolean {
	if (!value) return false
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: value })
		return true
	} catch {
		return false
	}
}

export type LocalParts = {
	year: number
	month: number
	day: number
	hour: number
	minute: number
	second: number
}

export function localParts(ms: number, timeZone: string): LocalParts {
	const out: Record<string, number> = {}
	for (const part of formatterFor(timeZone).formatToParts(new Date(ms))) {
		if (part.type !== 'literal') out[part.type] = Number(part.value)
	}
	return {
		year: out.year!,
		month: out.month!,
		day: out.day!,
		hour: out.hour! === 24 ? 0 : out.hour!,
		minute: out.minute!,
		second: out.second!,
	}
}

/** Offset of the zone from UTC at an instant, in milliseconds (local minus UTC). */
export function tzOffsetMs(ms: number, timeZone: string): number {
	const p = localParts(ms, timeZone)
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
	return asUtc - Math.floor(ms / 1000) * 1000
}

/** Convert a wall-clock time in `timeZone` to an instant. `month` is 1-12. */
export function zonedLocalToUtc(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): number {
	const naive = Date.UTC(year, month - 1, day, hour, minute, 0)
	const before = tzOffsetMs(naive - MS_PER_DAY, timeZone)
	const after = tzOffsetMs(naive + MS_PER_DAY, timeZone)
	const candidates = [...new Set([before, after])]
		.map((offset) => naive - offset)
		.sort((a, b) => a - b)
	for (const candidate of candidates) {
		if (tzOffsetMs(candidate, timeZone) + candidate === naive) return candidate
	}
	// In a spring-forward gap: the earlier offset lands just after the gap.
	return naive - before
}

/** Years the calendar helpers accept. */
export const MIN_YEAR = 1000
export const MAX_YEAR = 9999

/** A real `YYYY-MM-DD` calendar date (no Feb 31) within the supported years. */
export function isValidLocalDate(date: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false
	const { year, month, day } = parseDate(date)
	if (year < MIN_YEAR || year > MAX_YEAR) return false
	const d = new Date(Date.UTC(year, month - 1, day))
	return d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

export function formatDate(year: number, month: number, day: number): string {
	return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function parseDate(date: string): {
	year: number
	month: number
	day: number
} {
	const [year, month, day] = date.split('-').map(Number) as [
		number,
		number,
		number,
	]
	return { year, month, day }
}

/** Add whole calendar days to a `YYYY-MM-DD` date (pure calendar math). */
export function addDays(date: string, days: number): string {
	const { year, month, day } = parseDate(date)
	const d = new Date(Date.UTC(year, month - 1, day + days))
	return formatDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
}

/** Day of week for a calendar date: 0 = Sunday ... 6 = Saturday. */
export function dayOfWeek(date: string): number {
	const { year, month, day } = parseDate(date)
	return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

/** Parse a `YYYY-MM-DDTHH:mm` (or `YYYY-MM-DD HH:mm`) wall-clock string in `timeZone` to epoch ms. */
export function parseLocalTimestamp(
	timestamp: string,
	timeZone: string,
): number {
	const match =
		/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
			timestamp.trim(),
		)
	if (!match) {
		throw new Error(`Invalid local timestamp: ${timestamp}`)
	}
	const year = Number(match[1])
	const month = Number(match[2])
	const day = Number(match[3])
	const hour = Number(match[4])
	const minute = Number(match[5])
	const second = match[6] ? Number(match[6]) : 0
	// Reject values the calendar would silently roll over (Feb 31, 25:99), and
	// years outside 1000-9999 (`Date.UTC` reads 0-99 as 1900-1999).
	const rolled = new Date(Date.UTC(year, month - 1, day))
	if (
		year < MIN_YEAR ||
		year > MAX_YEAR ||
		month < 1 ||
		month > 12 ||
		rolled.getUTCMonth() !== month - 1 ||
		rolled.getUTCDate() !== day ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	) {
		throw new Error(`Invalid local timestamp: ${timestamp}`)
	}
	return (
		zonedLocalToUtc(year, month, day, hour, minute, timeZone) + second * 1000
	)
}
