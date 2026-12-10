import { describe, expect, it } from 'vitest'
import { excelSerialToIsoDate, xlsxRowsToSalesCsv } from './xlsx-sales.ts'

describe('excelSerialToIsoDate', () => {
	it('converts a serial number to a calendar day', () => {
		expect(excelSerialToIsoDate('46112')).toBe('2026-03-31')
		expect(excelSerialToIsoDate('45292.5')).toBe('2024-01-01')
	})
	it('counts from 1904 when the workbook does', () => {
		expect(excelSerialToIsoDate('44650', true)).toBe('2026-03-31')
		expect(excelSerialToIsoDate('44650')).toBe('2022-03-30')
	})
	it('leaves text and small numbers alone', () => {
		expect(excelSerialToIsoDate('2026-03-31')).toBeNull()
		expect(excelSerialToIsoDate('1250')).toBeNull()
		expect(excelSerialToIsoDate('')).toBeNull()
	})
})

describe('xlsxRowsToSalesCsv', () => {
	it('rewrites the date column and quotes cells that need it', () => {
		expect(
			xlsxRowsToSalesCsv([
				['Date', 'Net sales', 'Note'],
				['46112', '1250.50', 'Lunch, "busy"'],
			]),
		).toBe('Date,Net sales,Note\n2026-03-31,1250.50,"Lunch, ""busy"""')
	})
	it('writes each serial in the chosen date order', () => {
		const rows = [
			['Date', 'Net sales'],
			['46112', '10'],
		]
		expect(xlsxRowsToSalesCsv(rows, 'mdy')).toBe(
			'Date,Net sales\n03/31/2026,10',
		)
		expect(xlsxRowsToSalesCsv(rows, 'dmy')).toBe(
			'Date,Net sales\n31/03/2026,10',
		)
	})
	it('does not touch numbers outside the date column', () => {
		expect(
			xlsxRowsToSalesCsv([
				['Date', 'Net sales'],
				['2026-03-31', '46112'],
			]),
		).toBe('Date,Net sales\n2026-03-31,46112')
	})
	it('pads a short row to the header width', () => {
		expect(
			xlsxRowsToSalesCsv([
				['Date', 'Net sales', 'Note'],
				['2026-03-31', '100'],
			]),
		).toBe('Date,Net sales,Note\n2026-03-31,100,')
	})
	it('finds the date column by any name the parser accepts', () => {
		expect(
			xlsxRowsToSalesCsv([
				['Trading Day', 'Net_Sales'],
				['46112', '10'],
			]),
		).toBe('Trading Day,Net_Sales\n2026-03-31,10')
	})
	it('converts each serial and leaves other cells as written', () => {
		expect(
			xlsxRowsToSalesCsv(
				[
					['Date', 'Net sales'],
					['46112', '10'],
					['31/03/2026', '20'],
					['Total', '30'],
				],
				'dmy',
			),
		).toBe('Date,Net sales\n31/03/2026,10\n31/03/2026,20\nTotal,30')
	})
	it('drops a title above the header and reads Arabic headers', () => {
		expect(
			xlsxRowsToSalesCsv([
				['Weekly report'],
				['التاريخ', 'المبيعات'],
				['46112', '10'],
			]),
		).toBe('التاريخ,المبيعات\n2026-03-31,10')
	})
})
