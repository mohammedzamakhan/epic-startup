import { describe, expect, it } from 'vitest'
import {
	DAILY_SUMMARY_METRICS,
	dailySummaryDefinition,
	dailySummaryRows,
	dailySummaryWindows,
	formatChange,
} from './daily-summary.ts'
import { reportDefinitionSchema } from './dsl.ts'
import { getCatalog, getField, getSubject } from './catalog.ts'

describe('daily summary', () => {
	it('compares yesterday with the same weekday last week, in whole local days', () => {
		const w = dailySummaryWindows('2026-03-10', 'UTC')
		expect(w.yesterday).toEqual({
			date: '2026-03-09',
			start: '2026-03-09T00:00:00.000Z',
			end: '2026-03-09T23:59:59.999Z',
		})
		expect(w.lastWeek.date).toBe('2026-03-02')
		// Same weekday: Monday against Monday.
		expect(new Date(w.yesterday.date).getUTCDay()).toBe(
			new Date(w.lastWeek.date).getUTCDay(),
		)
	})

	it('cuts days in the schedule zone, even across a clock change', () => {
		// US clocks went forward on 2026-03-08: that day is 23 hours long.
		const w = dailySummaryWindows('2026-03-09', 'America/New_York')
		expect(w.yesterday.start).toBe('2026-03-08T05:00:00.000Z')
		expect(w.yesterday.end).toBe('2026-03-09T03:59:59.999Z')
	})

	it('builds valid counted definitions on subjects and fields that exist', () => {
		const catalog = getCatalog('organization')
		const w = dailySummaryWindows('2026-03-10', 'UTC')
		for (const metric of DAILY_SUMMARY_METRICS) {
			const definition = dailySummaryDefinition(metric, w.yesterday, 'en')
			expect(reportDefinitionSchema.safeParse(definition).success).toBe(true)
			const subject = getSubject(catalog, metric.subject)
			expect(subject, metric.subject).toBeTruthy()
			expect(getField(subject!, metric.field)?.timeframe, metric.id).toBe(true)
			expect(definition.visualization).toMatchObject({
				chartStyle: 'single_number',
				measure: 'count',
			})
		}
	})

	it('words the change, so it reads the same without sight', () => {
		expect(formatChange('en', 15, 10)).toBe('up 50%')
		expect(formatChange('en', 9, 10)).toBe('down 10%')
		expect(formatChange('en', 10, 10)).toBe('no change')
		expect(formatChange('en', 3, 0)).toBe('new')
		expect(formatChange('en', 0, 0)).toBe('no change')
		expect(formatChange('ar', 3, 0)).toBe('جديد')
		expect(formatChange('ar', 0, 0)).toBe('بلا تغيير')
	})

	it('renders a table with a header and a row per metric, in the recipient language', () => {
		const rows = dailySummaryRows('en', [
			{ id: 'customers', yesterday: 12, lastWeek: 8 },
		])
		expect(rows).toEqual([
			['Activity', 'Yesterday', 'Same day last week', 'Change'],
			['New customers', '12', '8', 'up 50%'],
		])
		expect(dailySummaryRows('ar', [])[0]![1]).toBe('أمس')
	})
})
