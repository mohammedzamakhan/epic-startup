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

/**
 * Turns the first sheet of a workbook into comma separated text for the sales
 * parser. Excel keeps dates as serial numbers, so a Date column is rewritten to
 * year-first dates; the caller then reads the text as `iso`.
 */
export function xlsxRowsToSalesCsv(rows: string[][]): {
	text: string
	datesConverted: boolean
} {
	const header = rows[0] ?? []
	const dateColumn = header.findIndex((name) => isSalesDateHeader(name))
	// A sheet leaves out empty trailing cells, so a row can be shorter than the
	// header; pad it or the parser rejects the row for its column count.
	const width = Math.max(header.length, ...rows.map((row) => row.length))
	let datesConverted = false
	const lines = rows.map((row, index) => {
		const padded = Array.from(
			{ length: width },
			(_, column) => row[column] ?? '',
		)
		const cells = padded.map((cell, column) => {
			if (index > 0 && column === dateColumn) {
				const iso = excelSerialToIsoDate(cell)
				if (iso) {
					datesConverted = true
					return iso
				}
			}
			return cell
		})
		return cells.map(csvCell).join(',')
	})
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
