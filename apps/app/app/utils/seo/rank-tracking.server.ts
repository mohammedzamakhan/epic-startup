/**
 * Search keywords and weekly local rank checks (flag `seo.rank_tracking`,
 * default off). For each keyword a check asks a local-rank provider where the
 * business shows up in Google's map results at each point of a grid around
 * the organization's search center (5 by 5 points, 1 km apart), and stores
 * the grid and its average. The search center is set on Website, SEO,
 * Keywords (`SeoRankSettings`); without one, checks are skipped as
 * `no_search_center`. Checks are paid calls: each organization has a monthly
 * budget, and a check over it is skipped and recorded as such. Before it
 * pays, a check claims its keyword (a `running` row) and one unit of the
 * budget, so overlapping runs never pay twice; one job run makes at most
 * `MAX_CHECKS_PER_RUN` checks, and the rest stay due for the next run.
 *
 * The provider is an interface: tests and local development use the mock;
 * production uses DataForSEO's Google Maps SERP API when
 * `SEO_RANK_API_LOGIN` / `SEO_RANK_API_PASSWORD` are set, and otherwise skips
 * checks as `provider_not_configured`. Business data only.
 */
import { createId } from '@paralleldrive/cuid2'
import { getFeatureFlag } from '@repo/common/feature-flags'
import {
	averageRank,
	buildRankGrid,
	budgetMonth,
	BUSINESS_NAME_MAX_LENGTH,
	cleanRank,
	DEFAULT_GRID_SIZE,
	DEFAULT_GRID_SPACING_METERS,
	DEFAULT_MONTHLY_CHECK_BUDGET,
	formatKeywordPageRef,
	type GridPoint,
	isKeywordDue,
	keywordLocale,
	MAX_KEYWORDS_PER_ORGANIZATION,
	parseKeywordPageRef,
	parseSearchCenter,
	RANK_CHECK_DUE_AFTER_MS,
	RANK_CHECK_RETENTION_DAYS,
	type RankedPoint,
	REMOVED_KEYWORD_RETENTION_DAYS,
	validateKeyword,
} from '@repo/common/seo-keywords'
import {
	and,
	asc,
	db,
	desc,
	eq,
	inArray,
	isNull,
	lt,
	Organization,
	SeoKeyword,
	SeoRankCheck,
	SeoRankSettings,
	SeoUsage,
	sql,
	WebsitePage,
} from '@repo/database'
import { isLocalUrl } from '@repo/security/local-host'
import { readLiveEnv } from '#app/utils/env.server.ts'

export const RANK_TRACKING_FLAG = 'seo.rank_tracking'
/** Optional per-organization override of the monthly budget (a number). */
export const RANK_BUDGET_FLAG = 'seo.rank_budget'

/** Grid points asked of the provider at the same time. */
export const PROVIDER_CONCURRENCY = 5
/**
 * Keyword checks (paid provider calls) one job run makes across all
 * organizations, so a run stays inside a Worker's time and subrequest limits.
 * Keywords left over stay due and are checked by the next daily run.
 */
export const MAX_CHECKS_PER_RUN = 20
/** A `running` check younger than this holds its keyword; older is stale. */
export const RUNNING_CHECK_LEASE_MS = 60 * 60_000

export async function isRankTrackingEnabled(organizationId: string) {
	return (await getFeatureFlag(RANK_TRACKING_FLAG, { organizationId })) === true
}

export type RankQuery = {
	keyword: string
	locale: 'en' | 'ar'
	points: GridPoint[]
	/** How the business appears in map results. */
	business: { name: string; host: string | null }
}

export interface LocalRankProvider {
	readonly name: string
	/** One rank per point, 1 to 20, or null when not in the top 20. */
	checkGrid(query: RankQuery): Promise<Array<number | null>>
}

/** Deterministic ranks for tests and local development. */
export const mockRankProvider: LocalRankProvider = {
	name: 'mock',
	async checkGrid(query) {
		let seed = 0
		for (const char of query.keyword)
			seed = (seed * 31 + char.charCodeAt(0)) >>> 0
		return query.points.map((_, index) => {
			const value = (seed + index * 7) % 26
			return value === 0 || value > 20 ? null : value
		})
	},
}

/** Why a provider call failed, coarse enough to show to the operator. */
export type ProviderFailureReason =
	| 'provider_auth'
	| 'provider_rate_limited'
	| 'provider_timeout'
	| 'provider_error'

/** A provider answer that is not a result; `status` is HTTP or DataForSEO's. */
export class RankProviderError extends Error {
	override name = 'RankProviderError'
	readonly status: number | null
	readonly reason: ProviderFailureReason
	constructor(status: number | null) {
		super(`rank_provider_${status ?? 'unknown'}`)
		this.status = status
		this.reason = reasonForStatus(status)
	}
}

function reasonForStatus(status: number | null): ProviderFailureReason {
	if (status === null) return 'provider_error'
	// HTTP 401/403, or DataForSEO's 401xx (not authorized, bad credentials).
	if (status === 401 || status === 403 || (status >= 40100 && status < 40200))
		return 'provider_auth'
	// HTTP 429, or DataForSEO's 40202 (too many requests per minute).
	if (status === 429 || status === 40202) return 'provider_rate_limited'
	return 'provider_error'
}

/** The coarse reason stored on a failed check. */
export function providerFailureReason(error: unknown): ProviderFailureReason {
	if (error instanceof RankProviderError) return error.reason
	const name = error instanceof Error ? error.name : ''
	if (name === 'AbortError' || name === 'TimeoutError')
		return 'provider_timeout'
	return 'provider_error'
}

/**
 * Runs `fn` over `items`, at most `limit` at a time. Once one fails, no new
 * item starts (each is a paid call), and the first error is thrown when the
 * ones in flight have settled.
 */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = []
	let next = 0
	let failure: { error: unknown } | null = null
	async function worker() {
		while (!failure && next < items.length) {
			const index = next++
			try {
				results[index] = await fn(items[index]!, index)
			} catch (error) {
				failure ??= { error }
			}
		}
	}
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
	)
	if (failure) throw (failure as { error: unknown }).error
	return results
}

type DataForSeoAnswer = {
	status_code?: number
	tasks?: Array<{
		status_code?: number
		result?: Array<{
			items?: Array<{ rank_group?: number; title?: string; domain?: string }>
		}>
	}>
}

/**
 * DataForSEO Google Maps SERP, one live task per grid point, at most
 * `PROVIDER_CONCURRENCY` at a time.
 */
export function dataForSeoProvider(
	login: string,
	password: string,
	fetchImpl: typeof fetch = fetch,
): LocalRankProvider {
	const auth = `Basic ${btoa(`${login}:${password}`)}`
	return {
		name: 'dataforseo',
		checkGrid(query) {
			return mapWithConcurrency(
				query.points,
				PROVIDER_CONCURRENCY,
				async (point) => {
					const response = await fetchImpl(
						'https://api.dataforseo.com/v3/serp/google/maps/live/advanced',
						{
							method: 'POST',
							headers: {
								Authorization: auth,
								'Content-Type': 'application/json',
							},
							body: JSON.stringify([
								{
									keyword: query.keyword,
									language_code: query.locale,
									location_coordinate: `${point.lat},${point.lng},15z`,
									depth: 20,
								},
							]),
							signal: AbortSignal.timeout(30_000),
						},
					)
					if (!response.ok) throw new RankProviderError(response.status)
					const data = (await response.json()) as DataForSeoAnswer
					// DataForSEO answers 200 with an error code (bad credentials, no
					// money, a refused task); only 20000 is a result, and anything
					// else must fail the check rather than read as "not ranking".
					if (data.status_code !== 20000) {
						throw new RankProviderError(data.status_code ?? null)
					}
					const task = data.tasks?.[0]
					// 40102 is "no search results": a real, billed answer in which
					// the business is simply not listed, not a failure.
					if (task?.status_code === NO_SEARCH_RESULTS) return null
					if (task?.status_code !== 20000) {
						throw new RankProviderError(task?.status_code ?? null)
					}
					const items = task.result?.[0]?.items ?? []
					return cleanRank(matchBusiness(items, query.business)?.rank_group)
				},
			)
		},
	}
}

/** DataForSEO task status for an empty results page. */
const NO_SEARCH_RESULTS = 40102

/** NFKC, lower case, punctuation and symbols as spaces, single spaces. */
export function normalizeBusinessName(value: string): string {
	return value
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\p{P}\p{S}]+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

/** Lower case, without scheme, path, port, trailing dot or leading `www.`. */
export function normalizeHost(value: string | null | undefined): string | null {
	if (!value) return null
	const host = value
		.trim()
		.toLowerCase()
		.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
		.replace(/[/?#].*$/, '')
		.replace(/:\d+$/, '')
		.replace(/\.$/, '')
		.replace(/^www\./, '')
	return host || null
}

/** A shorter business name never matches a title: too many false hits. */
export const MIN_BUSINESS_NAME_MATCH_LENGTH = 3

/**
 * The business's own listing: the live domain first, then a title equal to
 * the name, then a title that has the name as whole words. Both sides are
 * normalized, and a raw substring never matches ("Acme" is not in "Acmeplus"),
 * so a competitor listed higher up cannot take the rank.
 */
export function matchBusiness<T extends { title?: string; domain?: string }>(
	items: T[],
	business: RankQuery['business'],
): T | undefined {
	const host = normalizeHost(business.host)
	if (host) {
		const byDomain = items.find((item) => normalizeHost(item.domain) === host)
		if (byDomain) return byDomain
	}
	const name = normalizeBusinessName(business.name)
	if ([...name].length < MIN_BUSINESS_NAME_MATCH_LENGTH) return undefined
	const titled = items.map((item) => ({
		item,
		title: normalizeBusinessName(item.title ?? ''),
	}))
	return (
		titled.find((entry) => entry.title === name)?.item ??
		titled.find((entry) => ` ${entry.title} `.includes(` ${name} `))?.item
	)
}

let providerOverride: LocalRankProvider | null | undefined

/** Tests set the provider; `undefined` restores the default. */
export function setRankProvider(
	provider: LocalRankProvider | null | undefined,
) {
	providerOverride = provider
}

export function rankProvider(): LocalRankProvider | null {
	if (providerOverride !== undefined) return providerOverride
	const login = readLiveEnv('SEO_RANK_API_LOGIN')
	const password = readLiveEnv('SEO_RANK_API_PASSWORD')
	if (login && password) return dataForSeoProvider(login, password)
	// No vendor keys: the mock on a local deployment, nothing in production.
	return isLocalUrl(readLiveEnv('BASE_URL')) ? mockRankProvider : null
}

export async function monthlyBudget(organizationId: string): Promise<number> {
	const value = await getFeatureFlag(RANK_BUDGET_FLAG, { organizationId })
	if (value === null || value === undefined || value === '') {
		return DEFAULT_MONTHLY_CHECK_BUDGET
	}
	const n = typeof value === 'number' ? value : Number(value)
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MONTHLY_CHECK_BUDGET
}

export type KeywordError =
	| 'keyword_too_short'
	| 'keyword_too_long'
	| 'keyword_exists'
	| 'too_many_keywords'
	| 'keyword_not_found'
	| 'invalid_page'

async function activeKeywords(organizationId: string) {
	return db
		.select({
			id: SeoKeyword.id,
			phrase: SeoKeyword.phrase,
			isPrimary: SeoKeyword.isPrimary,
		})
		.from(SeoKeyword)
		.where(
			and(
				eq(SeoKeyword.organizationId, organizationId),
				isNull(SeoKeyword.deletedAt),
			),
		)
		.orderBy(asc(SeoKeyword.createdAt))
}

/**
 * A page hint the organization may use: `home`, or one of its own website
 * pages. Null when the value is malformed or names another organization's (or
 * a deleted) page.
 */
async function resolvePageRef(
	organizationId: string,
	value: string,
): Promise<string | null> {
	const parsed = parseKeywordPageRef(value)
	if (!parsed) return null
	if (parsed.kind === 'page') {
		const [page] = await db
			.select({ id: WebsitePage.id })
			.from(WebsitePage)
			.where(
				and(
					eq(WebsitePage.id, parsed.id),
					eq(WebsitePage.organizationId, organizationId),
				),
			)
			.limit(1)
		if (!page) return null
	}
	return formatKeywordPageRef(parsed)
}

/**
 * Adds a keyword. The cap of `MAX_KEYWORDS_PER_ORGANIZATION` and "the first
 * keyword is the primary" are decided inside the insert itself, so two tabs
 * adding at once can neither pass the cap nor both (or neither) be primary.
 */
export async function addKeyword(input: {
	organizationId: string
	phrase: string
	pageRef?: string | null
	isPrimary?: boolean
}): Promise<{ ok: true; id: string } | { ok: false; error: KeywordError }> {
	const pageRef = input.pageRef
		? await resolvePageRef(input.organizationId, input.pageRef)
		: null
	if (input.pageRef && !pageRef) return { ok: false, error: 'invalid_page' }
	const existing = await activeKeywords(input.organizationId)
	const valid = validateKeyword(
		input.phrase,
		existing.map((row) => row.phrase),
	)
	if (!valid.ok) return valid
	const id = createId()
	const organizationId = input.organizationId
	const explicitPrimary = input.isPrimary === true ? 1 : 0
	const live = sql`"organizationId" = ${organizationId} AND "deletedAt" IS NULL`
	try {
		const [inserted] = await db.batch([
			db
				.insert(SeoKeyword)
				.select(
					sql`SELECT ${id}, ${organizationId}, ${valid.phrase}, ${keywordLocale(valid.phrase)},
						CASE WHEN ${explicitPrimary} = 1 OR NOT EXISTS (
							SELECT 1 FROM "SeoKeyword" WHERE ${live} AND "isPrimary" = 1
						) THEN 1 ELSE 0 END,
						${pageRef}, ${Date.now()}, NULL
					WHERE (SELECT count(*) FROM "SeoKeyword" WHERE ${live}) < ${MAX_KEYWORDS_PER_ORGANIZATION}`,
				)
				.returning({ id: SeoKeyword.id }),
			// A new primary takes the role from the others, in the same batch.
			db
				.update(SeoKeyword)
				.set({ isPrimary: false })
				.where(
					and(
						eq(SeoKeyword.organizationId, organizationId),
						sql`${SeoKeyword.id} <> ${id}`,
						sql`EXISTS (SELECT 1 FROM "SeoKeyword" WHERE "id" = ${id} AND "isPrimary" = 1)`,
					),
				),
		])
		if (!inserted.length) return { ok: false, error: 'too_many_keywords' }
	} catch (error) {
		// Two tabs adding the same phrase: the unique index is the last word.
		if (String(error).includes('UNIQUE'))
			return { ok: false, error: 'keyword_exists' }
		throw error
	}
	return { ok: true, id }
}

async function findKeyword(organizationId: string, keywordId: string) {
	const [row] = await db
		.select({ id: SeoKeyword.id, isPrimary: SeoKeyword.isPrimary })
		.from(SeoKeyword)
		.where(
			and(
				eq(SeoKeyword.id, keywordId),
				eq(SeoKeyword.organizationId, organizationId),
				isNull(SeoKeyword.deletedAt),
			),
		)
		.limit(1)
	return row ?? null
}

/**
 * Exactly one primary keyword per organization. One statement: the chosen
 * keyword is the only primary, and nothing changes when it was removed in the
 * meantime.
 */
export async function setPrimaryKeyword(
	organizationId: string,
	keywordId: string,
) {
	const updated = await db
		.update(SeoKeyword)
		.set({ isPrimary: sql`(${SeoKeyword.id} = ${keywordId})` })
		.where(
			and(
				eq(SeoKeyword.organizationId, organizationId),
				isNull(SeoKeyword.deletedAt),
				sql`EXISTS (SELECT 1 FROM "SeoKeyword" WHERE "id" = ${keywordId} AND "organizationId" = ${organizationId} AND "deletedAt" IS NULL)`,
			),
		)
		.returning({ id: SeoKeyword.id })
	if (!updated.length)
		return { ok: false as const, error: 'keyword_not_found' as const }
	return { ok: true as const }
}

export async function setKeywordPage(
	organizationId: string,
	keywordId: string,
	pageRef: string | null,
) {
	const keyword = await findKeyword(organizationId, keywordId)
	if (!keyword)
		return { ok: false as const, error: 'keyword_not_found' as const }
	const resolved = pageRef
		? await resolvePageRef(organizationId, pageRef)
		: null
	if (pageRef && !resolved)
		return { ok: false as const, error: 'invalid_page' as const }
	const updated = await db
		.update(SeoKeyword)
		.set({ pageRef: resolved })
		.where(
			and(
				eq(SeoKeyword.id, keywordId),
				eq(SeoKeyword.organizationId, organizationId),
				isNull(SeoKeyword.deletedAt),
			),
		)
		.returning({ id: SeoKeyword.id })
	if (!updated.length)
		return { ok: false as const, error: 'keyword_not_found' as const }
	return { ok: true as const }
}

/**
 * Removes a keyword from the list; its history is kept for 90 days. A
 * removed primary hands the role to the oldest remaining keyword, in the same
 * batch, so the organization is never left without a primary.
 */
export async function removeKeyword(
	organizationId: string,
	keywordId: string,
	now = new Date(),
) {
	const live = sql`"organizationId" = ${organizationId} AND "deletedAt" IS NULL`
	const [removed] = await db.batch([
		db
			.update(SeoKeyword)
			.set({ deletedAt: now, isPrimary: false })
			.where(
				and(
					eq(SeoKeyword.id, keywordId),
					eq(SeoKeyword.organizationId, organizationId),
					isNull(SeoKeyword.deletedAt),
				),
			)
			.returning({ id: SeoKeyword.id }),
		db
			.update(SeoKeyword)
			.set({ isPrimary: true })
			.where(
				and(
					sql`${SeoKeyword.id} = (SELECT "id" FROM "SeoKeyword" WHERE ${live} ORDER BY "createdAt", "id" LIMIT 1)`,
					sql`NOT EXISTS (SELECT 1 FROM "SeoKeyword" WHERE ${live} AND "isPrimary" = 1)`,
				),
			),
	])
	if (!removed.length)
		return { ok: false as const, error: 'keyword_not_found' as const }
	return { ok: true as const }
}

/** The organization's search center and business name override, or null. */
export async function loadRankSettings(organizationId: string) {
	const [row] = await db
		.select({
			latitude: SeoRankSettings.latitude,
			longitude: SeoRankSettings.longitude,
			businessName: SeoRankSettings.businessName,
		})
		.from(SeoRankSettings)
		.where(eq(SeoRankSettings.organizationId, organizationId))
		.limit(1)
	return row ?? null
}

export type SearchCenterError = 'invalid_center' | 'business_name_too_long'

/** Saves where checks search from; the business name is optional. */
export async function saveSearchCenter(input: {
	organizationId: string
	latitude: unknown
	longitude: unknown
	businessName?: string | null
	now?: Date
}): Promise<{ ok: true } | { ok: false; error: SearchCenterError }> {
	const center = parseSearchCenter(input.latitude, input.longitude)
	if (!center) return { ok: false, error: 'invalid_center' }
	const businessName = input.businessName?.replace(/\s+/g, ' ').trim() || null
	if (businessName && [...businessName].length > BUSINESS_NAME_MAX_LENGTH) {
		return { ok: false, error: 'business_name_too_long' }
	}
	const updatedAt = input.now ?? new Date()
	await db
		.insert(SeoRankSettings)
		.values({
			organizationId: input.organizationId,
			latitude: center.lat,
			longitude: center.lng,
			businessName,
			updatedAt,
		})
		.onConflictDoUpdate({
			target: SeoRankSettings.organizationId,
			set: {
				latitude: center.lat,
				longitude: center.lng,
				businessName,
				updatedAt,
			},
		})
	return { ok: true }
}

type CheckOutcome =
	| 'checked'
	| 'skipped_budget'
	| 'skipped_no_center'
	| 'skipped_provider'
	| 'failed'
	/** Due, but this run's `MAX_CHECKS_PER_RUN` was used up: next run. */
	| 'deferred'
	/** Another run holds the keyword (a fresh `running` check). */
	| 'in_progress'

function emptyOutcome(): Record<CheckOutcome, number> {
	return {
		checked: 0,
		skipped_budget: 0,
		skipped_no_center: 0,
		skipped_provider: 0,
		failed: 0,
		deferred: 0,
		in_progress: 0,
	}
}

async function recordCheck(values: typeof SeoRankCheck.$inferInsert) {
	await db.insert(SeoRankCheck).values(values)
}

/**
 * A skip repeats daily until its cause is fixed; instead of a new history row
 * each day, the latest row is moved forward when it is the same skip.
 */
async function recordSkip(
	values: typeof SeoRankCheck.$inferInsert & { reason: string },
) {
	const [latest] = await db
		.select({
			id: SeoRankCheck.id,
			status: SeoRankCheck.status,
			reason: SeoRankCheck.reason,
		})
		.from(SeoRankCheck)
		.where(eq(SeoRankCheck.keywordId, values.keywordId))
		.orderBy(desc(SeoRankCheck.checkedAt), desc(sql`rowid`))
		.limit(1)
	if (latest?.status === 'skipped' && latest.reason === values.reason) {
		await db
			.update(SeoRankCheck)
			.set({ checkedAt: values.checkedAt })
			.where(eq(SeoRankCheck.id, latest.id))
		return
	}
	await recordCheck({ ...values, status: 'skipped' })
}

async function bumpSkipped(organizationId: string, month: string) {
	await db
		.insert(SeoUsage)
		.values({ organizationId, month, checks: 0, skipped: 1 })
		.onConflictDoUpdate({
			target: [SeoUsage.organizationId, SeoUsage.month],
			set: { skipped: sql`${SeoUsage.skipped} + 1` },
		})
}

/**
 * Takes one unit of this month's budget, or nothing when it is used up. A
 * single conditional upsert, so two runs can never both take the last unit.
 * The unit stays taken even when the provider call then fails: the vendor
 * calls were made.
 */
export async function claimBudget(
	organizationId: string,
	month: string,
	budget: number,
): Promise<boolean> {
	if (budget <= 0) return false
	const claimed = await db
		.insert(SeoUsage)
		.values({ organizationId, month, checks: 1, skipped: 0 })
		.onConflictDoUpdate({
			target: [SeoUsage.organizationId, SeoUsage.month],
			set: { checks: sql`${SeoUsage.checks} + 1` },
			setWhere: sql`${SeoUsage.checks} < ${budget}`,
		})
		.returning({ checks: SeoUsage.checks })
	return claimed.length > 0
}

/**
 * Claims a keyword for this run: inserts a `running` check unless the keyword
 * had a completed check within the week or another run holds a fresh
 * `running` claim. Returns the claim's id, or null.
 */
async function claimKeyword(
	base: {
		organizationId: string
		keywordId: string
		checkedAt: Date
		gridSize: number
		spacingMeters: number
	},
	now: Date,
): Promise<string | null> {
	const id = createId()
	const notDueAfter = now.getTime() - RANK_CHECK_DUE_AFTER_MS
	const leaseAfter = now.getTime() - RUNNING_CHECK_LEASE_MS
	const claimed = await db
		.insert(SeoRankCheck)
		.select(
			sql`SELECT ${id}, ${base.organizationId}, ${base.keywordId}, ${base.checkedAt.getTime()},
				'running', NULL, ${base.gridSize}, ${base.spacingMeters}, NULL, '[]'
			WHERE NOT EXISTS (
				SELECT 1 FROM "SeoRankCheck"
				WHERE "keywordId" = ${base.keywordId}
					AND (("status" = 'ok' AND "checkedAt" > ${notDueAfter})
						OR ("status" = 'running' AND "checkedAt" > ${leaseAfter}))
			)`,
		)
		.returning({ id: SeoRankCheck.id })
	return claimed[0]?.id ?? null
}

export type RankOrganization = {
	id: string
	name: string
	customDomain: string | null
	customDomainStatus: string | null
}

/** The published site's host when its custom domain is live, else null. */
function businessHost(organization: RankOrganization): string | null {
	return organization.customDomain &&
		organization.customDomainStatus === 'active'
		? normalizeHost(organization.customDomain)
		: null
}

/** How many paid checks a run may still make; shared across organizations. */
export type CheckAllowance = { remaining: number }

/**
 * Checks one organization's due keywords (never checked, or a week since the
 * last completed check), within its monthly budget and the run's allowance.
 */
export async function runOrganizationRankChecks(
	organization: RankOrganization,
	now = new Date(),
	allowance: CheckAllowance = { remaining: MAX_CHECKS_PER_RUN },
): Promise<Record<CheckOutcome, number>> {
	const outcome = emptyOutcome()
	const [keywords, lastChecks, settings] = await Promise.all([
		db
			.select({
				id: SeoKeyword.id,
				phrase: SeoKeyword.phrase,
				locale: SeoKeyword.locale,
			})
			.from(SeoKeyword)
			.where(
				and(
					eq(SeoKeyword.organizationId, organization.id),
					isNull(SeoKeyword.deletedAt),
				),
			)
			.orderBy(desc(SeoKeyword.isPrimary), asc(SeoKeyword.createdAt)),
		db
			.select({
				keywordId: SeoRankCheck.keywordId,
				lastCheckedAt: sql<number | null>`max(${SeoRankCheck.checkedAt})`,
			})
			.from(SeoRankCheck)
			// Only a completed check starts the week: a skip (no center, no
			// provider, no budget) or a failure is retried the next day.
			.where(
				and(
					eq(SeoRankCheck.organizationId, organization.id),
					eq(SeoRankCheck.status, 'ok'),
				),
			)
			.groupBy(SeoRankCheck.keywordId),
		loadRankSettings(organization.id),
	])
	const lastCheckedAt = new Map(
		lastChecks.map((row) => [row.keywordId, row.lastCheckedAt]),
	)
	const center = settings
		? parseSearchCenter(settings.latitude, settings.longitude)
		: null
	const business = {
		name: settings?.businessName || organization.name,
		host: businessHost(organization),
	}
	const month = budgetMonth(now)
	const budget = await monthlyBudget(organization.id)
	const provider = rankProvider()
	for (const keyword of keywords) {
		const lastAt = lastCheckedAt.get(keyword.id)
		const last = lastAt ? new Date(Number(lastAt)) : null
		if (!isKeywordDue(last, now)) continue
		const base = {
			organizationId: organization.id,
			keywordId: keyword.id,
			checkedAt: now,
			gridSize: DEFAULT_GRID_SIZE,
			spacingMeters: DEFAULT_GRID_SPACING_METERS,
		}
		if (!center) {
			await recordSkip({ ...base, reason: 'no_search_center' })
			outcome.skipped_no_center++
			continue
		}
		if (!provider) {
			await recordSkip({ ...base, reason: 'provider_not_configured' })
			outcome.skipped_provider++
			continue
		}
		if (allowance.remaining <= 0) {
			// Still due: the next daily run picks it up.
			outcome.deferred++
			continue
		}
		const claimId = await claimKeyword(base, now)
		if (!claimId) {
			outcome.in_progress++
			continue
		}
		if (!(await claimBudget(organization.id, month, budget))) {
			// Reported on the screen and in the job's answer; not charged.
			await db.delete(SeoRankCheck).where(eq(SeoRankCheck.id, claimId))
			await recordSkip({ ...base, reason: 'budget_exhausted' })
			await bumpSkipped(organization.id, month)
			outcome.skipped_budget++
			continue
		}
		allowance.remaining--
		const grid = buildRankGrid(center)
		let ranks: Array<number | null>
		try {
			ranks = await provider.checkGrid({
				keyword: keyword.phrase,
				locale: keyword.locale === 'ar' ? 'ar' : 'en',
				points: grid,
				business,
			})
		} catch (error) {
			const reason = providerFailureReason(error)
			// Ids, the error class and the status only: never the request,
			// which carries the provider credentials.
			console.error('seo rank check failed', {
				organizationId: organization.id,
				keywordId: keyword.id,
				provider: provider.name,
				reason,
				errorClass: error instanceof Error ? error.name : typeof error,
				status: error instanceof RankProviderError ? error.status : null,
			})
			await db
				.update(SeoRankCheck)
				.set({ status: 'failed', reason })
				.where(eq(SeoRankCheck.id, claimId))
			outcome.failed++
			continue
		}
		// Outside the provider's error handling: a failure to store a completed
		// grid is a database error (the job answers 500 and the claim expires),
		// never a provider failure.
		const points: RankedPoint[] = grid.map((point, index) => ({
			...point,
			rank: cleanRank(ranks[index]),
		}))
		await db
			.update(SeoRankCheck)
			.set({
				status: 'ok',
				averageRank: averageRank(points),
				points: JSON.stringify(points),
			})
			.where(eq(SeoRankCheck.id, claimId))
		outcome.checked++
	}
	return outcome
}

/**
 * Retention, run by the daily job: keywords removed more than 90 days ago go
 * with their history; checks older than `RANK_CHECK_RETENTION_DAYS` go for
 * every keyword; and a `running` claim a day old (a run that died) goes too.
 */
export async function purgeRemovedKeywords(now = new Date()) {
	const removedBefore = new Date(
		now.getTime() - REMOVED_KEYWORD_RETENTION_DAYS * 86_400_000,
	)
	const checksBefore = new Date(
		now.getTime() - RANK_CHECK_RETENTION_DAYS * 86_400_000,
	)
	const runningBefore = new Date(now.getTime() - 86_400_000)
	await db.batch([
		db.delete(SeoKeyword).where(lt(SeoKeyword.deletedAt, removedBefore)),
		db.delete(SeoRankCheck).where(lt(SeoRankCheck.checkedAt, checksBefore)),
		db
			.delete(SeoRankCheck)
			.where(
				and(
					eq(SeoRankCheck.status, 'running'),
					lt(SeoRankCheck.checkedAt, runningBefore),
				),
			),
	])
}

/**
 * The daily job: every active organization with keywords and the flag on, at
 * most `MAX_CHECKS_PER_RUN` paid checks in all (`deferred` counts the rest).
 */
export async function runRankChecks(
	now = new Date(),
	maxChecks = MAX_CHECKS_PER_RUN,
) {
	const organizations = await db
		.selectDistinct({
			id: Organization.id,
			name: Organization.name,
			customDomain: Organization.customDomain,
			customDomainStatus: Organization.customDomainStatus,
		})
		.from(SeoKeyword)
		.innerJoin(Organization, eq(Organization.id, SeoKeyword.organizationId))
		.where(and(isNull(SeoKeyword.deletedAt), eq(Organization.active, true)))
	const totals = { organizations: 0, ...emptyOutcome() }
	const allowance: CheckAllowance = { remaining: maxChecks }
	for (const organization of organizations) {
		if (!(await isRankTrackingEnabled(organization.id))) continue
		totals.organizations++
		const outcome = await runOrganizationRankChecks(
			organization,
			now,
			allowance,
		)
		for (const key of Object.keys(outcome) as CheckOutcome[])
			totals[key] += outcome[key]
	}
	await purgeRemovedKeywords(now)
	return totals
}

/** Checks shown per keyword on the screen. */
export const KEYWORD_HISTORY_LIMIT = 26

/**
 * Keyword screen data: keywords with their recent checks (no grid), the grid
 * of the latest completed check, usage and settings. A `running` check older
 * than the lease (a run that died) is left out; a fresh one shows as in
 * progress.
 */
export async function loadKeywordScreen(
	organizationId: string,
	now = new Date(),
) {
	const [keywords, usage, budget, settings] = await Promise.all([
		db
			.select({
				id: SeoKeyword.id,
				phrase: SeoKeyword.phrase,
				locale: SeoKeyword.locale,
				isPrimary: SeoKeyword.isPrimary,
				pageRef: SeoKeyword.pageRef,
				createdAt: SeoKeyword.createdAt,
			})
			.from(SeoKeyword)
			.where(
				and(
					eq(SeoKeyword.organizationId, organizationId),
					isNull(SeoKeyword.deletedAt),
				),
			)
			.orderBy(desc(SeoKeyword.isPrimary), asc(SeoKeyword.createdAt))
			.limit(MAX_KEYWORDS_PER_ORGANIZATION),
		usedThisMonth(organizationId, budgetMonth(now)),
		monthlyBudget(organizationId),
		loadRankSettings(organizationId),
	])
	const staleBefore = new Date(now.getTime() - RUNNING_CHECK_LEASE_MS)
	const pageIds = keywords.flatMap((keyword) => {
		const ref = parseKeywordPageRef(keyword.pageRef)
		return ref?.kind === 'page' ? [ref.id] : []
	})
	const [pages, perKeyword] = await Promise.all([
		pageIds.length
			? db
					.select({ id: WebsitePage.id })
					.from(WebsitePage)
					.where(
						and(
							eq(WebsitePage.organizationId, organizationId),
							inArray(WebsitePage.id, pageIds),
						),
					)
			: Promise.resolve([]),
		Promise.all(
			keywords.map((keyword) =>
				Promise.all([
					db
						.select({
							id: SeoRankCheck.id,
							checkedAt: SeoRankCheck.checkedAt,
							status: SeoRankCheck.status,
							reason: SeoRankCheck.reason,
							averageRank: SeoRankCheck.averageRank,
							gridSize: SeoRankCheck.gridSize,
						})
						.from(SeoRankCheck)
						.where(
							and(
								eq(SeoRankCheck.keywordId, keyword.id),
								eq(SeoRankCheck.organizationId, organizationId),
								sql`NOT (${SeoRankCheck.status} = 'running' AND ${SeoRankCheck.checkedAt} < ${staleBefore.getTime()})`,
							),
						)
						.orderBy(desc(SeoRankCheck.checkedAt), desc(sql`rowid`))
						.limit(KEYWORD_HISTORY_LIMIT),
					db
						.select({
							id: SeoRankCheck.id,
							checkedAt: SeoRankCheck.checkedAt,
							averageRank: SeoRankCheck.averageRank,
							gridSize: SeoRankCheck.gridSize,
							points: SeoRankCheck.points,
						})
						.from(SeoRankCheck)
						.where(
							and(
								eq(SeoRankCheck.keywordId, keyword.id),
								eq(SeoRankCheck.organizationId, organizationId),
								eq(SeoRankCheck.status, 'ok'),
							),
						)
						.orderBy(desc(SeoRankCheck.checkedAt))
						.limit(1),
				]),
			),
		),
	])
	const existingPages = new Set(pages.map((page) => page.id))
	return {
		keywords: keywords.map((keyword, index) => {
			const [history, [latest]] = perKeyword[index]!
			const ref = parseKeywordPageRef(keyword.pageRef)
			// A hint to a page that was deleted since reads as no hint.
			const pageRef =
				ref && (ref.kind === 'home' || existingPages.has(ref.id))
					? formatKeywordPageRef(ref)
					: null
			return {
				...keyword,
				pageRef,
				createdAt: keyword.createdAt.toISOString(),
				history: history.map((check) => ({
					...check,
					checkedAt: check.checkedAt.toISOString(),
				})),
				latest: latest
					? {
							id: latest.id,
							checkedAt: latest.checkedAt.toISOString(),
							averageRank: latest.averageRank,
							gridSize: latest.gridSize,
							points: safePoints(latest.points),
						}
					: null,
			}
		}),
		usage: { used: usage, budget },
		settings,
	}
}

async function usedThisMonth(organizationId: string, month: string) {
	const [row] = await db
		.select({ checks: SeoUsage.checks })
		.from(SeoUsage)
		.where(
			and(
				eq(SeoUsage.organizationId, organizationId),
				eq(SeoUsage.month, month),
			),
		)
		.limit(1)
	return row?.checks ?? 0
}

function safePoints(value: string): RankedPoint[] {
	try {
		const parsed: unknown = JSON.parse(value)
		return Array.isArray(parsed) ? (parsed as RankedPoint[]) : []
	} catch {
		return []
	}
}
