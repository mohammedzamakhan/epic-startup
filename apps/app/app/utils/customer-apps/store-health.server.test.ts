import { bindingUpdateBatch } from '@repo/common/customer-app-server'
import { type getFeatureFlag } from '@repo/common/feature-flags'
import {
	ConfigFlag,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	Organization,
} from '@repo/database'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { createMockCustomerAppAdapters } from './adapters.mock.server.ts'
import { setCustomerAppAdapters } from './adapters.select.server.ts'
import { loadPublicCustomerAppInvite } from './invites.server.ts'
import {
	createCustomerApp,
	type markCustomerAppPublished,
	updateCustomerApp,
} from './service.server.ts'
import {
	forgetStoreHealthForRegionChange,
	MAX_APPS_PER_RUN,
	refreshDueStoreHealth,
	refreshStoreHealth,
	REVIEW_INSERT_CHUNK,
	reviewInsert,
} from './store-health.server.ts'
import { loadCustomerAppView } from './view.server.ts'

// Runs just before the publish write, after the refresh re-checked the
// identity: the interleaving a commit-time check must catch.
const beforePublish = vi.hoisted(() => ({
	hook: null as null | (() => Promise<void>),
}))
vi.mock('./service.server.ts', async (importOriginal) => {
	const actual = await importOriginal<{
		markCustomerAppPublished: typeof markCustomerAppPublished
	}>()
	return {
		...actual,
		markCustomerAppPublished: async (
			...args: Parameters<typeof actual.markCustomerAppPublished>
		) => {
			const hook = beforePublish.hook
			beforePublish.hook = null
			if (hook) await hook()
			return actual.markCustomerAppPublished(...args)
		},
	}
})

// Runs inside the invite read, after its first query: an interleaved write.
const duringInviteRead = vi.hoisted(() => ({
	hook: null as null | (() => Promise<void>),
}))
vi.mock('@repo/common/feature-flags', async (importOriginal) => {
	const actual = await importOriginal<{
		getFeatureFlag: typeof getFeatureFlag
	}>()
	return {
		...actual,
		getFeatureFlag: async (...args: Parameters<typeof getFeatureFlag>) => {
			const hook = duringInviteRead.hook
			duringInviteRead.hook = null
			if (hook) await hook()
			return actual.getFeatureFlag(...args)
		},
	}
})

vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

const HOUR = 60 * 60 * 1000
const APP_STORE = 'https://apps.apple.com/app/acme/id123'
const PLAY_LISTING = 'https://play.google.com/store/apps/details?id='
const PLAY = `${PLAY_LISTING}com.acme.app`

let adapters: ReturnType<typeof createMockCustomerAppAdapters>

beforeEach(() => {
	adapters = createMockCustomerAppAdapters()
	setCustomerAppAdapters(adapters)
	vi.mocked(purgeOrganizationSiteCache).mockClear()
})
afterEach(() => setCustomerAppAdapters(null))

async function newApp(storeUrls?: { app_store?: string; play_store?: string }) {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ sitePublished: true })
		.where(eq(Organization.id, organization.id))
	const created = await createCustomerApp({
		organizationId: organization.id,
		actorId: user.id,
	})
	if (!created.ok) throw new Error(created.message)
	const [org] = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(eq(Organization.id, organization.id))
	const ids = JSON.parse(org!.customerApp!) as {
		iosBundleId: string
		androidPackage: string
	}
	if (storeUrls) {
		const updated = await updateCustomerApp({
			appId: created.appId,
			storeUrls: {
				...storeUrls,
				// A Play link must name the app's own package.
				...(storeUrls.play_store
					? { play_store: `${PLAY_LISTING}${ids.androidPackage}` }
					: {}),
			},
		})
		if (!updated.ok) throw new Error(updated.message)
	}
	// Creating the app purges the site once; tests look at what follows.
	vi.mocked(purgeOrganizationSiteCache).mockClear()
	return { appId: created.appId, organization, ids }
}

/** The drizzle instance behind the `db` proxy, to spy on its methods. */
function drizzleInstance(): typeof db {
	void db.select
	const store = (globalThis as { __remember_epic_web?: Map<string, unknown> })
		.__remember_epic_web
	const instance = store?.get('drizzle')
	if (!instance) throw new Error('no drizzle instance')
	return instance as typeof db
}

async function appBinding(organizationId: string) {
	const [row] = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(eq(Organization.id, organizationId))
	return row?.customerApp
}

async function health(appId: string) {
	return db
		.select()
		.from(CustomerAppStoreHealth)
		.where(eq(CustomerAppStoreHealth.appId, appId))
}

async function appRow(appId: string) {
	const [row] = await db
		.select()
		.from(CustomerApp)
		.where(eq(CustomerApp.id, appId))
	return row!
}

describe('store health', () => {
	it('records status, version and rating per store, and the reviews once', async () => {
		const { appId, ids } = await newApp()
		adapters.store.set(ids, 'app_store', {
			version: '2.1.0',
			ratingX100: 470,
			ratingCount: 31,
			reviews: [
				{
					externalId: 'r1',
					rating: 5,
					title: 'Great',
					body: 'Works well',
					appVersion: '2.1.0',
					reviewedAt: Date.UTC(2026, 0, 2),
				},
			],
		})
		const now = Date.UTC(2026, 0, 3)
		const result = await refreshStoreHealth(appId, { now })
		expect(result).toMatchObject({ ok: true, checked: 2, skipped: false })
		const rows = await health(appId)
		expect(rows.find((row) => row.store === 'app_store')).toMatchObject({
			status: 'live',
			version: '2.1.0',
			ratingX100: 470,
			ratingCount: 31,
			lastError: null,
		})
		expect(rows.find((row) => row.store === 'play_store')?.status).toBe(
			'unknown',
		)
		// A second read the next day does not duplicate the review.
		await refreshStoreHealth(appId, { now: now + 24 * HOUR })
		const reviews = await db
			.select()
			.from(CustomerAppStoreReview)
			.where(eq(CustomerAppStoreReview.appId, appId))
		expect(reviews).toHaveLength(1)
	})

	it('keeps every review insert under D1’s 100 bound parameters', () => {
		const review = {
			externalId: 'r-1',
			rating: 5,
			title: 'A title',
			body: 'A body',
			appVersion: '1.0.0',
			reviewedAt: Date.UTC(2026, 0, 1),
		}
		const { params } = reviewInsert(
			{
				appId: 'app_1',
				binding: '{"iosBundleId":"a"}',
				storeUrls: null,
				dataRegion: 'us',
			},
			'app_store',
			Array.from({ length: REVIEW_INSERT_CHUNK }, () => review),
		).toSQL()
		expect(params.length).toBeLessThanOrEqual(100)
		// One more row would not fit: the chunk is as large as D1 allows.
		expect(
			(params.length / REVIEW_INSERT_CHUNK) * (REVIEW_INSERT_CHUNK + 1),
		).toBeGreaterThan(100)
	})

	it('reads only the stores that are due, unless forced', async () => {
		const { appId, ids } = await newApp()
		adapters.store.set(ids, 'app_store')
		adapters.store.set(ids, 'play_store')
		const first = Date.UTC(2026, 0, 3)
		await refreshStoreHealth(appId, { now: first })
		// Play's last read is old (its write failed, say); Apple's is fresh.
		await db
			.update(CustomerAppStoreHealth)
			.set({ lastCheckedAt: new Date(first - 48 * HOUR) })
			.where(eq(CustomerAppStoreHealth.store, 'play_store'))
		adapters.store.fetchedStores.length = 0
		await refreshStoreHealth(appId, { now: first + HOUR })
		expect(adapters.store.fetchedStores).toEqual(['play_store'])
		adapters.store.fetchedStores.length = 0
		await refreshStoreHealth(appId, { now: first + HOUR, force: true })
		expect(adapters.store.fetchedStores).toEqual(['app_store', 'play_store'])
	})

	it('a database failure is not recorded as a store outage', async () => {
		const { appId, ids } = await newApp()
		adapters.store.set(ids, 'app_store', {
			reviews: [
				{
					externalId: 'r-1',
					rating: 5,
					title: null,
					// NOT NULL column: the review insert fails in the database.
					body: null as never,
					appVersion: null,
					reviewedAt: Date.UTC(2026, 0, 1),
				},
			],
		})
		await expect(
			refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) }),
		).rejects.toThrow()
		const row = (await health(appId)).find((r) => r.store === 'app_store')
		expect(row?.lastError ?? null).toBeNull()
	})

	it('does not publish from health read for an identity that changed meanwhile', async () => {
		const { appId, ids } = await newApp({ app_store: APP_STORE })
		adapters.store.set(ids, 'app_store')
		const original = adapters.store.fetch.bind(adapters.store)
		vi.spyOn(adapters.store, 'fetch').mockImplementation(async (app, store) => {
			const snapshot = await original(app, store)
			if (store === 'play_store') {
				// The draft's identity changes while the stores are read.
				const updated = await updateCustomerApp({
					appId,
					iosBundleId: 'com.other.app',
				})
				if (!updated.ok) throw new Error(updated.message)
			}
			return snapshot
		})
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 3),
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect((await appRow(appId)).status).toBe('draft')
	})

	it.each([
		['the bundle id', { iosBundleId: 'com.other.inflight' }],
		[
			'the App Store link',
			{ storeUrls: { app_store: 'https://apps.apple.com/app/other/id7' } },
		],
	] as const)(
		'a change to %s during the store read leaves no stale health or reviews',
		async (_label, change) => {
			const { appId, ids } = await newApp({ app_store: APP_STORE })
			adapters.store.set(ids, 'app_store', {
				reviews: [
					{
						externalId: 'r-stale',
						rating: 5,
						title: null,
						body: 'Old app',
						appVersion: null,
						reviewedAt: Date.UTC(2026, 0, 1),
					},
				],
			})
			const original = adapters.store.fetch.bind(adapters.store)
			vi.spyOn(adapters.store, 'fetch').mockImplementation(
				async (app, store) => {
					const snapshot = await original(app, store)
					if (store === 'app_store') {
						// The draft changes while the App Store answers.
						const updated = await updateCustomerApp({ appId, ...change })
						if (!updated.ok) throw new Error(updated.message)
					}
					return snapshot
				},
			)
			const result = await refreshStoreHealth(appId, {
				now: Date.UTC(2026, 0, 3),
			})
			expect(result).toMatchObject({ ok: true, published: false })
			expect(
				(await health(appId)).find((row) => row.store === 'app_store'),
			).toBeUndefined()
			const reviews = await db
				.select({ id: CustomerAppStoreReview.id })
				.from(CustomerAppStoreReview)
				.where(eq(CustomerAppStoreReview.appId, appId))
			expect(reviews).toEqual([])
			expect((await appRow(appId)).status).toBe('draft')
		},
	)

	it('a region change during the store read leaves no health and does not publish', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		adapters.store.set(ids, 'app_store')
		const original = adapters.store.fetch.bind(adapters.store)
		vi.spyOn(adapters.store, 'fetch').mockImplementation(async (app, store) => {
			const snapshot = await original(app, store)
			if (store === 'app_store') {
				// The organization moves to KSA while the US store answers.
				await db
					.update(Organization)
					.set({ dataRegion: 'ksa' })
					.where(eq(Organization.id, organization.id))
				await forgetStoreHealthForRegionChange(organization.id)
			}
			return snapshot
		})
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 3),
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect(await health(appId)).toEqual([])
		expect((await appRow(appId)).status).toBe('draft')
	})

	it('a region change drops the health read in the old country', async () => {
		const { appId, ids, organization } = await newApp()
		adapters.store.set(ids, 'app_store')
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		expect(await health(appId)).toHaveLength(2)
		// The same region keeps valid health.
		await forgetStoreHealthForRegionChange(organization.id)
		expect(await health(appId)).toHaveLength(2)
		await db
			.update(Organization)
			.set({ dataRegion: 'ksa' })
			.where(eq(Organization.id, organization.id))
		await forgetStoreHealthForRegionChange(organization.id)
		expect(await health(appId)).toEqual([])
	})

	it('health from the old store country never counts, even if its cleanup failed', async () => {
		const { appId, organization } = await newApp({ app_store: APP_STORE })
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
		// The region moved to KSA; the US row was not dropped.
		await db
			.update(Organization)
			.set({ dataRegion: 'ksa' })
			.where(eq(Organization.id, organization.id))
		await db.insert(CustomerAppStoreHealth).values({
			appId,
			store: 'app_store',
			country: 'us',
			status: 'live',
		})
		expect(await loadPublicCustomerAppInvite(organization.id)).toBeNull()
		expect(
			(await loadCustomerAppView(organization.id))!.stores.find(
				(entry) => entry.store === 'app_store',
			),
		).toMatchObject({ live: false, status: 'unknown' })
		// The Saudi store does not list it: the US row neither publishes the
		// app nor survives the refresh.
		adapters.store.unreachable('app_store', 'not_found')
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 3),
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect((await appRow(appId)).status).toBe('draft')
		const rows = await health(appId)
		expect(rows.find((row) => row.store === 'app_store')).toMatchObject({
			country: 'sa',
			status: 'unknown',
		})
	})

	it('an older attempt finishing last does not replace a newer one', async () => {
		const { appId, ids } = await newApp()
		adapters.store.set(ids, 'app_store', { version: '2.0.0' })
		const newer = Date.UTC(2026, 0, 4)
		await refreshStoreHealth(appId, { now: newer, force: true })
		// An earlier attempt that fails, then one that saw an older version.
		adapters.store.unreachable('app_store')
		await refreshStoreHealth(appId, { now: newer - HOUR, force: true })
		adapters.store.reachable('app_store')
		adapters.store.set(ids, 'app_store', { version: '1.0.0' })
		await refreshStoreHealth(appId, { now: newer - 2 * HOUR, force: true })
		const row = (await health(appId)).find((r) => r.store === 'app_store')!
		expect(row).toMatchObject({
			status: 'live',
			version: '2.0.0',
			lastError: null,
		})
		expect(row.lastCheckedAt?.getTime()).toBe(newer)
	})

	it('does not publish when the identity changes between the re-check and the publish write', async () => {
		const { appId, ids } = await newApp({ app_store: APP_STORE })
		adapters.store.set(ids, 'app_store')
		beforePublish.hook = async () => {
			const updated = await updateCustomerApp({
				appId,
				iosBundleId: 'com.other.late',
			})
			if (!updated.ok) throw new Error(updated.message)
		}
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 3),
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect((await appRow(appId)).status).toBe('draft')
		// The draft keeps its new ids: nothing froze the old ones.
		expect(
			await updateCustomerApp({ appId, iosBundleId: 'com.other.later' }),
		).toMatchObject({ ok: true })
	})

	it('stores many reviews across insert chunks, each once', async () => {
		const { appId, ids } = await newApp()
		const review = (n: number) => ({
			externalId: `r-${n}`,
			rating: 5,
			title: null,
			body: `Review ${n}`,
			appVersion: null,
			reviewedAt: Date.UTC(2026, 0, 1) + n * 1000,
		})
		adapters.store.set(ids, 'app_store', {
			reviews: Array.from({ length: 45 }, (_, n) => review(n)),
		})
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		adapters.store.set(ids, 'app_store', {
			reviews: Array.from({ length: 50 }, (_, n) => review(n)),
		})
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 4) })
		const rows = await db
			.select({ externalId: CustomerAppStoreReview.externalId })
			.from(CustomerAppStoreReview)
			.where(eq(CustomerAppStoreReview.appId, appId))
		expect(rows).toHaveLength(50)
		expect(new Set(rows.map((row) => row.externalId)).size).toBe(50)
	})

	it('keeps the last known state when a store cannot be reached; only lastError changes', async () => {
		const { appId, ids } = await newApp()
		adapters.store.set(ids, 'app_store', { version: '1.0.0', ratingX100: 400 })
		const first = Date.UTC(2026, 0, 3)
		await refreshStoreHealth(appId, { now: first })
		adapters.store.unreachable('app_store')
		const second = first + 24 * HOUR
		const result = await refreshStoreHealth(appId, { now: second })
		expect(result).toMatchObject({ ok: true, unreachable: 1 })
		const row = (await health(appId)).find((r) => r.store === 'app_store')!
		expect(row).toMatchObject({
			status: 'live',
			version: '1.0.0',
			ratingX100: 400,
			lastError: 'unreachable',
		})
		expect(row.lastCheckedAt?.getTime()).toBe(second)
		expect(row.lastSuccessAt?.getTime()).toBe(first)
	})

	it('asks the store country of the organization’s data region', async () => {
		const us = await newApp()
		await refreshStoreHealth(us.appId, { now: Date.UTC(2026, 0, 3) })
		const ksa = await newApp()
		await db
			.update(Organization)
			.set({ dataRegion: 'ksa' })
			.where(eq(Organization.id, ksa.organization.id))
		await refreshStoreHealth(ksa.appId, { now: Date.UTC(2026, 0, 3) })
		expect(adapters.store.lookups.map((lookup) => lookup.country)).toEqual([
			'us',
			'us',
			'sa',
			'sa',
		])
	})

	it('a store that stops listing the app keeps it live: the invitation stays', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
		adapters.store.set(ids, 'app_store')
		const first = Date.UTC(2026, 0, 3)
		await refreshStoreHealth(appId, { now: first })
		expect(
			(await loadPublicCustomerAppInvite(organization.id))?.stores.app_store,
		).toBe(APP_STORE)

		adapters.store.unreachable('app_store', 'not_found')
		for (let day = 1; day <= 4; day += 1) {
			await refreshStoreHealth(appId, { now: first + day * 24 * HOUR })
		}
		const row = (await health(appId)).find((r) => r.store === 'app_store')!
		expect(row).toMatchObject({ status: 'live', lastError: 'not_found' })
		expect(
			(await loadPublicCustomerAppInvite(organization.id))?.stores.app_store,
		).toBe(APP_STORE)
	})

	it('ignores a live row whose stored App Store link has no id', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
		adapters.store.set(ids, 'app_store')
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		expect(
			(await loadPublicCustomerAppInvite(organization.id))?.stores.app_store,
		).toBe(APP_STORE)
		// A link saved before ids were required: it cannot be verified, so the
		// stored live row no longer puts it on the website.
		await db
			.update(CustomerApp)
			.set({
				storeUrls: JSON.stringify({
					app_store: 'https://apps.apple.com/app/acme',
				}),
			})
			.where(eq(CustomerApp.id, appId))
		expect(
			(await loadPublicCustomerAppInvite(organization.id))?.stores.app_store,
		).toBeUndefined()
	})

	it('reads the link and its health together for the invite', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
		const NEW_LINK = 'https://apps.apple.com/app/acme/id456'
		// No health yet for the saved link. Meanwhile the link changes and
		// a store read for the new link finds it live.
		duringInviteRead.hook = async () => {
			expect(
				await updateCustomerApp({ appId, storeUrls: { app_store: NEW_LINK } }),
			).toMatchObject({ ok: true })
			adapters.store.set(ids, 'app_store')
			await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		}
		// The read sees one state: the old link without health, never the
		// old link beside the new link's health.
		expect(await loadPublicCustomerAppInvite(organization.id)).toBeNull()
		expect(duringInviteRead.hook).toBeNull()
		expect(
			(await loadPublicCustomerAppInvite(organization.id))?.stores.app_store,
		).toBe(NEW_LINK)
	})

	it('Marketing reads the links and their health in one read', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		const NEW_LINK = 'https://apps.apple.com/app/acme/id456'
		// Before the view's second query: the link changes and a store read
		// for the new link finds it live.
		const instance = drizzleInstance()
		const real = instance.select.bind(instance) as (
			...args: unknown[]
		) => unknown
		let selects = 0
		const spy = vi.spyOn(instance, 'select').mockImplementation(((
			...args: never[]
		) => {
			selects += 1
			if (selects !== 2) return real(...args)
			spy.mockRestore()
			const calls: Array<[string | symbol, unknown[]]> = []
			const chain: unknown = new Proxy(
				{},
				{
					get(_target, prop) {
						if (prop === 'then') {
							return (
								resolve: (value: unknown) => void,
								reject: (error: unknown) => void,
							) =>
								(async () => {
									expect(
										await updateCustomerApp({
											appId,
											storeUrls: { app_store: NEW_LINK },
										}),
									).toMatchObject({ ok: true })
									adapters.store.set(ids, 'app_store')
									await refreshStoreHealth(appId, {
										now: Date.UTC(2026, 0, 3),
									})
									let builder = real(...args) as Record<
										string | symbol,
										(...a: unknown[]) => unknown
									>
									for (const [name, callArgs] of calls) {
										builder = builder[name]!(...callArgs) as typeof builder
									}
									return builder
								})().then(resolve, reject)
						}
						return (...callArgs: unknown[]) => {
							calls.push([prop, callArgs])
							return chain
						}
					},
				},
			)
			return chain
		}) as never)
		const view = await loadCustomerAppView(organization.id)
		const store = view!.stores.find((entry) => entry.store === 'app_store')!
		// One state: the old link, not yet read (never the old link marked
		// live by the new link's read).
		expect(store).toMatchObject({ url: APP_STORE, live: false })
		expect(store.status).not.toBe('live')
		const after = await loadCustomerAppView(organization.id)
		expect(
			after!.stores.find((entry) => entry.store === 'app_store'),
		).toMatchObject({ url: NEW_LINK, live: true })
	})

	it('two concurrent organization page saves with a store read between: the stale one is refused', async () => {
		const { appId, ids, organization } = await newApp()
		const readByA = (await appBinding(organization.id)) ?? null
		const x = JSON.parse(readByA!) as {
			appleTeamId: string | null
			iosBundleId: string
			androidPackage: string
			androidSha256: string[]
		}
		const y = { ...x, iosBundleId: `${x.iosBundleId}.y` }
		// Save B (read the same X) moves the bundle id to Y and commits.
		const b = bindingUpdateBatch({
			organizationId: organization.id,
			binding: y,
			read: readByA,
		})
		expect((await db.batch(b.statements)).at(-1)).toHaveLength(1)
		// A store read for Y finds it live.
		adapters.store.set({ ...ids, iosBundleId: y.iosBundleId }, 'app_store')
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		expect(
			(await health(appId)).find((row) => row.store === 'app_store')?.status,
		).toBe('live')
		// Save A (team id only, computed from X) commits last: refused, so X
		// is not restored beside Y's health.
		const a = bindingUpdateBatch({
			organizationId: organization.id,
			binding: { ...x, appleTeamId: 'ABCDE12345' },
			read: readByA,
		})
		expect((await db.batch(a.statements)).at(-1)).toHaveLength(0)
		expect(await a.explain()).toBe('conflict')
		expect(JSON.parse((await appBinding(organization.id))!)).toMatchObject({
			iosBundleId: y.iosBundleId,
		})
		expect(
			(await health(appId)).find((row) => row.store === 'app_store')?.status,
		).toBe('live')
	})

	it('an identity change from the organization page drops the old live health', async () => {
		// Live for the current ids, but not published: no link on record yet.
		const { appId, ids, organization } = await newApp()
		adapters.store.set(ids, 'app_store')
		await refreshStoreHealth(appId, { now: Date.UTC(2026, 0, 3) })
		expect(
			(await health(appId)).find((row) => row.store === 'app_store')?.status,
		).toBe('live')
		// Admin, Organizations, Customer app saves other ids.
		const next = {
			appleTeamId: null,
			iosBundleId: `${ids.iosBundleId}.b`,
			androidPackage: ids.androidPackage,
			androidSha256: [],
		}
		const write = bindingUpdateBatch({
			organizationId: organization.id,
			binding: next,
			read: (await appBinding(organization.id)) ?? null,
		})
		const [updated] = (await db.batch(write.statements)).at(-1) as unknown[]
		expect(updated).toBeTruthy()
		expect(
			(await health(appId)).find((row) => row.store === 'app_store'),
		).toBeUndefined()
		// The new ids cannot be read: nothing proves them live.
		adapters.store.unreachable('app_store', 'not_found')
		expect(
			await updateCustomerApp({ appId, storeUrls: { app_store: APP_STORE } }),
		).toMatchObject({ ok: true })
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 4),
			force: true,
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect((await appRow(appId)).status).toBe('draft')
		expect(
			(await health(appId)).find((row) => row.store === 'app_store')?.status,
		).not.toBe('live')
	})

	it('reads each app at most once in the interval unless forced', async () => {
		const { appId } = await newApp()
		const now = Date.UTC(2026, 0, 3)
		await refreshStoreHealth(appId, { now })
		const fetches = adapters.store.fetches
		expect(await refreshStoreHealth(appId, { now: now + HOUR })).toMatchObject({
			ok: true,
			skipped: true,
		})
		expect(adapters.store.fetches).toBe(fetches)
		expect(
			await refreshStoreHealth(appId, { now: now + HOUR, force: true }),
		).toMatchObject({ ok: true, skipped: false })
		expect(adapters.store.fetches).toBe(fetches + 2)
	})

	it('publishes the app through the guarded publish once a linked store is live', async () => {
		const { appId, ids, organization } = await newApp({ app_store: APP_STORE })
		adapters.store.set(ids, 'app_store')
		const now = Date.UTC(2026, 0, 3)
		const result = await refreshStoreHealth(appId, { now })
		expect(result).toMatchObject({ ok: true, published: true })
		const row = await appRow(appId)
		expect(row.status).toBe('published')
		expect(row.publishedAt?.getTime()).toBe(now)
		// The site's placements changed: its cached payload is dropped.
		expect(purgeOrganizationSiteCache).toHaveBeenCalledWith(
			organization.id,
			organization.slug,
		)
		// Published apps freeze their ids, like the manual publish.
		expect(
			await updateCustomerApp({ appId, iosBundleId: 'com.other.app' }),
		).toMatchObject({ ok: false, code: 'identifiers_locked' })
	})

	it('does not publish when the live store has no link on record', async () => {
		const { appId, ids } = await newApp({ play_store: PLAY })
		adapters.store.set(ids, 'app_store')
		const result = await refreshStoreHealth(appId, {
			now: Date.UTC(2026, 0, 3),
		})
		expect(result).toMatchObject({ ok: true, published: false })
		expect((await appRow(appId)).status).toBe('draft')
		expect(purgeOrganizationSiteCache).not.toHaveBeenCalled()
	})

	it('leaves archived apps alone', async () => {
		const { appId } = await newApp()
		await db
			.update(CustomerApp)
			.set({ status: 'archived' })
			.where(eq(CustomerApp.id, appId))
		expect(await refreshStoreHealth(appId)).toMatchObject({
			ok: true,
			skipped: true,
		})
		expect(adapters.store.fetches).toBe(0)
	})

	it('the daily job reads due apps and skips the ones read recently', async () => {
		const { appId } = await newApp()
		const now = Date.UTC(2030, 0, 3)
		const first = await refreshDueStoreHealth(now)
		expect(first.checked).toBeGreaterThanOrEqual(1)
		expect(first.failed).toBe(0)
		expect(await health(appId)).toHaveLength(2)
		const fetches = adapters.store.fetches
		const again = await refreshDueStoreHealth(now + HOUR)
		expect(again.checked).toBe(0)
		expect(adapters.store.fetches).toBe(fetches)
		expect(MAX_APPS_PER_RUN).toBeGreaterThan(0)
	})
})
