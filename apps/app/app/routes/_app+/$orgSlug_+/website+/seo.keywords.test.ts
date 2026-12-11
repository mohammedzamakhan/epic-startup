/**
 * Website, SEO, Keywords: ten keywords per organization, one primary,
 * duplicates refused; the search center checks run from; the weekly rank
 * check stores a grid and its average, skips (and reports) checks over the
 * monthly budget or without a search center, and the screen shows the
 * history. Removed keywords are purged after 90 days. The rank provider is a
 * test double.
 */
import {
	and,
	db,
	eq,
	SeoKeyword,
	SeoRankCheck,
	SeoRankSettings,
	SeoUsage,
	WebsitePage,
} from '@repo/database'
import { RouterContextProvider } from 'react-router'
import { ENV } from 'varlock/env'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { action as jobAction } from '#app/routes/resources+/jobs.seo-rank-check.ts'
import {
	dataForSeoProvider,
	matchBusiness,
	purgeRemovedKeywords,
	type RankQuery,
	removeKeyword,
	runOrganizationRankChecks,
	setRankProvider,
} from '#app/utils/seo/rank-tracking.server.ts'
import {
	callAction,
	callLoader,
	setOrgFlag,
	setupSeoOrganization,
} from '#tests/seo-utils.ts'
import { loader as seoLoader } from './seo._index.tsx'
import { action, loader } from './seo.keywords.tsx'

afterEach(() => setRankProvider(undefined))

type Ctx = Awaited<ReturnType<typeof setupSeoOrganization>>

async function setup(
	options: {
		center?: boolean
		flag?: boolean
		role?: 'admin' | 'member' | 'viewer'
	} = {},
) {
	const ctx = await setupSeoOrganization(options.role ?? 'admin')
	if (options.flag !== false) {
		await setOrgFlag(ctx.organization.id, 'seo.rank_tracking', true)
	}
	if (options.center !== false) {
		await db.insert(SeoRankSettings).values({
			organizationId: ctx.organization.id,
			latitude: 24.7,
			longitude: 46.68,
		})
	}
	return ctx
}

const url = (slug: string) =>
	`http://localhost:3000/${slug}/website/seo/keywords`

function post(ctx: Ctx, fields: Record<string, string>) {
	return callAction(action, {
		url: url(ctx.organization.slug),
		cookie: ctx.cookie,
		params: { orgSlug: ctx.organization.slug },
		fields,
	})
}

const add = (ctx: Ctx, phrase: string, extra: Record<string, string> = {}) =>
	post(ctx, { intent: 'add-keyword', phrase, ...extra })

async function load(ctx: Ctx) {
	return (await callLoader(loader, {
		url: url(ctx.organization.slug),
		cookie: ctx.cookie,
		params: { orgSlug: ctx.organization.slug },
	})) as Awaited<ReturnType<typeof loader>>
}

async function keywords(organizationId: string) {
	return db
		.select()
		.from(SeoKeyword)
		.where(eq(SeoKeyword.organizationId, organizationId))
}

function organizationOf(ctx: Ctx) {
	return {
		id: ctx.organization.id,
		name: 'Acme Plumbing',
		customDomain: null,
		customDomainStatus: null,
	}
}

describe('keywords', () => {
	it('takes up to ten per organization, the first primary, and refuses duplicates', async () => {
		const ctx = await setup()
		expect((await add(ctx, 'Plumber Near Me')).status).toBe(200)
		const duplicate = await add(ctx, 'plumber   near me')
		expect(duplicate.status).toBe(400)
		expect(await duplicate.json()).toMatchObject({ error: 'keyword_exists' })
		for (let i = 1; i < 10; i++) {
			expect((await add(ctx, `keyword number ${i}`)).status).toBe(200)
		}
		const eleventh = await add(ctx, 'one too many')
		expect(eleventh.status).toBe(400)
		expect(await eleventh.json()).toMatchObject({ error: 'too_many_keywords' })

		const rows = await keywords(ctx.organization.id)
		expect(rows).toHaveLength(10)
		expect(
			rows.filter((row) => row.isPrimary).map((row) => row.phrase),
		).toEqual(['plumber near me'])

		// A removed keyword frees its slot and its phrase.
		await removeKeyword(ctx.organization.id, rows[3]!.id)
		expect((await add(ctx, rows[3]!.phrase)).status).toBe(200)
	})

	it('keeps exactly one primary and links a keyword to a website page only', async () => {
		const ctx = await setup()
		await add(ctx, 'emergency plumber')
		await add(ctx, 'سباك طوارئ')
		const [first, second] = (await keywords(ctx.organization.id)).sort(
			(a, b) => (a.createdAt < b.createdAt ? -1 : 1),
		)
		expect(second!.locale).toBe('ar')
		expect(
			(await post(ctx, { intent: 'set-primary', keywordId: second!.id }))
				.status,
		).toBe(200)
		const [page] = await db
			.insert(WebsitePage)
			.values({
				organizationId: ctx.organization.id,
				title: 'Services',
				slug: 'services',
				status: 'published',
			} as typeof WebsitePage.$inferInsert)
			.returning({ id: WebsitePage.id })
		expect(
			(
				await post(ctx, {
					intent: 'set-page',
					keywordId: second!.id,
					pageRef: `page:${page!.id}`,
				})
			).status,
		).toBe(200)
		const refused = await post(ctx, {
			intent: 'set-page',
			keywordId: second!.id,
			pageRef: 'location:abc',
		})
		expect(refused.status).toBe(400)
		expect(await refused.json()).toMatchObject({ error: 'invalid_page' })

		const rows = await keywords(ctx.organization.id)
		expect(rows.filter((row) => row.isPrimary).map((row) => row.id)).toEqual([
			second!.id,
		])
		expect(rows.find((row) => row.id === second!.id)!.pageRef).toBe(
			`page:${page!.id}`,
		)

		// Removing the primary hands the role to the oldest remaining keyword.
		await post(ctx, { intent: 'remove-keyword', keywordId: second!.id })
		const after = await keywords(ctx.organization.id)
		expect(after.filter((row) => row.isPrimary).map((row) => row.id)).toEqual([
			first!.id,
		])
		const data = await load(ctx)
		expect(data.keywords.map((k) => k.id)).toEqual([first!.id])
		expect(data.pageOptions).toEqual(
			expect.arrayContaining([
				{ value: 'home', label: '/' },
				{ value: `page:${page!.id}`, label: 'Services' },
			]),
		)
	})

	it('is a 404 while seo.rank_tracking is off, and the SEO page hides its link', async () => {
		const off = await setup({ flag: false })
		expect((await add(off, 'plumber near me')).status).toBe(404)
		const offLoad = (await callLoader(loader, {
			url: url(off.organization.slug),
			cookie: off.cookie,
			params: { orgSlug: off.organization.slug },
		})) as Response
		expect(offLoad.status).toBe(404)
		expect(await keywords(off.organization.id)).toHaveLength(0)

		const seoData = async (ctx: Ctx) =>
			(await callLoader(seoLoader, {
				url: `http://localhost:3000/${ctx.organization.slug}/website/seo`,
				cookie: ctx.cookie,
				params: { orgSlug: ctx.organization.slug },
			})) as Awaited<ReturnType<typeof seoLoader>>
		expect((await seoData(off)).features.rankTracking).toBe(false)
		expect((await seoData(await setup())).features.rankTracking).toBe(true)
	})

	it('needs the website permissions, and refuses another organization’s keyword', async () => {
		// The built-in viewer role has no website permissions.
		const viewer = await setup({ role: 'viewer' })
		const refused = (await load(viewer)) as unknown as Response
		expect(refused.status).toBe(403)
		expect((await add(viewer, 'plumber near me')).status).toBe(403)
		expect(await keywords(viewer.organization.id)).toHaveLength(0)

		const ctx = await setup()
		const other = await setup()
		await add(other, 'not mine')
		const [theirs] = await keywords(other.organization.id)
		for (const intent of ['set-primary', 'remove-keyword', 'set-page']) {
			const forged = await post(ctx, {
				intent,
				keywordId: theirs!.id,
				pageRef: 'home',
			})
			expect(forged.status).toBe(404)
		}
		const [after] = await keywords(other.organization.id)
		expect(after).toMatchObject({ deletedAt: null, pageRef: null })
	})
})

describe('search center', () => {
	it('saves a valid point and refuses out-of-range values', async () => {
		const ctx = await setup({ center: false })
		expect((await load(ctx)).settings).toBeNull()
		for (const [latitude, longitude] of [
			['91', '10'],
			['10', '-181'],
			['', '10'],
			['abc', '10'],
			['0', '0'],
		] as const) {
			const refused = await post(ctx, {
				intent: 'save-center',
				latitude,
				longitude,
			})
			expect(refused.status).toBe(400)
			expect(await refused.json()).toMatchObject({ error: 'invalid_center' })
		}
		expect(
			(
				await post(ctx, {
					intent: 'save-center',
					latitude: '40.7128',
					longitude: '-74.006',
					businessName: '  Acme   Plumbing ',
				})
			).status,
		).toBe(200)
		expect((await load(ctx)).settings).toEqual({
			latitude: 40.7128,
			longitude: -74.006,
			businessName: 'Acme Plumbing',
		})
		// Saving again updates the same row.
		await post(ctx, {
			intent: 'save-center',
			latitude: '41',
			longitude: '-73',
		})
		expect((await load(ctx)).settings).toEqual({
			latitude: 41,
			longitude: -73,
			businessName: null,
		})
	})

	it('skips checks without a search center and never calls the provider', async () => {
		const ctx = await setup({ center: false })
		await add(ctx, 'plumber near me')
		setRankProvider({
			name: 'test',
			checkGrid: async () => {
				throw new Error('must not be called')
			},
		})
		const outcome = await runOrganizationRankChecks(
			organizationOf(ctx),
			new Date('2026-11-02T03:00:00Z'),
		)
		expect(outcome).toMatchObject({ checked: 0, skipped_no_center: 1 })
		const checks = await db
			.select({ status: SeoRankCheck.status, reason: SeoRankCheck.reason })
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(checks).toEqual([{ status: 'skipped', reason: 'no_search_center' }])
		const data = await load(ctx)
		expect(data.keywords[0]!.history[0]).toMatchObject({
			reason: 'no_search_center',
		})
	})
})

describe('weekly rank check', () => {
	it('stores a grid of ranks around the center and an average, and the screen shows history', async () => {
		const ctx = await setup()
		await post(ctx, {
			intent: 'save-center',
			latitude: '24.7',
			longitude: '46.68',
			businessName: 'Acme on the map',
		})
		await add(ctx, 'plumber near me')
		const queries: RankQuery[] = []
		setRankProvider({
			name: 'test',
			async checkGrid(query) {
				queries.push(query)
				// Found at rank 2 in the middle, not in the top 20 elsewhere.
				return query.points.map((_, index) =>
					index === 12 ? 2 : index < 12 ? 5 : null,
				)
			},
		})
		const run = (at: string) =>
			runOrganizationRankChecks(organizationOf(ctx), new Date(at))
		expect(await run('2026-11-02T03:00:00Z')).toMatchObject({ checked: 1 })
		expect(queries[0]!.points).toHaveLength(25)
		expect(queries[0]!.points[12]).toEqual({ lat: 24.7, lng: 46.68 })
		expect(queries[0]!.locale).toBe('en')
		expect(queries[0]!.business).toEqual({
			name: 'Acme on the map',
			host: null,
		})
		// A day later it is not due; a week later it is.
		await run('2026-11-03T03:00:00Z')
		await run('2026-11-09T03:00:00Z')
		const checks = await db
			.select()
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(checks).toHaveLength(2)
		const points = JSON.parse(checks[0]!.points) as Array<{
			rank: number | null
		}>
		expect(points).toHaveLength(25)
		expect(points[12]!.rank).toBe(2)
		expect(points[24]!.rank).toBeNull()
		// 12 x 5 + 2 + 12 x 21 (not found) over 25 points.
		expect(checks[0]!.averageRank).toBe(12.6)

		const keyword = (await load(ctx)).keywords[0]!
		expect(keyword.history).toHaveLength(2)
		expect(keyword.history[0]).toMatchObject({
			status: 'ok',
			averageRank: 12.6,
			gridSize: 5,
		})
		expect(keyword.history[0]!.points).toHaveLength(25)
	})

	it('matches by organization name and live custom domain by default', async () => {
		const ctx = await setup()
		await add(ctx, 'plumber near me')
		const queries: RankQuery[] = []
		setRankProvider({
			name: 'test',
			async checkGrid(query) {
				queries.push(query)
				return query.points.map(() => 4)
			},
		})
		await runOrganizationRankChecks(
			{
				...organizationOf(ctx),
				customDomain: 'Acme.example',
				customDomainStatus: 'active',
			},
			new Date('2026-11-02T03:00:00Z'),
		)
		expect(queries[0]!.business).toEqual({
			name: 'Acme Plumbing',
			host: 'acme.example',
		})
	})

	it('skips and reports a check when the monthly budget is used up', async () => {
		const ctx = await setup()
		await setOrgFlag(ctx.organization.id, 'seo.rank_budget', 1)
		await add(ctx, 'plumber near me')
		await add(ctx, 'boiler repair')
		setRankProvider({
			name: 'test',
			checkGrid: async (q) => q.points.map(() => 3),
		})
		const outcome = await runOrganizationRankChecks(
			organizationOf(ctx),
			new Date('2026-11-02T03:00:00Z'),
		)
		expect(outcome).toMatchObject({ checked: 1, skipped_budget: 1 })
		const checks = await db
			.select({ status: SeoRankCheck.status, reason: SeoRankCheck.reason })
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(checks).toEqual(
			expect.arrayContaining([
				{ status: 'ok', reason: null },
				{ status: 'skipped', reason: 'budget_exhausted' },
			]),
		)
		const [usage] = await db
			.select()
			.from(SeoUsage)
			.where(
				and(
					eq(SeoUsage.organizationId, ctx.organization.id),
					eq(SeoUsage.month, '2026-11'),
				),
			)
		expect(usage).toMatchObject({ checks: 1, skipped: 1 })
		// The loader reads the current month; pin it to the month the job ran in.
		vi.useFakeTimers({
			toFake: ['Date'],
			now: new Date('2026-11-05T12:00:00Z'),
		})
		let data: Awaited<ReturnType<typeof loader>>
		try {
			data = await load(ctx)
		} finally {
			vi.useRealTimers()
		}
		expect(data.usage).toEqual({ used: 1, budget: 1 })
		expect(
			data.keywords.flatMap((k) => k.history.map((h) => h.reason)),
		).toContain('budget_exhausted')
	})

	it('purges keywords removed more than 90 days ago, with their history', async () => {
		const ctx = await setup()
		await add(ctx, 'old keyword')
		await add(ctx, 'recent keyword')
		await add(ctx, 'kept keyword')
		setRankProvider({
			name: 'test',
			checkGrid: async (q) => q.points.map(() => 1),
		})
		await runOrganizationRankChecks(
			organizationOf(ctx),
			new Date('2026-06-01T03:00:00Z'),
		)
		const rows = await keywords(ctx.organization.id)
		const byPhrase = (phrase: string) =>
			rows.find((row) => row.phrase === phrase)!
		await removeKeyword(
			ctx.organization.id,
			byPhrase('old keyword').id,
			new Date('2026-06-02T00:00:00Z'),
		)
		await removeKeyword(
			ctx.organization.id,
			byPhrase('recent keyword').id,
			new Date('2026-08-15T00:00:00Z'),
		)
		await purgeRemovedKeywords(new Date('2026-09-01T00:00:00Z'))
		const left = await keywords(ctx.organization.id)
		expect(left.map((row) => row.phrase).sort()).toEqual([
			'kept keyword',
			'recent keyword',
		])
		const history = await db
			.select({ keywordId: SeoRankCheck.keywordId })
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(history.map((row) => row.keywordId)).not.toContain(
			byPhrase('old keyword').id,
		)
		expect(history).toHaveLength(2)
	})

	it('runs from the jobs-cron route with the internal token only', async () => {
		const ctx = await setup()
		await add(ctx, 'plumber near me')
		const call = (authorized: boolean) => {
			const jobUrl = new URL(
				'http://localhost:3001/resources/jobs/seo-rank-check',
			)
			return jobAction({
				request: new Request(jobUrl, {
					method: 'POST',
					headers: authorized
						? { Authorization: `Bearer ${ENV.INTERNAL_COMMAND_TOKEN}` }
						: { Authorization: 'Bearer wrong-token-wrong-token' },
				}),
				params: {},
				context: new RouterContextProvider(),
				url: jobUrl,
				pattern: '/resources/jobs/seo-rank-check',
			} as never) as Promise<Response>
		}
		await expect(call(false)).rejects.toMatchObject({ status: 401 })
		expect(await keywordChecks(ctx.organization.id)).toBe(0)
		setRankProvider({
			name: 'test',
			checkGrid: async (q) => q.points.map(() => 1),
		})
		const response = await call(true)
		expect(response.status).toBe(200)
		const body = (await response.json()) as Record<string, number | boolean>
		expect(body).toMatchObject({ success: true })
		expect(body.checked).toBeGreaterThanOrEqual(1)
		expect(await keywordChecks(ctx.organization.id)).toBe(1)
	})
})

describe('fixes from review', () => {
	it('checks the next day once a search center is set, and keeps one row per repeated skip', async () => {
		const ctx = await setup({ center: false })
		await add(ctx, 'plumber near me')
		setRankProvider({
			name: 'test',
			checkGrid: async (q) => q.points.map(() => 3),
		})
		const run = (at: string) =>
			runOrganizationRankChecks(organizationOf(ctx), new Date(at))
		await run('2026-11-02T03:00:00Z')
		expect(await run('2026-11-03T03:00:00Z')).toMatchObject({
			skipped_no_center: 1,
		})
		await post(ctx, {
			intent: 'save-center',
			latitude: '24.7',
			longitude: '46.68',
		})
		expect(await run('2026-11-04T03:00:00Z')).toMatchObject({ checked: 1 })
		const checks = await db
			.select({ status: SeoRankCheck.status, reason: SeoRankCheck.reason })
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(checks).toEqual(
			expect.arrayContaining([
				{ status: 'skipped', reason: 'no_search_center' },
				{ status: 'ok', reason: null },
			]),
		)
		expect(checks).toHaveLength(2)
	})

	it('fails the check when DataForSEO answers 200 with an error code', async () => {
		const ctx = await setup()
		await add(ctx, 'plumber near me')
		const fetchImpl = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						status_code: 20000,
						tasks: [{ status_code: 40200, result: null }],
					}),
				),
		)
		setRankProvider(dataForSeoProvider('login', 'password', fetchImpl))
		const outcome = await runOrganizationRankChecks(
			organizationOf(ctx),
			new Date('2026-11-02T03:00:00Z'),
		)
		expect(outcome).toMatchObject({ checked: 0, failed: 1 })
		const checks = await db
			.select({ status: SeoRankCheck.status, reason: SeoRankCheck.reason })
			.from(SeoRankCheck)
			.where(eq(SeoRankCheck.organizationId, ctx.organization.id))
		expect(checks).toEqual([{ status: 'failed', reason: 'provider_error' }])
	})

	it('prefers the listing on the live domain over a title that contains the name', () => {
		const items = [
			{ rank_group: 1, title: 'Acme Plumbing Plus', domain: 'rival.example' },
			{ rank_group: 4, title: 'Acme', domain: 'www.acme.example' },
		]
		expect(
			matchBusiness(items, { name: 'Acme', host: 'acme.example' })?.rank_group,
		).toBe(4)
		expect(matchBusiness(items, { name: 'Acme', host: null })?.rank_group).toBe(
			4,
		)
		expect(
			matchBusiness(items, { name: 'Acme Plumbing', host: null })?.rank_group,
		).toBe(1)
	})
})

async function keywordChecks(organizationId: string) {
	const rows = await db
		.select({ id: SeoRankCheck.id })
		.from(SeoRankCheck)
		.where(eq(SeoRankCheck.organizationId, organizationId))
	return rows.length
}
