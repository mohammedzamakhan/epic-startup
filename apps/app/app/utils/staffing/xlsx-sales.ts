import {
	isZipMagicBytes,
	parseXlsxSheet,
	type XlsxSheet,
} from '@repo/common/xlsx'
import { isSalesDateHeader, type SalesCsvDateOrder } from '@repo/staffing'

/**
 * Excel day zero. In the 1900 system day 1 is 1900-01-01, but Excel counts a
 * 1900-02-29 that never existed, so day zero is 1899-12-30. In the 1904 system
 * (older Mac workbooks) day 0 is 1904-01-01.
 */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)
const EXCEL_1904_EPOCH_MS = Date.UTC(1904, 0, 1)
const DAY_MS = 86_400_000

/** A whole-day Excel serial for any date from 1970 to 2100, else null. */
export function excelSerialToIsoDate(
	cell: string,
	date1904 = false,
): string | null {
	const trimmed = cell.trim()
	if (!/^\d{5}(\.\d+)?$/.test(trimmed)) return null
	const epoch = date1904 ? EXCEL_1904_EPOCH_MS : EXCEL_EPOCH_MS
	const iso = new Date(epoch + Math.floor(Number(trimmed)) * DAY_MS)
		.toISOString()
		.slice(0, 10)
	const year = Number(iso.slice(0, 4))
	return year >= 1970 && year <= 2100 ? iso : null
}

/** A year-first day written the way the chosen date order reads it. */
function dayInOrder(iso: string, order: SalesCsvDateOrder): string {
	const [year, month, day] = iso.split('-')
	if (order === 'mdy') return `${month}/${day}/${year}`
	if (order === 'dmy') return `${day}/${month}/${year}`
	return iso
}

function csvCell(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

const HEADER_SEARCH_ROWS = 10

/**
 * Turns the first sheet of a workbook into comma separated text for the sales
 * parser. The header row is the first of the top ten rows with a date column,
 * so a title above it is dropped. Excel keeps dates as serial numbers, so a
 * Date column is written in the chosen date order one cell at a time, so a
 * totals label or a date typed as text stays as written and the preview names
 * it.
 */
export function xlsxRowsToSalesCsv(
	allRows: string[][],
	order: SalesCsvDateOrder = 'iso',
	date1904 = false,
): string {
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
	const lines = padded.map((cells, index) =>
		cells
			.map((cell, column) => {
				if (index === 0 || column !== dateColumn) return cell
				const iso = excelSerialToIsoDate(cell, date1904)
				if (!iso) return cell
				return dayInOrder(iso, order)
			})
			.map(csvCell)
			.join(','),
	)
	return lines.join('\n')
}

export function isXlsxFile(file: File): boolean {
	return /\.xlsx$/i.test(file.name)
}

export class WorkbookTooLargeError extends Error {
	constructor() {
		super('too_many_rows')
		this.name = 'WorkbookTooLargeError'
	}
}

/** The first sheet of a workbook. A sheet past the row cap is refused whole. */
export async function readSalesWorkbook(file: File): Promise<XlsxSheet> {
	const bytes = new Uint8Array(await file.arrayBuffer())
	if (!isZipMagicBytes(bytes)) throw new Error('not_xlsx')
	const sheet = await parseXlsxSheet(bytes)
	if (sheet.truncated) throw new WorkbookTooLargeError()
	return sheet
}
