import {
	ConfigFlag,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppTap,
	db,
	eq,
	Organization,
} from '@repo/database'
import { getTableColumns } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkRateLimit } from '#app/utils/rate-limit.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { action } from './sites.app-tap.ts'

// The real, database-backed limiter, with a cap the tests can lower.
const tapLimit = vi.hoisted(() => ({
	scope: 'sites-app-tap',
	maxRequests: 600,
	windowMs: 60_000,
}))
vi.mock('#app/utils/rate-limit.server.ts', async (importOriginal) => {
	const actual = await importOriginal<{
		checkRateLimit: typeof checkRateLimit
	}>()
	return {
		...actual,
		SITES_APP_TAP_RATE_LIMIT: tapLimit,
		checkRateLimit: vi.fn(actual.checkRateLimit),
	}
})

const APP_STORE = 'https://apps.apple.com/app/acme/id123'

function post(body: unknown, method = 'POST') {
	return action({
		request: new Request('http://localhost/resources/sites/app-tap', {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: method === 'POST' ? JSON.stringify(body) : undefined,
		}),
		params: {},
		context: {},
	} as never) as Promise<Response>
}

async function liveApp(options: { flag?: boolean; banner?: boolean } = {}) {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ sitePublished: true })
		.where(eq(Organization.id, organization.id))
	const [app] = await db
		.insert(CustomerApp)
		.values({
			organizationId: organization.id,
			slug: `tap-${organization.id}`.toLowerCase(),
			displayName: 'Acme',
			status: 'published',
			storeUrls: JSON.stringify({ app_store: APP_STORE }),
			inviteSettings: JSON.stringify({
				banner: options.banner ?? true,
				footer: true,
				bannerText: '',
			}),
		})
		.returning()
	await db.insert(CustomerAppStoreHealth).values([
		{ appId: app!.id, store: 'app_store', status: 'live' },
		{ appId: app!.id, store: 'play_store', status: 'live' },
	])
	if (options.flag ?? true) {
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
	}
	return { organization, app: app! }
}

async function taps(appId: string) {
	return db.select().from(CustomerAppTap).where(eq(CustomerAppTap.appId, appId))
}

beforeEach(() => {
	tapLimit.maxRequests = 600
})
afterEach(() => vi.clearAllMocks())

describe('POST /resources/sites/app-tap', () => {
	it('counts a tap per placement, store and day', async () => {
		const { organization, app } = await liveApp()
		for (let i = 0; i < 2; i += 1) {
			const response = await post({
				slug: organization.slug,
				placement: 'footer',
				store: 'app_store',
			})
			expect(await response.json()).toEqual({ ok: true, counted: true })
		}
		const rows = await taps(app.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			placement: 'footer',
			store: 'app_store',
			count: 2,
		})
	})

	it('stores no visitor data: extra fields are dropped and the table holds counts only', async () => {
		const { organization, app } = await liveApp()
		await post({
			slug: organization.slug,
			placement: 'banner',
			store: 'app_store',
			ip: '203.0.113.7',
			userAgent: 'Mozilla/5.0 (iPhone)',
			visitorId: 'v-123',
		})
		expect(Object.keys(getTableColumns(CustomerAppTap)).sort()).toEqual([
			'appId',
			'count',
			'day',
			'placement',
			'store',
		])
		const text = JSON.stringify(await taps(app.id))
		expect(text).not.toContain('203.0.113.7')
		expect(text).not.toContain('iPhone')
		expect(text).not.toContain('v-123')
	})

	it('limits per organization, not per address: every site shares the Sites server address', async () => {
		const { organization, app } = await liveApp()
		// All requests come from one address (the Sites server). More than the
		// per-address public limit (100 a minute) must still be counted.
		for (let i = 0; i < 110; i += 1) {
			const response = await post({
				slug: organization.slug,
				placement: 'footer',
				store: 'app_store',
			})
			expect(response.status).toBe(200)
		}
		expect((await taps(app.id))[0]?.count).toBe(110)
		expect(checkRateLimit).toHaveBeenCalledWith(
			{ type: 'org', value: organization.id },
			expect.objectContaining({ scope: 'sites-app-tap' }),
		)
		expect(checkRateLimit).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: 'ip' }),
			expect.anything(),
		)
	})

	it('one organization at its cap does not stop another from counting', async () => {
		tapLimit.maxRequests = 3
		const a = await liveApp()
		const b = await liveApp()
		const tap = (slug: string) =>
			post({ slug, placement: 'footer', store: 'app_store' })
		for (let i = 0; i < 3; i += 1) {
			expect((await tap(a.organization.slug)).status).toBe(200)
		}
		expect((await tap(a.organization.slug)).status).toBe(429)
		expect((await taps(a.app.id))[0]?.count).toBe(3)
		expect((await tap(b.organization.slug)).status).toBe(200)
		expect((await taps(b.app.id))[0]?.count).toBe(1)
	})

	it('refuses an oversized body before it looks anything up', async () => {
		const response = await post({
			slug: 'x',
			placement: 'footer',
			store: 'app_store',
			padding: 'x'.repeat(4096),
		})
		expect(response.status).toBe(413)
		expect(checkRateLimit).not.toHaveBeenCalled()
	})

	it('does not count, or touch a limit, for an unknown site', async () => {
		const response = await post({
			slug: 'no-such-site',
			placement: 'footer',
			store: 'app_store',
		})
		expect(response.status).toBe(404)
		expect(checkRateLimit).not.toHaveBeenCalled()
	})

	it('counts nothing for a store that is not live, a placement switched off, or the flag off', async () => {
		const live = await liveApp({ banner: false })
		// Play is live in the store but has no link on record: not shown, not counted.
		expect(
			await (
				await post({
					slug: live.organization.slug,
					placement: 'footer',
					store: 'play_store',
				})
			).json(),
		).toEqual({ ok: true, counted: false })
		expect(
			await (
				await post({
					slug: live.organization.slug,
					placement: 'banner',
					store: 'app_store',
				})
			).json(),
		).toEqual({ ok: true, counted: false })
		expect(await taps(live.app.id)).toEqual([])

		const off = await liveApp({ flag: false })
		expect(
			await (
				await post({
					slug: off.organization.slug,
					placement: 'footer',
					store: 'app_store',
				})
			).json(),
		).toEqual({ ok: true, counted: false })
		expect(await taps(off.app.id)).toEqual([])
	})

	it('refuses unknown placements, other methods and unknown sites', async () => {
		const { organization } = await liveApp()
		expect(
			(
				await post({
					slug: organization.slug,
					placement: 'receipt',
					store: 'app_store',
				})
			).status,
		).toBe(400)
		expect(
			(await post({ placement: 'footer', store: 'app_store' })).status,
		).toBe(400)
		expect((await post({}, 'GET')).status).toBe(405)
		expect(
			(
				await post({
					slug: 'no-such-site-anywhere',
					placement: 'footer',
					store: 'app_store',
				})
			).status,
		).toBe(404)
	})
})
