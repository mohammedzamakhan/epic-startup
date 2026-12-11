/**
 * Search keywords and local rank checks (flag `seo.rank_tracking`). Pure: the
 * App stores keywords and checks, the rank provider fetches positions, and
 * this module holds the rules both share. Business data only, never customer
 * data.
 */

export const MAX_KEYWORDS_PER_ORGANIZATION = 10
export const KEYWORD_MIN_LENGTH = 2
export const KEYWORD_MAX_LENGTH = 80
/** A rank past this is "not in the top 20", never 0. */
export const RANK_DEPTH = 20
/** Default grid: 5 by 5 points, 1 km apart. */
export const DEFAULT_GRID_SIZE = 5
export const DEFAULT_GRID_SPACING_METERS = 1000
/** Days between two checks of one keyword (weekly). */
export const RANK_CHECK_INTERVAL_DAYS = 7
/**
 * A keyword is due this long after its last completed check: a week, less an
 * hour so a daily job that starts a little earlier than last week still runs.
 */
export const RANK_CHECK_DUE_AFTER_MS =
	RANK_CHECK_INTERVAL_DAYS * 86_400_000 - 60 * 60_000
/** Checks (one keyword, one grid) an organization may run per month. */
export const DEFAULT_MONTHLY_CHECK_BUDGET = 50
/** History of a removed keyword is kept this long, then purged. */
export const REMOVED_KEYWORD_RETENTION_DAYS = 90
/** Checks of a live keyword are kept this long, then purged. */
export const RANK_CHECK_RETENTION_DAYS = 400
export const BUSINESS_NAME_MAX_LENGTH = 120

export type KeywordLocale = 'en' | 'ar'

export type KeywordError =
	| 'keyword_too_short'
	| 'keyword_too_long'
	| 'keyword_exists'
	| 'too_many_keywords'

/** Lower-cased, single spaces, trimmed. */
export function normalizeKeyword(value: string): string {
	// NFC after lower-casing: lower-casing can split a precomposed letter
	// (`ǰ`) into a letter and a combining mark, and both spellings must store
	// the same phrase.
	return value.replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFC')
}

/** Arabic-script letters only: Arabic punctuation (`،`, `؟`) is not a language. */
const ARABIC = /(?=\p{Script=Arabic})\p{L}/u

/** The language a check runs in: Arabic when the phrase has Arabic letters. */
export function keywordLocale(phrase: string): KeywordLocale {
	return ARABIC.test(phrase) ? 'ar' : 'en'
}

export function validateKeyword(
	phrase: string,
	existing: readonly string[],
): { ok: true; phrase: string } | { ok: false; error: KeywordError } {
	const normalized = normalizeKeyword(phrase)
	if ([...normalized].length < KEYWORD_MIN_LENGTH)
		return { ok: false, error: 'keyword_too_short' }
	if ([...normalized].length > KEYWORD_MAX_LENGTH)
		return { ok: false, error: 'keyword_too_long' }
	const taken = new Set(existing.map(normalizeKeyword))
	if (taken.has(normalized)) return { ok: false, error: 'keyword_exists' }
	if (existing.length >= MAX_KEYWORDS_PER_ORGANIZATION)
		return { ok: false, error: 'too_many_keywords' }
	return { ok: true, phrase: normalized }
}

export type GridPoint = { lat: number; lng: number }
export type RankedPoint = GridPoint & {
	/** 1 to 20, or null: not in the top 20. */
	rank: number | null
}

const METERS_PER_DEGREE_LAT = 111_320

/**
 * A computed point back on the globe: past a pole the latitude reflects and
 * the longitude moves half way round; longitude wraps into -180 to 180.
 */
function toGeographic(lat: number, lng: number): GridPoint {
	if (lat > 90) {
		lat = 180 - lat
		lng += 180
	} else if (lat < -90) {
		lat = -180 - lat
		lng += 180
	}
	lng = ((((lng + 180) % 360) + 360) % 360) - 180
	return { lat: round6(lat), lng: round6(lng) }
}

/**
 * A square grid of points around the search center, `size` by `size`,
 * `spacingMeters` apart, row by row from the north-west corner,
 * kept on the globe near the poles and the antimeridian.
 */
export function buildRankGrid(
	center: GridPoint,
	size = DEFAULT_GRID_SIZE,
	spacingMeters = DEFAULT_GRID_SPACING_METERS,
): GridPoint[] {
	const half = (size - 1) / 2
	const dLat = spacingMeters / METERS_PER_DEGREE_LAT
	const dLng =
		spacingMeters /
		(METERS_PER_DEGREE_LAT *
			Math.max(Math.cos((center.lat * Math.PI) / 180), 0.01))
	const points: GridPoint[] = []
	for (let row = 0; row < size; row++) {
		for (let col = 0; col < size; col++) {
			points.push(
				toGeographic(
					center.lat + (half - row) * dLat,
					center.lng + (col - half) * dLng,
				),
			)
		}
	}
	return points
}

function round6(value: number): number {
	return Math.round(value * 1e6) / 1e6
}

/** A provider rank, cleaned: 1 to 20, anything else is "not found" (null). */
export function cleanRank(value: unknown): number | null {
	return typeof value === 'number' &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= RANK_DEPTH
		? value
		: null
}

/**
 * The average rank across the grid. A point where the business is not in the
 * top 20 counts as 21, so a grid that is mostly "not found" never looks
 * better than one where it shows up. Null when there are no points.
 */
export function averageRank(
	points: readonly { rank: number | null }[],
): number | null {
	if (!points.length) return null
	const total = points.reduce(
		(sum, point) => sum + (cleanRank(point.rank) ?? RANK_DEPTH + 1),
		0,
	)
	return Math.round((total / points.length) * 10) / 10
}

/** `YYYY-MM` in UTC: the budget month. */
export function budgetMonth(at: Date): string {
	return at.toISOString().slice(0, 7)
}

/**
 * Whether a keyword is due: never checked, or its last completed check
 * is at least a week old.
 */
export function isKeywordDue(lastCheckedAt: Date | null, now: Date): boolean {
	if (!lastCheckedAt) return true
	return now.getTime() - lastCheckedAt.getTime() >= RANK_CHECK_DUE_AFTER_MS
}

/**
 * A search center a check can use, or null: both numbers finite, latitude
 * -90 to 90, longitude -180 to 180, and not the 0,0 placeholder.
 */
export function parseSearchCenter(
	latitude: unknown,
	longitude: unknown,
): GridPoint | null {
	const lat = toNumber(latitude)
	const lng = toNumber(longitude)
	if (
		lat === null ||
		lng === null ||
		Math.abs(lat) > 90 ||
		Math.abs(lng) > 180 ||
		(lat === 0 && lng === 0)
	) {
		return null
	}
	return { lat, lng }
}

function toNumber(value: unknown): number | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null
	if (typeof value !== 'string' || !value.trim()) return null
	const n = Number(value.trim())
	return Number.isFinite(n) ? n : null
}

/**
 * Where a keyword points: the home page or a website page. Stored as text on
 * `SeoKeyword.pageRef`.
 */
export type KeywordPageRef = { kind: 'home' } | { kind: 'page'; id: string }

export function parseKeywordPageRef(value: unknown): KeywordPageRef | null {
	if (typeof value !== 'string' || !value) return null
	if (value === 'home') return { kind: 'home' }
	const match = /^page:([A-Za-z0-9_-]{1,64})$/.exec(value)
	if (!match) return null
	return { kind: 'page', id: match[1]! }
}

export function formatKeywordPageRef(ref: KeywordPageRef): string {
	return ref.kind === 'home' ? 'home' : `page:${ref.id}`
}
