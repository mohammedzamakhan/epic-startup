/**
 * The customer app registry on the D1 driver. Vitest runs on LibSQL, whose
 * batch code differs from D1's: drizzle's D1 `batch` prepares every statement
 * itself (`preparedQuery.stmt`), which a raw `db.run` with parameters does not
 * have (#717). This file binds a fake D1 over the same SQLite file, with
 * atomic batches like the real one, and runs every write path of the registry
 * through drizzle's D1 driver, as on Cloudflare.
 */
import { createClient } from '@libsql/client'
import { type CustomerAppBinding } from '@repo/common/customer-app'
import { bindingUpdateBatch } from '@repo/common/customer-app-server'
import {
	bindCloudflareD1,
	CustomerApp,
	CustomerAppBuild,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	Organization,
	resolveSqliteFileUrl,
	unbindCloudflareD1,
} from '@repo/database'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { createMockCustomerAppAdapters } from './adapters.mock.server.ts'
import { setCustomerAppAdapters } from './adapters.select.server.ts'
import {
	applyBuildCallback,
	archiveCustomerApp,
	cancelBuild,
	createCustomerApp,
	deleteCustomerApp,
	markCustomerAppPublished,
	retryFailedBuilds,
	startAppBuild,
	updateCustomerApp,
} from './service.server.ts'

vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

type Args = unknown[]

/** The slice of Cloudflare's `D1Database` that drizzle's D1 driver uses. */
function fakeD1(url: string) {
	const client = createClient({ url, timeout: 5000 })
	const toObjects = (result: Awaited<ReturnType<typeof client.execute>>) =>
		result.rows.map((row) =>
			Object.fromEntries(result.columns.map((name, i) => [name, row[i]])),
		)
	const toArrays = (result: Awaited<ReturnType<typeof client.execute>>) =>
		result.rows.map((row) => result.columns.map((_name, i) => row[i]))
	const outcome = (result: Awaited<ReturnType<typeof client.execute>>) => ({
		success: true,
		results: toObjects(result),
		meta: {
			changes: result.rowsAffected,
			last_row_id: Number(result.lastInsertRowid ?? 0),
		},
	})
	const statement = (query: string, args: Args = []) => ({
		query,
		args,
		bind: (...bound: Args) => statement(query, bound),
		run: async () =>
			outcome(await client.execute({ sql: query, args } as never)),
		all: async () =>
			outcome(await client.execute({ sql: query, args } as never)),
		first: async () =>
			toObjects(await client.execute({ sql: query, args } as never))[0] ?? null,
		raw: async () =>
			toArrays(await client.execute({ sql: query, args } as never)),
	})
	return {
		prepare: (query: string) => statement(query),
		// One transaction: a failing statement rolls every statement back.
		batch: async (statements: Array<ReturnType<typeof statement>>) => {
			const results = await client.batch(
				statements.map((s) => ({ sql: s.query, args: s.args })) as never,
				'write',
			)
			return results.map(outcome)
		},
		exec: async (query: string) => {
			await client.execute(query)
			return { count: 1, duration: 0 }
		},
		/** Not part of D1: the test closes its own client. */
		close: () => client.close(),
	}
}

let d1: ReturnType<typeof fakeD1> | null = null

beforeAll(() => {
	d1 = fakeD1(resolveSqliteFileUrl())
	bindCloudflareD1(d1 as never)
})

afterAll(() => {
	unbindCloudflareD1()
	d1?.close()
	d1 = null
})

beforeEach(() => setCustomerAppAdapters(createMockCustomerAppAdapters()))
afterEach(() => setCustomerAppAdapters(null))

async function publishedOrg() {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ sitePublished: true })
		.where(eq(Organization.id, organization.id))
	return { user, organization }
}

async function bindingOf(organizationId: string) {
	const [row] = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(eq(Organization.id, organizationId))
	return row?.customerApp
		? (JSON.parse(row.customerApp) as Record<string, unknown>)
		: null
}

const suffix = () => Math.random().toString(36).slice(2, 10)

describe('customer app registry on the D1 driver', () => {
	it('creates an app with a new identity in one batch', async () => {
		const { user, organization } = await publishedOrg()
		const id = suffix()
		const created = await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
			iosBundleId: `com.d1.a${id}`,
			androidPackage: `com.d1.a${id}`,
			listingText: { subtitle: 'Sub' },
		})
		expect(created).toMatchObject({ ok: true })
		if (!created.ok) return
		const [app] = await db
			.select()
			.from(CustomerApp)
			.where(eq(CustomerApp.id, created.appId))
		expect(app).toMatchObject({
			organizationId: organization.id,
			status: 'draft',
			marketingVersion: '1.0.0',
			publisher: 'platform',
			createdById: user.id,
		})
		expect(app!.createdAt).toBeInstanceOf(Date)
		expect(JSON.parse(app!.listingText!)).toMatchObject({ subtitle: 'Sub' })
		expect(await bindingOf(organization.id)).toMatchObject({
			iosBundleId: `com.d1.a${id}`,
		})
	})

	it('creates an app that adopts the stored identity', async () => {
		const { user, organization } = await publishedOrg()
		const id = suffix()
		const stored = {
			appleTeamId: null,
			iosBundleId: `com.d1.adopt${id}`,
			androidPackage: `com.d1.adopt${id}`,
			androidSha256: [],
		}
		await db
			.update(Organization)
			.set({ customerApp: JSON.stringify(stored) })
			.where(eq(Organization.id, organization.id))
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: true })
		expect(await bindingOf(organization.id)).toEqual(stored)
	})

	it('answers app_exists for a second create, and nothing else is swallowed', async () => {
		const { user, organization } = await publishedOrg()
		await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
		})
		expect(
			await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
			}),
		).toMatchObject({ ok: false, code: 'app_exists' })
	})

	it('updates identity and registry fields together, publishes, archives and deletes', async () => {
		const { user, organization } = await publishedOrg()
		const id = suffix()
		const created = await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
		})
		if (!created.ok) throw new Error(created.message)
		const appId = created.appId
		// Identity and a registry field: the batched path.
		expect(
			await updateCustomerApp({
				appId,
				iosBundleId: `com.d1.u${id}`,
				androidPackage: `com.d1.u${id}`,
				displayName: 'Renamed',
			}),
		).toMatchObject({ ok: true })
		// Identity only: the single guarded statement.
		expect(
			await updateCustomerApp({ appId, appleTeamId: 'ABCDE12345' }),
		).toMatchObject({ ok: true })
		expect(await bindingOf(organization.id)).toMatchObject({
			iosBundleId: `com.d1.u${id}`,
			appleTeamId: 'ABCDE12345',
		})
		const [renamed] = await db
			.select({ displayName: CustomerApp.displayName })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(renamed!.displayName).toBe('Renamed')

		expect(await markCustomerAppPublished(appId)).toMatchObject({ ok: true })
		expect(
			await updateCustomerApp({ appId, iosBundleId: `com.d1.x${id}` }),
		).toMatchObject({ ok: false, code: 'identifiers_locked' })
		expect(await deleteCustomerApp(appId)).toMatchObject({
			ok: false,
			code: 'already_published',
		})
		expect(await archiveCustomerApp(appId, true)).toMatchObject({ ok: true })
		expect(await archiveCustomerApp(appId, false)).toMatchObject({ ok: true })
		const [restored] = await db
			.select({ status: CustomerApp.status })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, appId))
		expect(restored!.status).toBe('published')

		const draft = await publishedOrg()
		const other = await createCustomerApp({
			organizationId: draft.organization.id,
			actorId: draft.user.id,
		})
		if (!other.ok) throw new Error(other.message)
		expect(await deleteCustomerApp(other.appId)).toMatchObject({ ok: true })
	})

	it('starts, calls back, cancels and retries builds', async () => {
		const { user, organization } = await publishedOrg()
		const created = await createCustomerApp({
			organizationId: organization.id,
			actorId: user.id,
		})
		if (!created.ok) throw new Error(created.message)
		const appId = created.appId
		expect(
			await startAppBuild({ appId, release: '1.0.0-1', actorId: user.id }),
		).toMatchObject({ ok: true, failedPlatforms: [] })
		const builds = await db
			.select()
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, appId))
		expect(builds).toHaveLength(2)
		// The callback's own write, checked before the cancel can mask it.
		expect(
			await applyBuildCallback({ buildId: builds[0]!.id, status: 'running' }),
		).toEqual({ ok: true, status: 'running' })
		const [running] = await db
			.select({ status: CustomerAppBuild.status })
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.id, builds[0]!.id))
		expect(running!.status).toBe('running')
		expect(await cancelBuild({ appId, buildId: builds[0]!.id })).toMatchObject({
			ok: true,
		})
		const retry = await retryFailedBuilds({ release: '1.0.0-1', actorId: null })
		expect(retry.summary).toMatchObject({ total: 1, succeeded: 1 })
	})

	describe('store links and stale health commit together', () => {
		const LINK_A = 'https://apps.apple.com/app/acme/id1'
		const LINK_B = 'https://apps.apple.com/app/acme/id2'

		async function appWithHealth() {
			const { user, organization } = await publishedOrg()
			const id = suffix()
			const created = await createCustomerApp({
				organizationId: organization.id,
				actorId: user.id,
				iosBundleId: `com.d1.h${id}`,
				androidPackage: `com.d1.h${id}`,
			})
			if (!created.ok) throw new Error('create failed')
			const appId = created.appId
			expect(
				await updateCustomerApp({ appId, storeUrls: { app_store: LINK_A } }),
			).toMatchObject({ ok: true })
			await db.insert(CustomerAppStoreHealth).values({
				appId,
				store: 'app_store',
				country: 'us',
				status: 'live',
				ratingCount: 0,
			})
			await db.insert(CustomerAppStoreReview).values({
				appId,
				store: 'app_store',
				externalId: `r${id}`,
				rating: 5,
				body: 'Great',
				reviewedAt: new Date(),
			})
			return { appId, organization, id }
		}

		async function state(appId: string, organizationId: string) {
			const [app] = await db
				.select({ storeUrls: CustomerApp.storeUrls })
				.from(CustomerApp)
				.where(eq(CustomerApp.id, appId))
			const health = await db
				.select({ status: CustomerAppStoreHealth.status })
				.from(CustomerAppStoreHealth)
				.where(eq(CustomerAppStoreHealth.appId, appId))
			const reviews = await db
				.select({ id: CustomerAppStoreReview.id })
				.from(CustomerAppStoreReview)
				.where(eq(CustomerAppStoreReview.appId, appId))
			return {
				link: (JSON.parse(app!.storeUrls ?? '{}') as { app_store?: string })
					.app_store,
				ios: (await bindingOf(organizationId))?.iosBundleId,
				health: health.map((row) => row.status),
				reviews: reviews.length,
			}
		}

		/** Makes every health delete fail, so a write that is not atomic shows. */
		async function withFailingHealthDelete(run: () => Promise<unknown>) {
			await d1!.exec(
				`CREATE TRIGGER "test_health_delete_fails" BEFORE DELETE ON "CustomerAppStoreHealth" BEGIN SELECT RAISE(ABORT, 'health delete failed'); END`,
			)
			try {
				await expect(run()).rejects.toThrow()
			} finally {
				await d1!.exec(`DROP TRIGGER "test_health_delete_fails"`)
			}
		}

		it('drops the old health in the same commit as a new link', async () => {
			const { appId, organization } = await appWithHealth()
			expect(
				await updateCustomerApp({ appId, storeUrls: { app_store: LINK_B } }),
			).toMatchObject({ ok: true })
			expect(await state(appId, organization.id)).toMatchObject({
				link: LINK_B,
				health: [],
				reviews: 1,
			})
		})

		it('never leaves a new link beside the old health', async () => {
			const { appId, organization } = await appWithHealth()
			await withFailingHealthDelete(() =>
				updateCustomerApp({ appId, storeUrls: { app_store: LINK_B } }),
			)
			expect(await state(appId, organization.id)).toMatchObject({
				link: LINK_A,
				health: ['live'],
			})
		})

		it('the organization page drops old health with its identity write, or nothing when refused', async () => {
			const { appId, organization, id } = await appWithHealth()
			const current = await bindingOf(organization.id)
			const next = { ...current!, iosBundleId: `com.d1.o${id}` }
			const write = bindingUpdateBatch({
				organizationId: organization.id,
				binding: next as CustomerAppBinding,
				read: JSON.stringify(current),
			})
			const [updated] = (await db.batch(write.statements)).at(-1) as unknown[]
			expect(updated).toBeTruthy()
			expect(await state(appId, organization.id)).toMatchObject({
				ios: `com.d1.o${id}`,
				health: [],
				reviews: 0,
			})

			// Published: the write is refused, and the health stays.
			await db.insert(CustomerAppStoreHealth).values({
				appId,
				store: 'app_store',
				country: 'us',
				status: 'live',
			})
			await markCustomerAppPublished(appId)
			const refused = bindingUpdateBatch({
				organizationId: organization.id,
				binding: {
					...next,
					iosBundleId: `com.d1.r${id}`,
				} as CustomerAppBinding,
				read: JSON.stringify(next),
			})
			const rows = (await db.batch(refused.statements)).at(-1)
			expect(rows).toHaveLength(0)
			expect(await refused.explain()).toBe('identifiers_locked')
			expect(await state(appId, organization.id)).toMatchObject({
				ios: `com.d1.o${id}`,
				health: ['live'],
			})
		})

		it('two organization page saves of the same new ids: the second deletes nothing', async () => {
			const { appId, organization, id } = await appWithHealth()
			const read = JSON.stringify(await bindingOf(organization.id))
			const y = {
				...(JSON.parse(read) as CustomerAppBinding),
				iosBundleId: `com.d1.y${id}`,
			}
			const first = bindingUpdateBatch({
				organizationId: organization.id,
				binding: y,
				read,
			})
			const second = bindingUpdateBatch({
				organizationId: organization.id,
				binding: y,
				read,
			})
			expect((await db.batch(first.statements)).at(-1)).toHaveLength(1)
			// A store read records Y live (and a review) before save 2 commits.
			await db.insert(CustomerAppStoreHealth).values({
				appId,
				store: 'app_store',
				country: 'us',
				status: 'live',
			})
			await db.insert(CustomerAppStoreReview).values({
				appId,
				store: 'app_store',
				externalId: `y${id}`,
				rating: 4,
				body: 'New',
				reviewedAt: new Date(),
			})
			expect((await db.batch(second.statements)).at(-1)).toHaveLength(0)
			expect(await second.explain()).toBe('conflict')
			expect(await state(appId, organization.id)).toMatchObject({
				ios: `com.d1.y${id}`,
				health: ['live'],
				reviews: 1,
			})
		})

		it('drops health and reviews in the same commit as a new bundle id', async () => {
			const { appId, organization, id } = await appWithHealth()
			await withFailingHealthDelete(() =>
				updateCustomerApp({ appId, iosBundleId: `com.d1.n${id}` }),
			)
			expect(await state(appId, organization.id)).toMatchObject({
				ios: `com.d1.h${id}`,
				health: ['live'],
				reviews: 1,
			})
			expect(
				await updateCustomerApp({ appId, iosBundleId: `com.d1.n${id}` }),
			).toMatchObject({ ok: true })
			expect(await state(appId, organization.id)).toMatchObject({
				ios: `com.d1.n${id}`,
				health: [],
				reviews: 0,
			})
		})
	})
})
