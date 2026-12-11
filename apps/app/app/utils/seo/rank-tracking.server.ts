/**
 * Search keywords and weekly local rank checks (flag `seo.rank_tracking`,
 * default off). For each keyword a check asks a local-rank provider where the
 * business shows up in Google's map results at each point of a grid around
 * the organization's search center (5 by 5 points, 1 km apart), and stores
 * the grid and its average. The search center is set on Website, SEO,
 * Keywords (`SeoRankSettings`); without one, checks are skipped as
 * `no_search_center`. Checks are paid calls: each organization has a monthly
 * budget, and a check over it is skipped and recorded as such.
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
	parseKeywordPageRef,
	parseSearchCenter,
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
	isNull,
	lt,
	Organization,
	SeoKeyword,
	SeoRankCheck,
	SeoRankSettings,
	SeoUsage,
	sql,
} from '@repo/database'
import { isLocalUrl } from '@repo/security/local-host'
import { readLiveEnv } from '#app/utils/env.server.ts'

export const RANK_TRACKING_FLAG = 'seo.rank_tracking'
/** Optional per-organization override of the monthly budget (a number). */
export const RANK_BUDGET_FLAG = 'seo.rank_budget'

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

/** DataForSEO Google Maps SERP, one live task per grid point. */
export function dataForSeoProvider(
	login: string,
	password: string,
	fetchImpl: typeof fetch = fetch,
): LocalRankProvider {
	const auth = `Basic ${btoa(`${login}:${password}`)}`
	return {
		name: 'dataforseo',
		async checkGrid(query) {
			const ranks: Array<number | null> = []
			for (const point of query.points) {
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
				if (!response.ok) throw new Error(`rank_provider_${response.status}`)
				const data = (await response.json()) as {
					status_code?: number
					tasks?: Array<{
						status_code?: number
						result?: Array<{
							items?: Array<{
								rank_group?: number
								title?: string
								domain?: string
							}>
						}>
					}>
				}
				// DataForSEO answers 200 with an error code (bad credentials, no
				// money, a refused task); only 20000 is a result, and anything
				// else must fail the check rather than read as "not ranking".
				const task = data.tasks?.[0]
				if (data.status_code !== 20000 || task?.status_code !== 20000) {
					throw new Error(
						`rank_provider_${task?.status_code ?? data.status_code ?? 'unknown'}`,
					)
				}
				const items = task.result?.[0]?.items ?? []
				ranks.push(cleanRank(matchBusiness(items, query.business)?.rank_group))
			}
			return ranks
		},
	}
}

/**
 * The business's own listing: the live domain wins over a title that merely
 * contains the name, so a competitor called "<name> Plus" listed higher up
 * cannot take the rank.
 */
export function matchBusiness<T extends { title?: string; domain?: string }>(
	items: T[],
	business: RankQuery['business'],
): T | undefined {
	const host = business.host?.replace(/^www\./, '') ?? null
	if (host) {
		const byDomain = items.find(
			(item) => item.domain?.replace(/^www\./, '').toLowerCase() === host,
		)
		if (byDomain) return byDomain
	}
	const name = business.name.trim().toLowerCase()
	if (!name) return undefined
	return (
		items.find((item) => item.title?.trim().toLowerCase() === name) ??
		items.find((item) => item.title?.toLowerCase().includes(name))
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

/** Adds a keyword; the organization's first one is its primary. */
export async function addKeyword(input: {
	organizationId: string
	phrase: string
	pageRef?: string | null
	isPrimary?: boolean
}): Promise<{ ok: true; id: string } | { ok: false; error: KeywordError }> {
	const pageRef = input.pageRef ? parseKeywordPageRef(input.pageRef) : null
	if (input.pageRef && !pageRef) return { ok: false, error: 'invalid_page' }
	const existing = await activeKeywords(input.organizationId)
	const valid = validateKeyword(
		input.phrase,
		existing.map((row) => row.phrase),
	)
	if (!valid.ok) return valid
	const primary = existing.length === 0 || input.isPrimary === true
	const statements = []
	if (primary && existing.length) {
		statements.push(
			db
				.update(SeoKeyword)
				.set({ isPrimary: false })
				.where(eq(SeoKeyword.organizationId, input.organizationId)),
		)
	}
	const id = createId()
	statements.push(
		db.insert(SeoKeyword).values({
			id,
			organizationId: input.organizationId,
			phrase: valid.phrase,
			locale: keywordLocale(valid.phrase),
			isPrimary: primary,
			pageRef: pageRef ? formatKeywordPageRef(pageRef) : null,
		}),
	)
	try {
		const [first, ...rest] = statements
		await db.batch([first!, ...rest])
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

/** Exactly one primary keyword per organization. */
export async function setPrimaryKeyword(
	organizationId: string,
	keywordId: string,
) {
	const keyword = await findKeyword(organizationId, keywordId)
	if (!keyword)
		return { ok: false as const, error: 'keyword_not_found' as const }
	await db.batch([
		db
			.update(SeoKeyword)
			.set({ isPrimary: false })
			.where(eq(SeoKeyword.organizationId, organizationId)),
		db
			.update(SeoKeyword)
			.set({ isPrimary: true })
			.where(
				and(
					eq(SeoKeyword.id, keywordId),
					eq(SeoKeyword.organizationId, organizationId),
				),
			),
	])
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
	const parsed = pageRef ? parseKeywordPageRef(pageRef) : null
	if (pageRef && !parsed)
		return { ok: false as const, error: 'invalid_page' as const }
	await db
		.update(SeoKeyword)
		.set({ pageRef: parsed ? formatKeywordPageRef(parsed) : null })
		.where(
			and(
				eq(SeoKeyword.id, keywordId),
				eq(SeoKeyword.organizationId, organizationId),
			),
		)
	return { ok: true as const }
}

/**
 * Removes a keyword from the list; its history is kept for 90 days. A
 * removed primary hands the role to the oldest remaining keyword.
 */
export async function removeKeyword(
	organizationId: string,
	keywordId: string,
	now = new Date(),
) {
	const keyword = await findKeyword(organizationId, keywordId)
	if (!keyword)
		return { ok: false as const, error: 'keyword_not_found' as const }
	await db
		.update(SeoKeyword)
		.set({ deletedAt: now, isPrimary: false })
		.where(
			and(
				eq(SeoKeyword.id, keywordId),
				eq(SeoKeyword.organizationId, organizationId),
			),
		)
	if (keyword.isPrimary) {
		const [next] = await activeKeywords(organizationId)
		if (next) {
			await db
				.update(SeoKeyword)
				.set({ isPrimary: true })
				.where(eq(SeoKeyword.id, next.id))
		}
	}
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

function emptyOutcome(): Record<CheckOutcome, number> {
	return {
		checked: 0,
		skipped_budget: 0,
		skipped_no_center: 0,
		skipped_provider: 0,
		failed: 0,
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

async function bumpUsage(
	organizationId: string,
	month: string,
	field: 'checks' | 'skipped',
) {
	await db
		.insert(SeoUsage)
		.values({
			organizationId,
			month,
			checks: field === 'checks' ? 1 : 0,
			skipped: field === 'skipped' ? 1 : 0,
		})
		.onConflictDoUpdate({
			target: [SeoUsage.organizationId, SeoUsage.month],
			set:
				field === 'checks'
					? { checks: sql`${SeoUsage.checks} + 1` }
					: { skipped: sql`${SeoUsage.skipped} + 1` },
		})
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
		? organization.customDomain.toLowerCase()
		: null
}

/**
 * Checks one organization's due keywords (never checked, or a week since the
 * last check), within its monthly budget.
 */
export async function runOrganizationRankChecks(
	organization: RankOrganization,
	now = new Date(),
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
	let used = await usedThisMonth(organization.id, month)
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
		if (used >= budget) {
			// Reported on the screen and in the job's answer; not charged.
			await recordSkip({ ...base, reason: 'budget_exhausted' })
			await bumpUsage(organization.id, month, 'skipped')
			outcome.skipped_budget++
			continue
		}
		if (!provider) {
			await recordSkip({ ...base, reason: 'provider_not_configured' })
			outcome.skipped_provider++
			continue
		}
		const grid = buildRankGrid(center)
		try {
			const ranks = await provider.checkGrid({
				keyword: keyword.phrase,
				locale: keyword.locale === 'ar' ? 'ar' : 'en',
				points: grid,
				business,
			})
			const points: RankedPoint[] = grid.map((point, index) => ({
				...point,
				rank: cleanRank(ranks[index]),
			}))
			await recordCheck({
				...base,
				status: 'ok',
				averageRank: averageRank(points),
				points: JSON.stringify(points),
			})
			await bumpUsage(organization.id, month, 'checks')
			used++
			outcome.checked++
		} catch {
			await recordCheck({ ...base, status: 'failed', reason: 'provider_error' })
			outcome.failed++
		}
	}
	return outcome
}

/** Drops keywords removed more than 90 days ago, with their history. */
export async function purgeRemovedKeywords(now = new Date()) {
	const cutoff = new Date(
		now.getTime() - REMOVED_KEYWORD_RETENTION_DAYS * 86_400_000,
	)
	await db.delete(SeoKeyword).where(lt(SeoKeyword.deletedAt, cutoff))
}

/** The daily job: every active organization with keywords and the flag on. */
export async function runRankChecks(now = new Date()) {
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
	for (const organization of organizations) {
		if (!(await isRankTrackingEnabled(organization.id))) continue
		totals.organizations++
		const outcome = await runOrganizationRankChecks(organization, now)
		for (const key of Object.keys(outcome) as CheckOutcome[])
			totals[key] += outcome[key]
	}
	await purgeRemovedKeywords(now)
	return totals
}

/** Keyword screen data: keywords with their check history, usage, settings. */
export async function loadKeywordScreen(
	organizationId: string,
	now = new Date(),
) {
	const [keywords, checks, usage, budget, settings] = await Promise.all([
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
			.orderBy(desc(SeoKeyword.isPrimary), asc(SeoKeyword.createdAt)),
		db
			.select({
				id: SeoRankCheck.id,
				keywordId: SeoRankCheck.keywordId,
				checkedAt: SeoRankCheck.checkedAt,
				status: SeoRankCheck.status,
				reason: SeoRankCheck.reason,
				averageRank: SeoRankCheck.averageRank,
				points: SeoRankCheck.points,
				gridSize: SeoRankCheck.gridSize,
			})
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, organizationId))
			.orderBy(desc(SeoRankCheck.checkedAt))
			.limit(500),
		usedThisMonth(organizationId, budgetMonth(now)),
		monthlyBudget(organizationId),
		loadRankSettings(organizationId),
	])
	return {
		keywords: keywords.map((keyword) => {
			const history = checks
				.filter((check) => check.keywordId === keyword.id)
				.slice(0, 26)
				.map((check) => ({
					id: check.id,
					checkedAt: check.checkedAt.toISOString(),
					status: check.status,
					reason: check.reason,
					averageRank: check.averageRank,
					gridSize: check.gridSize,
					points: safePoints(check.points),
				}))
			return { ...keyword, createdAt: keyword.createdAt.toISOString(), history }
		}),
		usage: { used: usage, budget },
		settings,
	}
}

function safePoints(value: string): RankedPoint[] {
	try {
		const parsed: unknown = JSON.parse(value)
		return Array.isArray(parsed) ? (parsed as RankedPoint[]) : []
	} catch {
		return []
	}
}
