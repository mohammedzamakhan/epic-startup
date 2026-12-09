/**
 * #719: the Activity and page history loaders and the page editor's
 * `schedule-publish`, `cancel-schedule` and `restore-version` actions refuse a
 * missing or forged session, a member without the website permission, and a
 * page that belongs to another organization.
 */
import {
	db,
	eq,
	WebsitePage,
	WebsitePageSection,
	WebsiteScheduledPublish,
	WebsiteVersion,
} from '@repo/database'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as KvCacheModule from '#app/utils/sites/kv-cache.server.ts'
import { publishWebsitePage } from '#app/utils/website/publish-page.server.ts'
import { loadDraftSections } from '#app/utils/website/versions.server.ts'
import { hashSections } from '#app/utils/website/versions.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import {
	createAuthenticatedRequest,
	createTestOrganization,
	createTestSession,
	getResponseStatus,
} from '#tests/test-utils.ts'
import { loader as activityLoader } from './activity.tsx'
import { action as pageAction } from './pages.$pageId.tsx'
import { loader as historyLoader } from './pages.$pageId_.history.tsx'

vi.mock('#app/utils/sites/kv-cache.server.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof KvCacheModule>()
	return {
		...actual,
		purgeOrganizationSiteCache: vi.fn(),
		getSiteCacheVersion: vi.fn().mockResolvedValue(null),
	}
})

// Scheduling wakes the jobs worker over HTTP; no test needs the real call.
beforeEach(() => {
	vi.stubGlobal(
		'fetch',
		vi.fn().mockResolvedValue(new Response(null, { status: 202 })),
	)
})
afterEach(() => {
	vi.unstubAllGlobals()
})

async function createOrg(role: 'admin' | 'guest' = 'admin') {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id, role)
	const { cookie } = await createTestSession(user.id)
	const [page] = await db
		.insert(WebsitePage)
		.values({
			organizationId: organization.id,
			createdById: user.id,
			title: 'Hours',
			slug: 'hours',
		})
		.returning({ id: WebsitePage.id })
	await db.insert(WebsitePageSection).values({
		pageId: page!.id,
		type: 'text',
		position: 0,
		config: JSON.stringify({ text: 'Open 9 to 5' }),
	})
	return { user, organization, cookie, pageId: page!.id }
}

const FORGED_COOKIE = 'en_session=forged.value'

function url(slug: string, path: string) {
	return `http://localhost:3000/${slug}/website/${path}`
}

async function status(run: () => Promise<unknown>) {
	try {
		return getResponseStatus(await run())
	} catch (thrown) {
		if (thrown instanceof Response) return thrown.status
		throw thrown
	}
}

const loaderArgs = (
	slug: string,
	path: string,
	cookie: string,
	pageId?: string,
) =>
	({
		request: createAuthenticatedRequest(url(slug, path), {}, cookie),
		params: { orgSlug: slug, pageId },
		context: {},
	}) as never

function actionArgs(
	slug: string,
	pageId: string,
	cookie: string,
	fields: Record<string, string>,
) {
	return {
		request: createAuthenticatedRequest(
			url(slug, `pages/${pageId}`),
			{ method: 'POST', body: new URLSearchParams(fields) },
			cookie,
		),
		params: { orgSlug: slug, pageId },
		context: {},
	} as never
}

const intents: Array<[string, Record<string, string>]> = [
	[
		'schedule-publish',
		{ runAt: new Date(Date.now() + 3_600_000).toISOString() },
	],
	['cancel-schedule', {}],
	['restore-version', { versionId: 'nope', expectedDraftHash: 'nope' }],
]

describe('Activity loader (#719)', () => {
	it('serves an administrator', async () => {
		const ctx = await createOrg()
		expect(
			await status(() =>
				activityLoader(
					loaderArgs(ctx.organization.slug, 'activity', ctx.cookie),
				),
			),
		).toBe(200)
	})

	it.each([
		['no session', ''],
		['a forged session', FORGED_COOKIE],
	])('redirects to login with %s', async (_name, cookie) => {
		const ctx = await createOrg()
		const result = await status(() =>
			activityLoader(loaderArgs(ctx.organization.slug, 'activity', cookie)),
		)
		expect(result).toBe(302)
	})

	it('refuses a member without read:website:any', async () => {
		const ctx = await createOrg('guest')
		expect(
			await status(() =>
				activityLoader(
					loaderArgs(ctx.organization.slug, 'activity', ctx.cookie),
				),
			),
		).toBe(403)
	})

	it('refuses someone who belongs to another organization', async () => {
		const mine = await createOrg()
		const other = await createOrg()
		const result = await status(() =>
			activityLoader(
				loaderArgs(other.organization.slug, 'activity', mine.cookie),
			),
		)
		expect([403, 404]).toContain(result)
	})
})

describe('page history loader (#719)', () => {
	const call = (slug: string, pageId: string, cookie: string) =>
		historyLoader(loaderArgs(slug, `pages/${pageId}/history`, cookie, pageId))

	it('serves an administrator', async () => {
		const ctx = await createOrg()
		expect(
			await status(() => call(ctx.organization.slug, ctx.pageId, ctx.cookie)),
		).toBe(200)
	})

	it.each([
		['no session', ''],
		['a forged session', FORGED_COOKIE],
	])('redirects to login with %s', async (_name, cookie) => {
		const ctx = await createOrg()
		expect(
			await status(() => call(ctx.organization.slug, ctx.pageId, cookie)),
		).toBe(302)
	})

	it('refuses a member without read:website:any', async () => {
		const ctx = await createOrg('guest')
		expect(
			await status(() => call(ctx.organization.slug, ctx.pageId, ctx.cookie)),
		).toBe(403)
	})

	it('answers 404 for a page of another organization', async () => {
		const mine = await createOrg()
		const other = await createOrg()
		expect(
			await status(() =>
				call(mine.organization.slug, other.pageId, mine.cookie),
			),
		).toBe(404)
	})
})

describe('page editor actions (#719)', () => {
	describe.each(intents)('%s', (intent, fields) => {
		const call = (slug: string, pageId: string, cookie: string) =>
			pageAction(actionArgs(slug, pageId, cookie, { intent, ...fields }))

		it.each([
			['no session', ''],
			['a forged session', FORGED_COOKIE],
		])(
			'redirects to login with %s and changes nothing',
			async (_name, cookie) => {
				const ctx = await createOrg()
				expect(
					await status(() => call(ctx.organization.slug, ctx.pageId, cookie)),
				).toBe(302)
				expect(
					await db.select().from(WebsiteScheduledPublish),
				).not.toContainEqual(expect.objectContaining({ pageId: ctx.pageId }))
			},
		)

		it('refuses a member without update:website:any and changes nothing', async () => {
			const ctx = await createOrg('guest')
			expect(
				await status(() => call(ctx.organization.slug, ctx.pageId, ctx.cookie)),
			).toBe(403)
			expect(
				await db
					.select()
					.from(WebsiteScheduledPublish)
					.where(eq(WebsiteScheduledPublish.pageId, ctx.pageId)),
			).toHaveLength(0)
		})

		it('answers 404 for a page of another organization and changes nothing', async () => {
			const mine = await createOrg()
			const other = await createOrg()
			expect(
				await status(() =>
					call(mine.organization.slug, other.pageId, mine.cookie),
				),
			).toBe(404)
			expect(
				await db
					.select()
					.from(WebsiteScheduledPublish)
					.where(eq(WebsiteScheduledPublish.pageId, other.pageId)),
			).toHaveLength(0)
		})
	})

	it('an administrator can schedule and then cancel', async () => {
		const ctx = await createOrg()
		const runAt = new Date(Date.now() + 3_600_000).toISOString()
		const scheduled = await pageAction(
			actionArgs(ctx.organization.slug, ctx.pageId, ctx.cookie, {
				intent: 'schedule-publish',
				runAt,
			}),
		)
		expect(getResponseStatus(scheduled)).toBe(200)
		const cancelled = (await pageAction(
			actionArgs(ctx.organization.slug, ctx.pageId, ctx.cookie, {
				intent: 'cancel-schedule',
			}),
		)) as Response
		expect(await cancelled.json()).toMatchObject({
			status: 'success',
			cancelled: true,
		})
	})

	it('restore-version refuses a real version of another page in the same organization and changes nothing', async () => {
		const ctx = await createOrg()
		const [other] = await db
			.insert(WebsitePage)
			.values({
				organizationId: ctx.organization.id,
				createdById: ctx.user.id,
				title: 'Menu',
				slug: 'menu',
			})
			.returning({ id: WebsitePage.id })
		await db.insert(WebsitePageSection).values({
			pageId: other!.id,
			type: 'text',
			position: 0,
			config: JSON.stringify({ text: 'Other page content' }),
		})
		await publishWebsitePage(other!.id, db, { publishedById: ctx.user.id })
		const [otherVersion] = await db
			.select({ id: WebsiteVersion.id })
			.from(WebsiteVersion)
			.where(eq(WebsiteVersion.pageId, other!.id))
		const before = await loadDraftSections(ctx.pageId)

		const response = (await pageAction(
			actionArgs(ctx.organization.slug, ctx.pageId, ctx.cookie, {
				intent: 'restore-version',
				versionId: otherVersion!.id,
				// The right hash, so only the page-ownership check can refuse it.
				expectedDraftHash: await hashSections(before),
			}),
		)) as Response
		expect(response.status).toBe(404)
		expect(await loadDraftSections(ctx.pageId)).toEqual(before)
	})

	it('restore-version answers 404 for a version that does not exist', async () => {
		const ctx = await createOrg()
		const response = (await pageAction(
			actionArgs(ctx.organization.slug, ctx.pageId, ctx.cookie, {
				intent: 'restore-version',
				versionId: 'does-not-exist',
				expectedDraftHash: 'x',
			}),
		)) as Response
		expect(response.status).toBe(404)
	})
})
