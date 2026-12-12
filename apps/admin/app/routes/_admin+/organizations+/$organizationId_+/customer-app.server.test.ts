import { randomUUID } from 'node:crypto'
import { AuditAction, auditService } from '@repo/audit'
import {
	authSessionStorage,
	getSessionExpirationDate,
	sessionKey,
} from '@repo/auth'
import type * as CustomerAppServer from '@repo/common/customer-app-server'
import {
	CustomerApp,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	eq,
	Organization,
	Role,
	Session,
	User,
	UserOrganization,
	_RoleToUser,
} from '@repo/database'
import { RouterContextProvider } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { action, loader, readCustomerAppForm } from './customer-app.server.ts'

/**
 * Simulates a check that ran before a competing write committed: the early
 * lock and uniqueness checks answer "free" while the database says otherwise.
 */
const staleChecks = vi.hoisted(() => ({
	on: false,
	/** Runs once inside the save, after it read the binding. */
	during: null as null | (() => Promise<void>),
}))
vi.mock('@repo/common/customer-app-server', async (importOriginal) => {
	const actual = await importOriginal<typeof CustomerAppServer>()
	return {
		...actual,
		customerAppIdentifiersLocked: async (organizationId: string) =>
			staleChecks.on
				? false
				: actual.customerAppIdentifiersLocked(organizationId),
		findIdentityConflict: async (
			input: Parameters<typeof actual.findIdentityConflict>[0],
		) => {
			const during = staleChecks.during
			staleChecks.during = null
			if (during) await during()
			return staleChecks.on ? null : actual.findIdentityConflict(input)
		},
	}
})

const purge = vi.hoisted(() => vi.fn())
vi.mock('#app/utils/sites-cache-purge.server.ts', () => ({
	requestSiteCachePurge: purge,
}))

async function setup(role: 'admin' | 'user' = 'admin') {
	const id = randomUUID()
	const [user] = await db
		.insert(User)
		.values({ username: id, email: `${id}@example.com` })
		.returning()
	const [organization] = await db
		.insert(Organization)
		.values({ name: 'Test organization', slug: id })
		.returning()
	if (!user || !organization) throw new Error('Test setup failed')

	await db
		.insert(Role)
		.values({ name: role, description: `${role} role` })
		.onConflictDoNothing()
	const roleRecord = await db.query.Role.findFirst({
		where: eq(Role.name, role),
	})
	if (!roleRecord) throw new Error('Test role missing')
	await db.insert(_RoleToUser).values({ A: roleRecord.id, B: user.id })
	await db.insert(UserOrganization).values({
		userId: user.id,
		organizationId: organization.id,
		organizationRoleId: 'org_role_admin',
	})
	const [session] = await db
		.insert(Session)
		.values({
			userId: user.id,
			expirationDate: getSessionExpirationDate(),
		})
		.returning()
	if (!session) throw new Error('Test session missing')
	const authSession = await authSessionStorage.getSession()
	authSession.set(sessionKey, session.id)
	const cookie = await authSessionStorage.commitSession(authSession)
	const defaultOrganizationId = organization.id

	function args(
		form?: Record<string, string>,
		organizationId = defaultOrganizationId,
	) {
		const url = `http://localhost:3004/organizations/${organizationId}/customer-app`
		return {
			request: new Request(url, {
				headers: { Cookie: cookie },
				...(form !== undefined
					? { method: 'POST', body: new URLSearchParams(form) }
					: {}),
			}),
			params: { organizationId },
			context: new RouterContextProvider(),
			url: new URL(url),
			pattern: '/organizations/:organizationId/customer-app',
		}
	}

	return { user, organization, args }
}

const FP = Array.from({ length: 32 }, () => 'ab').join(':')

function form(values: Record<string, string>) {
	const data = new FormData()
	for (const [key, value] of Object.entries(values)) data.set(key, value)
	return data
}

describe('readCustomerAppForm', () => {
	it('reads every field empty as clearing the binding', () => {
		expect(readCustomerAppForm(form({}))).toEqual({ ok: true, binding: null })
	})

	it('defaults the package to the bundle id and normalises case', () => {
		expect(
			readCustomerAppForm(
				form({
					appleTeamId: 'abcde12345',
					iosBundleId: 'com.acme.app',
					androidSha256: `${FP}\n`,
				}),
			),
		).toEqual({
			ok: true,
			binding: {
				appleTeamId: 'ABCDE12345',
				iosBundleId: 'com.acme.app',
				androidPackage: 'com.acme.app',
				androidSha256: [FP.toUpperCase()],
			},
		})
	})

	it('names the field that is wrong', () => {
		expect(
			readCustomerAppForm(
				form({ appleTeamId: 'nope', iosBundleId: 'com.a.b' }),
			),
		).toEqual({ ok: false, field: 'appleTeamId' })
		expect(readCustomerAppForm(form({ appleTeamId: 'ABCDE12345' }))).toEqual({
			ok: false,
			field: 'iosBundleId',
		})
		expect(
			readCustomerAppForm(
				form({ iosBundleId: 'com.a.b', androidSha256: 'AB:CD' }),
			),
		).toEqual({ ok: false, field: 'androidSha256' })
		// An iOS id with a hyphen is not an Android package.
		expect(
			readCustomerAppForm(form({ iosBundleId: 'com.acme.my-app' })),
		).toEqual({ ok: false, field: 'androidPackage' })
		// Fingerprints alone still need an app id.
		expect(readCustomerAppForm(form({ androidSha256: FP }))).toEqual({
			ok: false,
			field: 'iosBundleId',
		})
	})
})

describe('platform admin customer app', () => {
	it('saves, audits, reloads and clears the binding', async () => {
		const { user, organization, args } = await setup()
		const audit = vi.spyOn(auditService, 'log').mockResolvedValue(undefined)

		const response = (await action(
			args({ appleTeamId: 'ABCDE12345', iosBundleId: 'com.acme.app' }),
		)) as Response
		expect(response.status).toBe(302)
		expect(response.headers.get('Location')).toBe(
			`/organizations/${organization.id}/customer-app`,
		)
		expect(audit).toHaveBeenCalledWith(
			expect.objectContaining({
				action: AuditAction.ADMIN_CONFIG_CHANGED,
				userId: user.id,
				organizationId: organization.id,
			}),
		)
		expect(purge).toHaveBeenCalledWith({ organizationId: organization.id })
		const loaded = await loader(args())
		expect(loaded.data).toEqual({
			organization: { id: organization.id, name: organization.name },
			binding: {
				appleTeamId: 'ABCDE12345',
				iosBundleId: 'com.acme.app',
				androidPackage: 'com.acme.app',
				androidSha256: [],
			},
			unreadable: false,
		})

		await action(args({}))
		const cleared = await db.query.Organization.findFirst({
			where: eq(Organization.id, organization.id),
		})
		expect(cleared?.customerApp).toBeNull()
		expect(purge).toHaveBeenCalledTimes(2)
	})

	it('refuses an invalid value without saving it', async () => {
		const { organization, args } = await setup()
		const result = await action(args({ iosBundleId: 'not a bundle' }))
		expect(result).toMatchObject({
			data: { field: 'iosBundleId' },
			init: { status: 400 },
		})
		const unchanged = await db.query.Organization.findFirst({
			where: eq(Organization.id, organization.id),
		})
		expect(unchanged?.customerApp).toBeNull()
	})

	it('flags a stored value that cannot be read', async () => {
		const { organization, args } = await setup()
		await db
			.update(Organization)
			.set({ customerApp: '{"broken":true}' })
			.where(eq(Organization.id, organization.id))
		const loaded = await loader(args())
		expect(loaded.data).toMatchObject({ binding: null, unreadable: true })
	})

	it('keeps the ids of a published registry app and refuses ids another organization uses', async () => {
		const { organization, args } = await setup()
		const ids = {
			iosBundleId: `com.locked.a${randomUUID().replace(/-/g, '').slice(0, 10)}`,
		}
		const saved = (await action(args(ids))) as Response
		expect(saved.status).toBe(302)
		await db.insert(CustomerApp).values({
			organizationId: organization.id,
			slug: `app-${randomUUID()}`,
			displayName: 'Locked',
			status: 'published',
			publishedAt: new Date(),
		})
		expect(
			await action(args({ iosBundleId: 'com.locked.renamed' })),
		).toMatchObject({
			data: { field: 'iosBundleId', reason: 'locked' },
			init: { status: 400 },
		})
		// Clearing the identity would change the ids too.
		expect(await action(args({}))).toMatchObject({
			data: { reason: 'locked' },
		})
		// The team id is not a store key: it may still change.
		const teamOnly = (await action(
			args({ ...ids, appleTeamId: 'ABCDE12345' }),
		)) as Response
		expect(teamOnly.status).toBe(302)

		const other = await setup()
		expect(await action(other.args(ids))).toMatchObject({
			data: { field: 'iosBundleId', reason: 'taken' },
			init: { status: 400 },
		})
		const untouched = await db.query.Organization.findFirst({
			where: eq(Organization.id, other.organization.id),
		})
		expect(untouched?.customerApp).toBeNull()
	})

	it('re-checks the lock and uniqueness when it writes, not only before', async () => {
		const { organization, args } = await setup()
		const ids = {
			iosBundleId: `com.race.a${randomUUID().replace(/-/g, '').slice(0, 10)}`,
		}
		expect(((await action(args(ids))) as Response).status).toBe(302)
		await db.insert(CustomerApp).values({
			organizationId: organization.id,
			slug: `app-${randomUUID()}`,
			displayName: 'Raced',
			status: 'published',
			publishedAt: new Date(),
		})
		const other = await setup()
		staleChecks.on = true
		try {
			// The publish landed after the early check.
			expect(
				await action(args({ iosBundleId: 'com.race.renamed' })),
			).toMatchObject({ data: { reason: 'locked' }, init: { status: 400 } })
			// Another organization's save landed after the early check.
			expect(await action(other.args(ids))).toMatchObject({
				data: { field: 'iosBundleId', reason: 'taken' },
				init: { status: 400 },
			})
		} finally {
			staleChecks.on = false
		}
		const [mine, theirs] = await Promise.all(
			[organization.id, other.organization.id].map((id) =>
				db.query.Organization.findFirst({ where: eq(Organization.id, id) }),
			),
		)
		expect(mine?.customerApp).toContain(ids.iosBundleId)
		expect(theirs?.customerApp).toBeNull()
	})

	it('drops the store health and reviews of ids it changes, in the same write', async () => {
		const { organization, args } = await setup()
		const id = randomUUID().replace(/-/g, '').slice(0, 10)
		const ids = {
			iosBundleId: `com.health.a${id}`,
			androidPackage: `com.health.p${id}`,
		}
		expect(((await action(args(ids))) as Response).status).toBe(302)
		const [app] = await db
			.insert(CustomerApp)
			.values({
				organizationId: organization.id,
				slug: `app-${randomUUID()}`,
				displayName: 'Draft',
			})
			.returning({ id: CustomerApp.id })
		const appId = app!.id
		// A store read for the current ids found both stores live.
		await db.insert(CustomerAppStoreHealth).values([
			{ appId, store: 'app_store', country: 'us', status: 'live' },
			{ appId, store: 'play_store', country: 'us', status: 'live' },
		])
		await db.insert(CustomerAppStoreReview).values(
			(['app_store', 'play_store'] as const).map((store) => ({
				appId,
				store,
				externalId: `${store}-1`,
				rating: 5,
				body: 'Good',
				reviewedAt: new Date(),
			})),
		)
		const stores = async () => ({
			health: (
				await db
					.select({ store: CustomerAppStoreHealth.store })
					.from(CustomerAppStoreHealth)
					.where(eq(CustomerAppStoreHealth.appId, appId))
			).map((row) => row.store),
			reviews: (
				await db
					.select({ store: CustomerAppStoreReview.store })
					.from(CustomerAppStoreReview)
					.where(eq(CustomerAppStoreReview.appId, appId))
			).map((row) => row.store),
		})

		// The team id is not a store key: health stays.
		expect(
			((await action(args({ ...ids, appleTeamId: 'ABCDE12345' }))) as Response)
				.status,
		).toBe(302)
		expect(await stores()).toEqual({
			health: ['app_store', 'play_store'],
			reviews: ['app_store', 'play_store'],
		})

		// A new bundle id: the App Store health and reviews were another app's.
		expect(
			(
				(await action(
					args({ ...ids, iosBundleId: `com.health.b${id}` }),
				)) as Response
			).status,
		).toBe(302)
		expect(await stores()).toEqual({
			health: ['play_store'],
			reviews: ['play_store'],
		})

		// Clearing the identity drops the rest.
		expect(((await action(args({}))) as Response).status).toBe(302)
		expect(await stores()).toEqual({ health: [], reviews: [] })
	})

	it('drops no health when the identity write is refused', async () => {
		const { organization, args } = await setup()
		const id = randomUUID().replace(/-/g, '').slice(0, 10)
		const ids = { iosBundleId: `com.keep.a${id}` }
		expect(((await action(args(ids))) as Response).status).toBe(302)
		const [app] = await db
			.insert(CustomerApp)
			.values({
				organizationId: organization.id,
				slug: `app-${randomUUID()}`,
				displayName: 'Published',
				status: 'published',
				publishedAt: new Date(),
			})
			.returning({ id: CustomerApp.id })
		await db.insert(CustomerAppStoreHealth).values({
			appId: app!.id,
			store: 'app_store',
			country: 'us',
			status: 'live',
		})
		staleChecks.on = true
		try {
			expect(
				await action(args({ iosBundleId: `com.keep.b${id}` })),
			).toMatchObject({ data: { reason: 'locked' } })
		} finally {
			staleChecks.on = false
		}
		expect(
			await db
				.select({ status: CustomerAppStoreHealth.status })
				.from(CustomerAppStoreHealth)
				.where(eq(CustomerAppStoreHealth.appId, app!.id)),
		).toEqual([{ status: 'live' }])
	})

	it('refuses a save computed from a binding another save replaced meanwhile', async () => {
		const { organization, args } = await setup()
		const id = randomUUID().replace(/-/g, '').slice(0, 10)
		const x = {
			iosBundleId: `com.cas.x${id}`,
			androidPackage: `com.cas.x${id}`,
		}
		const y = {
			iosBundleId: `com.cas.y${id}`,
			androidPackage: `com.cas.y${id}`,
		}
		expect(((await action(args(x))) as Response).status).toBe(302)
		const [app] = await db
			.insert(CustomerApp)
			.values({
				organizationId: organization.id,
				slug: `app-${randomUUID()}`,
				displayName: 'Draft',
			})
			.returning({ id: CustomerApp.id })
		// Save A (team id only) read X. Before it writes, save B moves the ids
		// to Y and a store read records Y live.
		staleChecks.during = async () => {
			expect(((await action(args(y))) as Response).status).toBe(302)
			await db.insert(CustomerAppStoreHealth).values({
				appId: app!.id,
				store: 'app_store',
				country: 'us',
				status: 'live',
			})
		}
		expect(
			await action(args({ ...x, appleTeamId: 'ABCDE12345' })),
		).toMatchObject({ data: { reason: 'changed' }, init: { status: 400 } })
		expect(staleChecks.during).toBeNull()
		// Y stands with its own health: A did not restore X beside it.
		const stored = await db.query.Organization.findFirst({
			where: eq(Organization.id, organization.id),
		})
		expect(stored?.customerApp).toContain(y.iosBundleId)
		expect(
			await db
				.select({ status: CustomerAppStoreHealth.status })
				.from(CustomerAppStoreHealth)
				.where(eq(CustomerAppStoreHealth.appId, app!.id)),
		).toEqual([{ status: 'live' }])
	})

	it('a save that lost the race to the same new ids deletes nothing', async () => {
		const { organization, args } = await setup()
		const id = randomUUID().replace(/-/g, '').slice(0, 10)
		const x = {
			iosBundleId: `com.same.x${id}`,
			androidPackage: `com.same.x${id}`,
		}
		const y = { ...x, iosBundleId: `com.same.y${id}` }
		expect(((await action(args(x))) as Response).status).toBe(302)
		const [app] = await db
			.insert(CustomerApp)
			.values({
				organizationId: organization.id,
				slug: `app-${randomUUID()}`,
				displayName: 'Draft',
			})
			.returning({ id: CustomerApp.id })
		// Both saves read X and ask for Y: save 1 commits and Y is read live
		// before save 2 commits.
		staleChecks.during = async () => {
			expect(((await action(args(y))) as Response).status).toBe(302)
			await db.insert(CustomerAppStoreHealth).values({
				appId: app!.id,
				store: 'app_store',
				country: 'us',
				status: 'live',
			})
		}
		expect(await action(args(y))).toMatchObject({
			data: { reason: 'changed' },
			init: { status: 400 },
		})
		expect(
			await db
				.select({ status: CustomerAppStoreHealth.status })
				.from(CustomerAppStoreHealth)
				.where(eq(CustomerAppStoreHealth.appId, app!.id)),
		).toEqual([{ status: 'live' }])
	})

	it('denies tenant admins without the platform admin role', async () => {
		const { args } = await setup('user')
		await expect(loader(args())).rejects.toMatchObject({ status: 403 })
		await expect(
			action(args({ iosBundleId: 'com.acme.app' })),
		).rejects.toMatchObject({ status: 403 })
	})
})
