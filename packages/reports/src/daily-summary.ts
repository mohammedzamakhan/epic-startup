import { type ReportDefinition, createReportDefinition } from './dsl.ts'
import { startOfLocalDay } from './engine.ts'
import { shiftDateKey } from './report-schedule.ts'

/**
 * The built-in daily summary: yesterday against the same weekday last week
 * for the activity this template records. Each line is an ordinary count over
 * one subject, run by the region with the recipient's own grants, so a
 * recipient who may not read a subject (phone calls, shop orders) simply does
 * not get that line. Counts only: no names, phones or emails.
 */

export const DAILY_SUMMARY_METRICS = [
	{ id: 'customers', subject: 'customers', field: 'createdAt' },
	{ id: 'shop_orders', subject: 'shop_orders', field: 'createdAt' },
	{ id: 'phone_calls', subject: 'phone_calls', field: 'startedAt' },
] as const
export type DailySummaryMetric = (typeof DAILY_SUMMARY_METRICS)[number]

export type DailySummaryLocale = 'en' | 'ar'

const COPY = {
	en: {
		title: 'Daily summary',
		metric: 'Activity',
		yesterday: 'Yesterday',
		lastWeek: 'Same day last week',
		change: 'Change',
		up: (percent: string) => `up ${percent}`,
		down: (percent: string) => `down ${percent}`,
		same: 'no change',
		newActivity: 'new',
		metrics: {
			customers: 'New customers',
			shop_orders: 'Shop orders',
			phone_calls: 'Phone calls',
		},
	},
	ar: {
		title: 'الملخص اليومي',
		metric: 'النشاط',
		yesterday: 'أمس',
		lastWeek: 'نفس اليوم الأسبوع الماضي',
		change: 'التغيّر',
		up: (percent: string) => `ارتفاع ${percent}`,
		down: (percent: string) => `انخفاض ${percent}`,
		same: 'بلا تغيير',
		newActivity: 'جديد',
		metrics: {
			customers: 'عملاء جدد',
			shop_orders: 'طلبات المتجر',
			phone_calls: 'المكالمات الهاتفية',
		},
	},
} as const

export function dailySummaryCopy(locale: DailySummaryLocale) {
	return COPY[locale] ?? COPY.en
}

/**
 * The two local days compared, as `[start, end]` instants (end a millisecond before the next midnight) in the schedule's
 * zone. `runKey` is the local date of the run; "yesterday" is the day before
 * it and the comparison day is a week before that.
 */
export function dailySummaryWindows(runKey: string, timeZone: string) {
	const window = (date: string) => ({
		date,
		start: startOfLocalDay(date, timeZone).toISOString(),
		// The engine's range end is inclusive, so stop a millisecond before the
		// next local midnight: a record at midnight belongs to the new day only.
		end: new Date(
			startOfLocalDay(shiftDateKey(date, 1), timeZone).getTime() - 1,
		).toISOString(),
	})
	return {
		yesterday: window(shiftDateKey(runKey, -1)),
		lastWeek: window(shiftDateKey(runKey, -8)),
	}
}

/** A count of one subject's records inside one local day. */
export function dailySummaryDefinition(
	metric: DailySummaryMetric,
	window: { start: string; end: string },
	locale: DailySummaryLocale,
): ReportDefinition {
	return createReportDefinition({
		subject: metric.subject,
		timeframe: {
			field: metric.field,
			preset: 'custom',
			start: window.start,
			end: window.end,
		},
		groupBy: [],
		timeBucket: 'day',
		columns: [],
		visualization: {
			chartStyle: 'single_number',
			measure: 'count',
			sortBy: 'none',
			hideCounts: false,
		},
		settings: {
			title: dailySummaryCopy(locale).metrics[metric.id],
			notes: '',
			timezone: 'UTC',
		},
	})
}

/**
 * The change in words, so it reads the same to a screen reader as to the eye:
 * "up 25%", "down 10%", "no change", and "new" when last week had none.
 */
export function formatChange(
	locale: DailySummaryLocale,
	current: number,
	previous: number,
): string {
	const copy = dailySummaryCopy(locale)
	if (current === previous) return copy.same
	if (previous === 0) return copy.newActivity
	const percent = new Intl.NumberFormat(locale, {
		style: 'percent',
		maximumFractionDigits: 0,
	}).format(Math.abs((current - previous) / previous))
	return current > previous ? copy.up(percent) : copy.down(percent)
}

/** The email table: one row per metric the recipient may read. */
export function dailySummaryRows(
	locale: DailySummaryLocale,
	lines: Array<{
		id: DailySummaryMetric['id']
		yesterday: number
		lastWeek: number
	}>,
): string[][] {
	const copy = dailySummaryCopy(locale)
	const number = new Intl.NumberFormat(locale)
	return [
		[copy.metric, copy.yesterday, copy.lastWeek, copy.change],
		...lines.map((line) => [
			copy.metrics[line.id],
			number.format(line.yesterday),
			number.format(line.lastWeek),
			formatChange(locale, line.yesterday, line.lastWeek),
		]),
	]
}
