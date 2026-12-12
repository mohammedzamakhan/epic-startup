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
	await db
		.insert(CustomerAppStoreHealth)
		.values({ appId: app!.id, store: 'app_store', status: 'live' })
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

	it('saves the switches and the banner text', async () => {
		const { owner, app } = await setup()
		const result = await save(owner.organization.slug, owner.cookie, {
			footer: 'on',
			bannerText: '  Order in the app  ',
		})
		expect(result).toEqual({ ok: true })
		const [row] = await db
			.select({ inviteSettings: CustomerApp.inviteSettings })
			.from(CustomerApp)
			.where(eq(CustomerApp.id, app.id))
		expect(JSON.parse(row!.inviteSettings!)).toEqual({
			banner: false,
			footer: true,
			bannerText: 'Order in the app',
		})
		expect(
			await save(owner.organization.slug, owner.cookie, {
				bannerText: 'x'.repeat(91),
			}),
		).toEqual({ ok: false })
	})
})
