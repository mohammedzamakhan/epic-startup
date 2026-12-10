import { describe, expect, it } from 'vitest'
import { excelSerialToIsoDate, xlsxRowsToSalesCsv } from './xlsx-sales.ts'

describe('excelSerialToIsoDate', () => {
	it('converts a serial number to a calendar day', () => {
		expect(excelSerialToIsoDate('46112')).toBe('2026-03-31')
		expect(excelSerialToIsoDate('45292.5')).toBe('2024-01-01')
	})
	it('leaves text and small numbers alone', () => {
		expect(excelSerialToIsoDate('2026-03-31')).toBeNull()
		expect(excelSerialToIsoDate('1250')).toBeNull()
		expect(excelSerialToIsoDate('')).toBeNull()
	})
})

describe('xlsxRowsToSalesCsv', () => {
	it('rewrites the date column and quotes cells that need it', () => {
		const { text, datesConverted } = xlsxRowsToSalesCsv([
			['Date', 'Net sales', 'Note'],
			['46112', '1250.50', 'Lunch, "busy"'],
		])
		expect(datesConverted).toBe(true)
		expect(text).toBe(
			'Date,Net sales,Note\n2026-03-31,1250.50,"Lunch, ""busy"""',
		)
	})
	it('does not touch numbers outside the date column', () => {
		const { text, datesConverted } = xlsxRowsToSalesCsv([
			['Date', 'Net sales'],
			['2026-03-31', '46112'],
		])
		expect(datesConverted).toBe(false)
		expect(text).toBe('Date,Net sales\n2026-03-31,46112')
	})
	it('pads a short row to the header width', () => {
		const { text } = xlsxRowsToSalesCsv([
			['Date', 'Net sales', 'Note'],
			['2026-03-31', '100'],
		])
		expect(text).toBe('Date,Net sales,Note\n2026-03-31,100,')
	})
	it('finds the date column by any name the parser accepts', () => {
		const { text, datesConverted } = xlsxRowsToSalesCsv([
			['Trading Day', 'Net_Sales'],
			['46112', '10'],
		])
		expect(datesConverted).toBe(true)
		expect(text).toBe('Trading Day,Net_Sales\n2026-03-31,10')
	})
	it('converts each serial and leaves other cells, such as a totals label', () => {
		const { text, datesConverted } = xlsxRowsToSalesCsv([
			['Date', 'Net sales'],
			['46112', '10'],
			['Total', '10'],
		])
		expect(datesConverted).toBe(true)
		expect(text).toBe('Date,Net sales\n2026-03-31,10\nTotal,10')
	})
	it('drops a title above the header and reads Arabic headers', () => {
		const { text, datesConverted } = xlsxRowsToSalesCsv([
			['Weekly report'],
			['التاريخ', 'المبيعات'],
			['46112', '10'],
		])
		expect(datesConverted).toBe(true)
		expect(text).toBe('التاريخ,المبيعات\n2026-03-31,10')
	})
})
