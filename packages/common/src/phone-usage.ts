import { z } from 'zod'
import { billingPeriod, type BillingPeriod } from './marketing-allowance.ts'

/**
 * Phone agent usage and what it will cost this month (#308). Pure rules shared
 * by the App (the usage card on the phone agent page) and the region's
 * report. A figure is counts and durations only: no caller number, no
 * transcript.
 *
 * The billing month is the UTC calendar month (`billingPeriod`), like the
 * marketing text allowance: the subscription's own period is not kept in the
 * control plane. Minutes are the seconds of a period rounded up to whole
 * minutes per location, so every figure here is an estimate until the month has
 * closed and usage is final.
 */

const DAY_MS = 86_400_000

/**
 * Minutes of AI answering a plan includes per location and month, by lower-cased
 * plan name, until plans are defined with their modules (#127). Admin can set a
 * different number for one organization with the `phone_agent.included_minutes`
 * flag, or for everyone at system level.
 */
export const PHONE_MINUTES_BY_PLAN: Readonly<Record<string, number>> = {
	free: 30,
	starter: 100,
	basic: 100,
	growth: 300,
	pro: 500,
	premium: 500,
	scale: 1000,
	enterprise: 2000,
}
export const DEFAULT_PHONE_MINUTES_PER_LOCATION = 100

/** What a minute beyond the included ones costs, in US cents (the phone agent is US only). */
export const DEFAULT_EXTRA_MINUTE_MINOR = 15
export const PHONE_USAGE_CURRENCY = 'USD'

/** The flags that tune the numbers above for an organization (or everyone). */
export const PHONE_INCLUDED_MINUTES_FLAG = 'phone_agent.included_minutes'
export const PHONE_EXTRA_MINUTE_FLAG = 'phone_agent.extra_minute_minor'

export function phoneMinutesForPlan(planName: string | null | undefined) {
	const key = planName?.trim().toLowerCase()
	return (
		(key ? PHONE_MINUTES_BY_PLAN[key] : undefined) ??
		DEFAULT_PHONE_MINUTES_PER_LOCATION
	)
}

/** What the plan includes for the whole organization: per location, pooled. */
export function includedMinutesFor(input: {
	planName: string | null | undefined
	locationCount: number
	/** The flag override, per location, when one is set. */
	perLocationOverride?: number | null
}): number {
	const perLocation =
		input.perLocationOverride != null && input.perLocationOverride >= 0
			? Math.floor(input.perLocationOverride)
			: phoneMinutesForPlan(input.planName)
	return perLocation * Math.max(1, input.locationCount)
}

export const minutesFromSeconds = (seconds: number) =>
	Math.ceil(Math.max(0, seconds) / 60)

// ---------------------------------------------------------------------------
// The region's daily report (App <- tenant-api, ids and counts only)
// ---------------------------------------------------------------------------

export const PHONE_USAGE_PATH = '/api/voice/usage'

const dayKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const phoneUsageReportSchema = z.strictObject({
	days: z
		.array(
			z.strictObject({
				day: dayKey,
				/** The location (scope) id, or null for a call with none. */
				scopeId: z.string().max(64).nullable(),
				calls: z.number().int().nonnegative(),
				seconds: z.number().int().nonnegative(),
			}),
		)
		.max(5000),
})
export type PhoneUsageReport = z.infer<typeof phoneUsageReportSchema>

// ---------------------------------------------------------------------------
// The rollup against the plan
// ---------------------------------------------------------------------------

export type UsageDay = {
	locationKey: string
	/** `YYYY-MM-DD`, UTC. */
	day: string
	calls: number
	seconds: number
}

export type UsageSummary = {
	periodKey: string
	/** True once the month has closed and usage is final. */
	final: boolean
	calls: number
	minutesUsed: number
	minutesIncluded: number
	minutesExtra: number
	extraMinuteMinor: number
	/** The extra minutes times the rate, in minor units: an estimate until `final`. */
	estimatedCostMinor: number
	currency: string
	/** Where the month ends if the pace so far holds. */
	projectedMinutes: number
	projectedExtraMinutes: number
	projectedCostMinor: number
	/** Share of the included minutes used, 0 and up (can pass 1). */
	percentUsed: number
	locations: Array<{
		locationKey: string
		calls: number
		minutes: number
	}>
	/** One entry per day of the month so far, for the chart. */
	daily: Array<{ day: string; calls: number; minutes: number }>
	resetsAt: number
}

function daysInPeriod(period: BillingPeriod) {
	return Math.round((period.resetsAt - period.startsAt) / DAY_MS)
}

export function summarizeUsage(input: {
	days: readonly UsageDay[]
	includedMinutes: number
	extraMinuteMinor: number
	now: number
	/** The month to summarize; defaults to the one containing `now`. */
	period?: BillingPeriod
}): UsageSummary {
	const period = input.period ?? billingPeriod(input.now)
	const inPeriod = input.days.filter(
		(entry) =>
			billingPeriod(Date.parse(`${entry.day}T00:00:00Z`)).key === period.key,
	)
	const byLocation = new Map<string, { calls: number; seconds: number }>()
	const byDay = new Map<string, { calls: number; seconds: number }>()
	for (const entry of inPeriod) {
		const location = byLocation.get(entry.locationKey) ?? {
			calls: 0,
			seconds: 0,
		}
		location.calls += entry.calls
		location.seconds += entry.seconds
		byLocation.set(entry.locationKey, location)
		const day = byDay.get(entry.day) ?? { calls: 0, seconds: 0 }
		day.calls += entry.calls
		day.seconds += entry.seconds
		byDay.set(entry.day, day)
	}
	// Minutes round up per location, as the carrier counts them.
	const locations = [...byLocation.entries()]
		.map(([locationKey, value]) => ({
			locationKey,
			calls: value.calls,
			minutes: minutesFromSeconds(value.seconds),
		}))
		.sort(
			(a, b) =>
				b.minutes - a.minutes || a.locationKey.localeCompare(b.locationKey),
		)
	const minutesUsed = locations.reduce((sum, entry) => sum + entry.minutes, 0)
	const calls = locations.reduce((sum, entry) => sum + entry.calls, 0)
	const minutesIncluded = Math.max(0, Math.floor(input.includedMinutes))
	const minutesExtra = Math.max(0, minutesUsed - minutesIncluded)

	const final = input.now >= period.resetsAt
	const totalDays = daysInPeriod(period)
	const elapsedMs = Math.min(
		Math.max(input.now - period.startsAt, 0),
		period.resetsAt - period.startsAt,
	)
	// At least one day, so the first morning of the month does not project from nothing.
	const elapsedDays = Math.max(1, elapsedMs / DAY_MS)
	const projectedMinutes = final
		? minutesUsed
		: Math.max(minutesUsed, Math.ceil((minutesUsed / elapsedDays) * totalDays))
	const projectedExtraMinutes = Math.max(0, projectedMinutes - minutesIncluded)

	const visibleDays = final
		? totalDays
		: Math.min(totalDays, Math.ceil(elapsedMs / DAY_MS) || 1)
	const daily = Array.from({ length: visibleDays }, (_, index) => {
		const day = new Date(period.startsAt + index * DAY_MS)
			.toISOString()
			.slice(0, 10)
		const value = byDay.get(day) ?? { calls: 0, seconds: 0 }
		return {
			day,
			calls: value.calls,
			minutes: minutesFromSeconds(value.seconds),
		}
	})

	return {
		periodKey: period.key,
		final,
		calls,
		minutesUsed,
		minutesIncluded,
		minutesExtra,
		extraMinuteMinor: input.extraMinuteMinor,
		estimatedCostMinor: minutesExtra * input.extraMinuteMinor,
		currency: PHONE_USAGE_CURRENCY,
		projectedMinutes,
		projectedExtraMinutes,
		projectedCostMinor: projectedExtraMinutes * input.extraMinuteMinor,
		percentUsed:
			minutesIncluded === 0
				? minutesUsed > 0
					? Infinity
					: 0
				: minutesUsed / minutesIncluded,
		locations,
		daily,
		resetsAt: period.resetsAt,
	}
}
