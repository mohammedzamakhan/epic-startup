import { isValidLocalDate } from '@repo/common/zoned-time'

/**
 * Reads the "more dates" field: dates separated by commas (Latin or Arabic)
 * or spaces. What is not a date is returned apart, so it can be shown instead
 * of silently left out.
 */
export function parseDateList(value: string): {
	dates: string[]
	invalid: string[]
} {
	const tokens = value.split(/[,،\s]+/u).filter(Boolean)
	const isDate = (token: string) =>
		/^\d{4}-\d{2}-\d{2}$/u.test(token) && isValidLocalDate(token)
	return {
		dates: tokens.filter(isDate),
		invalid: tokens.filter((token) => !isDate(token)),
	}
}
