import { randomUUID } from 'node:crypto'
import { AuditAction, auditService } from '@repo/audit'
import {
	authSessionStorage,
	getSessionExpirationDate,
	sessionKey,
} from '@repo/auth'
import {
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

	it('denies tenant admins without the platform admin role', async () => {
		const { args } = await setup('user')
		await expect(loader(args())).rejects.toMatchObject({ status: 403 })
		await expect(
			action(args({ iosBundleId: 'com.acme.app' })),
		).rejects.toMatchObject({ status: 403 })
	})
})
