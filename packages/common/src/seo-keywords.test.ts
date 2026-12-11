import { describe, expect, it } from 'vitest'
import {
	MAX_KEYWORDS_PER_ORGANIZATION,
	averageRank,
	buildRankGrid,
	cleanRank,
	formatKeywordPageRef,
	isKeywordDue,
	keywordLocale,
	parseKeywordPageRef,
	parseSearchCenter,
	validateKeyword,
} from './seo-keywords.ts'

describe('keywords', () => {
	it('lower-cases and refuses duplicates, short and long phrases', () => {
		expect(validateKeyword('  Plumber   Near Me ', [])).toEqual({
			ok: true,
			phrase: 'plumber near me',
		})
		expect(validateKeyword('PLUMBER near me', ['plumber near me'])).toEqual({
			ok: false,
			error: 'keyword_exists',
		})
		expect(validateKeyword('a', [])).toEqual({
			ok: false,
			error: 'keyword_too_short',
		})
		expect(validateKeyword('x'.repeat(81), [])).toEqual({
			ok: false,
			error: 'keyword_too_long',
		})
	})

	it('allows at most ten per organization', () => {
		expect(MAX_KEYWORDS_PER_ORGANIZATION).toBe(10)
		const existing = Array.from(
			{ length: MAX_KEYWORDS_PER_ORGANIZATION },
			(_, i) => `keyword ${i}`,
		)
		expect(validateKeyword('one more', existing)).toEqual({
			ok: false,
			error: 'too_many_keywords',
		})
		expect(validateKeyword('one more', existing.slice(1))).toMatchObject({
			ok: true,
		})
	})

	it('detects the keyword language', () => {
		expect(keywordLocale('سباك قريب مني')).toBe('ar')
		expect(keywordLocale('plumber near me')).toBe('en')
	})
})

describe('rank grid', () => {
	it('builds a 5 by 5 grid around the center, 1 km apart', () => {
		const grid = buildRankGrid({ lat: 24.7, lng: 46.7 })
		expect(grid).toHaveLength(25)
		expect(grid[12]).toEqual({ lat: 24.7, lng: 46.7 })
		// About 1 km per step north-south.
		expect((grid[7]!.lat - grid[12]!.lat) * 111_320).toBeCloseTo(1000, -1)
	})

	it('treats not found as 21 in the average, never 0', () => {
		expect(cleanRank(0)).toBeNull()
		expect(cleanRank(21)).toBeNull()
		expect(cleanRank(3)).toBe(3)
		expect(averageRank([{ rank: 1 }, { rank: 3 }])).toBe(2)
		expect(averageRank([{ rank: 1 }, { rank: null }])).toBe(11)
		expect(averageRank([])).toBeNull()
	})

	it('needs a real search center', () => {
		expect(parseSearchCenter('24.7', '46.7')).toEqual({ lat: 24.7, lng: 46.7 })
		expect(parseSearchCenter(-33.86, 151.2)).toEqual({
			lat: -33.86,
			lng: 151.2,
		})
		expect(parseSearchCenter(0, 0)).toBeNull()
		expect(parseSearchCenter('91', '10')).toBeNull()
		expect(parseSearchCenter('10', '-181')).toBeNull()
		expect(parseSearchCenter('', '10')).toBeNull()
		expect(parseSearchCenter('abc', '10')).toBeNull()
		expect(parseSearchCenter(Number.NaN, 10)).toBeNull()
	})

	it('is due weekly', () => {
		const now = new Date('2026-11-19T00:00:00Z')
		expect(isKeywordDue(null, now)).toBe(true)
		expect(isKeywordDue(new Date('2026-11-15T00:00:00Z'), now)).toBe(false)
		expect(isKeywordDue(new Date('2026-11-12T00:00:00Z'), now)).toBe(true)
	})

	it('parses page links: home and website pages only', () => {
		expect(parseKeywordPageRef('home')).toEqual({ kind: 'home' })
		expect(parseKeywordPageRef('page:abc')).toEqual({ kind: 'page', id: 'abc' })
		expect(formatKeywordPageRef({ kind: 'page', id: 'abc' })).toBe('page:abc')
		expect(parseKeywordPageRef('location:abc')).toBeNull()
		expect(parseKeywordPageRef('evil:abc')).toBeNull()
		expect(parseKeywordPageRef('page:../x')).toBeNull()
	})
})
