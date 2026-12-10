import { isZipMagicBytes, parseXlsxToRows } from '@repo/common/xlsx'
import { isSalesDateHeader } from '@repo/staffing'

/** Excel day zero. Day 1 is 1900-01-01, but Excel counts a 1900-02-29 that never existed. */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)
const DAY_MS = 86_400_000

/** A whole-day Excel serial for any date from 1970 to 2100, else null. */
export function excelSerialToIsoDate(cell: string): string | null {
	const trimmed = cell.trim()
	if (!/^\d{5}(\.\d+)?$/.test(trimmed)) return null
	const serial = Math.floor(Number(trimmed))
	if (serial < 25_569 || serial > 73_415) return null
	return new Date(EXCEL_EPOCH_MS + serial * DAY_MS).toISOString().slice(0, 10)
}

function csvCell(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

const HEADER_SEARCH_ROWS = 10

/**
 * Turns the first sheet of a workbook into comma separated text for the sales
 * parser. The header row is the first of the top ten rows with a date column,
 * so a title above it is dropped. Excel keeps dates as serial numbers, so a
 * Date column is rewritten to year-first dates, but only when every filled date
 * cell is a serial; a mixed column is left as written and `datesConverted`
 * stays false. The caller then reads converted text as `iso`.
 */
export function xlsxRowsToSalesCsv(allRows: string[][]): {
	text: string
	datesConverted: boolean
} {
	const headerIndex = Math.max(
		0,
		allRows
			.slice(0, HEADER_SEARCH_ROWS)
			.findIndex((row) => row.some((name) => isSalesDateHeader(name))),
	)
	const rows = allRows.slice(headerIndex)
	const header = rows[0] ?? []
	const dateColumn = header.findIndex((name) => isSalesDateHeader(name))
	// A sheet leaves out empty trailing cells, so a row can be shorter than the
	// header; pad it or the parser rejects the row for its column count.
	const width = Math.max(header.length, ...rows.map((row) => row.length))
	const padded = rows.map((row) =>
		Array.from({ length: width }, (_, column) => row[column] ?? ''),
	)
	const dateCells =
		dateColumn < 0
			? []
			: padded
					.slice(1)
					.map((row) => row[dateColumn]!)
					.filter((cell) => cell.trim() !== '')
	const datesConverted =
		dateCells.length > 0 &&
		dateCells.every((cell) => excelSerialToIsoDate(cell) !== null)
	const lines = padded.map((cells, index) =>
		cells
			.map((cell, column) =>
				datesConverted && index > 0 && column === dateColumn
					? (excelSerialToIsoDate(cell) ?? cell)
					: cell,
			)
			.map(csvCell)
			.join(','),
	)
	return { text: lines.join('\n'), datesConverted }
}

export function isXlsxFile(file: File): boolean {
	return /\.xlsx$/i.test(file.name)
}

export async function readSalesWorkbook(file: File): Promise<{
	text: string
	datesConverted: boolean
}> {
	const bytes = new Uint8Array(await file.arrayBuffer())
	if (!isZipMagicBytes(bytes)) throw new Error('not_xlsx')
	return xlsxRowsToSalesCsv(await parseXlsxToRows(bytes))
}
