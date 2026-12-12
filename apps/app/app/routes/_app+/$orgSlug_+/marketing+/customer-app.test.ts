import { getUserId } from '@repo/auth'
import {
	_OrganizationPermissionToRole,
	ConfigFlag,
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppTap,
	db,
	eq,
	OrganizationRole,
} from '@repo/database'
import { describe, expect, it, vi } from 'vitest'
import { getCustomerAppNavVisible } from '#app/utils/customer-apps/access.server.ts'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import {
	addOrganizationMember,
	createAuthenticatedRequest,
	createTestSession,
	createTestUser,
	setupTestOrgWithUser,
} from '#tests/test-utils.ts'
import { action, loader } from './customer-app.tsx'

vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

const APP_STORE = 'https://apps.apple.com/app/acme/id123'

async function setup(options: { flag?: boolean } = {}) {
	const owner = await setupTestOrgWithUser('admin')
	const organizationId = owner.organization.id
	const [app] = await db
		.insert(CustomerApp)
		.values({
			organizationId,
			slug: `page-${organizationId}`.toLowerCase(),
			displayName: 'Acme',
			status: 'published',
			publisher: 'organization',
			storeUrls: JSON.stringify({ app_store: APP_STORE }),
		})
		.returning()
	await db.insert(CustomerAppStoreHealth).values({
		appId: app!.id,
		store: 'app_store',
		country: 'us',
		status: 'live',
	})
	await db.insert(CustomerAppTap).values({
		appId: app!.id,
		placement: 'footer',
		store: 'app_store',
		day: new Date().toISOString().slice(0, 10),
		count: 3,
	})
	if (options.flag ?? true) {
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId,
		})
	}
	return { owner, app: app! }
}

async function memberWith(organizationId: string, permissions: string[]) {
	const [role] = await db
		.insert(OrganizationRole)
		.values({
			name: `Custom ${crypto.randomUUID().slice(0, 8)}`,
			description: '',
			level: 0,
			organizationId,
		})
		.returning({ id: OrganizationRole.id })
	if (permissions.length) {
		await db.insert(_OrganizationPermissionToRole).values(
			permissions.map((permission) => ({
				A: role!.id,
				B: `org_perm_${permission.replaceAll(':', '_')}`,
			})),
		)
	}
	const user = await createTestUser()
	await addOrganizationMember(user.id, organizationId, role!.id)
	const { cookie } = await createTestSession(user.id)
	return cookie
}

async function inviteSettingsOf(appId: string) {
	const [row] = await db
		.select({ inviteSettings: CustomerApp.inviteSettings })
		.from(CustomerApp)
		.where(eq(CustomerApp.id, appId))
	return row?.inviteSettings ?? null
}

async function userIdOf(cookie: string) {
	const userId = await getUserId(
		new Request('http://localhost:3000/', { headers: { Cookie: cookie } }),
	)
	if (!userId) throw new Error('no session')
	return userId
}

async function status(run: () => Promise<unknown>) {
	try {
		await run()
		return 200
	} catch (error) {
		if (error instanceof Response) return error.status
		throw error
	}
}

const load = (slug: string, cookie: string) =>
	loader({
		request: createAuthenticatedRequest(
			`http://localhost:3000/${slug}/marketing/customer-app`,
			{},
			cookie,
		),
		params: { orgSlug: slug },
		context: {},
	} as never)

const save = (slug: string, cookie: string, fields: Record<string, string>) =>
	action({
		request: createAuthenticatedRequest(
			`http://localhost:3000/${slug}/marketing/customer-app`,
			{ method: 'POST', body: new URLSearchParams(fields) },
			cookie,
		),
		params: { orgSlug: slug },
		context: {},
	} as never)

describe('Marketing, Customer app', () => {
	it('shows stores, account checks and tap counts to a member who can read settings', async () => {
		const { owner } = await setup()
		const data = (await load(owner.organization.slug, owner.cookie)) as Awaited<
			ReturnType<typeof loader>
		>
		expect(data.canWrite).toBe(true)
		expect(
			data.view.stores.find((store) => store.store === 'app_store'),
		).toMatchObject({ status: 'live', live: true })
		expect(data.view.accountChecks).toEqual([])
		expect(data.view.taps).toEqual([
			{ placement: 'footer', store: 'app_store', total: 3 },
		])
		// Never a credential or a build.
		expect(JSON.stringify(data)).not.toMatch(/ciphertext|credential|build/i)
	})

	it('is not found while customer_app.enabled is off', async () => {
		const { owner } = await setup({ flag: false })
		expect(
			await status(() => load(owner.organization.slug, owner.cookie)),
		).toBe(404)
		expect(
			await status(() =>
				save(owner.organization.slug, owner.cookie, { banner: 'on' }),
			),
		).toBe(404)
	})

	it('needs read:settings:any to read and update:settings:any to change', async () => {
		const { owner, app } = await setup()
		const slug = owner.organization.slug
		const nobody = await memberWith(owner.organization.id, [])
		expect(await status(() => load(slug, nobody))).toBe(403)
		const reader = await memberWith(owner.organization.id, [
			'read:settings:any',
		])
		const data = (await load(slug, reader)) as Awaited<
			ReturnType<typeof loader>
		>
		expect(data.canWrite).toBe(false)
		expect(
			await status(() => save(slug, reader, { bannerText: 'Hello' })),
		).toBe(403)
		const [row] = await db
			.select({ inviteSettings: CustomerApp.inviteSettings })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, app.id))
		expect(row!.inviteSettings).toBeNull()
	})

	it('answers a signed-out save with 401 and sends a signed-out visit to login', async () => {
		const { owner } = await setup()
		const slug = owner.organization.slug
		const signedOut = (method: 'GET' | 'POST') =>
			new Request(`http://localhost:3000/${slug}/marketing/customer-app`, {
				method,
				...(method === 'POST'
					? { body: new URLSearchParams({ banner: 'on' }) }
					: {}),
			})
		const thrown = async (run: () => Promise<unknown>) => {
			try {
				await run()
			} catch (error) {
				return error as Response
			}
			throw new Error('expected a response')
		}
		const write = await thrown(() =>
			action({
				request: signedOut('POST'),
				params: { orgSlug: slug },
				context: {},
			} as never),
		)
		expect(write.status).toBe(401)
		const read = await thrown(() =>
			loader({
				request: signedOut('GET'),
				params: { orgSlug: slug },
				context: {},
			} as never),
		)
		expect(read.status).toBe(302)
		expect(read.headers.get('location')).toContain('/login')
	})

	it('shows the link to anyone the page admits, including update without read', async () => {
		const { owner } = await setup()
		const orgId = owner.organization.id
		const updater = await memberWith(orgId, ['update:settings:any'])
		const updaterId = await userIdOf(updater)
		expect(await getCustomerAppNavVisible(updaterId, orgId)).toBe(true)
		const data = (await load(owner.organization.slug, updater)) as Awaited<
			ReturnType<typeof loader>
		>
		expect(data.canWrite).toBe(true)
		const nobody = await memberWith(orgId, [])
		expect(await getCustomerAppNavVisible(await userIdOf(nobody), orgId)).toBe(
			false,
		)
	})

	it('saves the switches and the banner text', async () => {
		const { owner, app } = await setup()
		const result = await save(owner.organization.slug, owner.cookie, {
			footer: 'on',
			bannerText: '  Order in the app  ',
		})
		expect(result).toMatchObject({ ok: true, cachePurged: true })
		const [row] = await db
			.select({ inviteSettings: CustomerApp.inviteSettings })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, app.id))
		expect(JSON.parse(row!.inviteSettings!)).toEqual({
			banner: false,
			footer: true,
			bannerText: 'Order in the app',
		})
		// Conform reply: the error is bound to the field, nothing is saved.
		const invalid = (await save(owner.organization.slug, owner.cookie, {
			bannerText: 'x'.repeat(91),
		})) as { ok: boolean; result: { error?: Record<string, unknown> } }
		expect(invalid.ok).toBe(false)
		expect(invalid.result.error?.bannerText).toBeTruthy()
		expect(JSON.parse((await inviteSettingsOf(app.id))!)).toMatchObject({
			bannerText: 'Order in the app',
		})
	})

	it('says so when the website cache could not be cleared, and keeps the save', async () => {
		const { owner, app } = await setup()
		vi.mocked(purgeOrganizationSiteCache).mockResolvedValueOnce(false)
		const result = await save(owner.organization.slug, owner.cookie, {
			banner: 'on',
		})
		expect(result).toMatchObject({ ok: true, cachePurged: false })
		expect(JSON.parse((await inviteSettingsOf(app.id))!)).toMatchObject({
			banner: true,
		})
	})
})
