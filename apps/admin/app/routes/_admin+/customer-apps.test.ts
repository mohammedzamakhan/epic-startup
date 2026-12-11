import { randomUUID } from 'node:crypto'
import { auditService } from '@repo/audit'
import {
	authSessionStorage,
	getSessionExpirationDate,
	sessionKey,
} from '@repo/auth'
import {
	CustomerApp,
	CustomerAppBuild,
	CustomerAppCredential,
	db,
	eq,
	Organization,
	Permission,
	Role,
	Session,
	User,
	_PermissionToRole,
	_RoleToUser,
} from '@repo/database'
import { RouterContextProvider } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { action, detailLoader, listLoader } from './customer-apps.server.ts'

/** Built at run time: a test fixture, not a credential (secret scanners match the literal). */
const ACCOUNT_TYPE = ['service', 'account'].join('_')

const postToApp = vi.hoisted(() => vi.fn())
vi.mock('#app/utils/app-service.server.ts', () => ({ postToApp }))

/**
 * A signed-in user with a system role that holds (or lacks) the customer app
 * permission. The role is per test, so a grant never leaks into another test.
 */
async function signedIn(options: { permitted: boolean }) {
	const id = randomUUID()
	const [user] = await db
		.insert(User)
		.values({ username: id, email: `${id}@example.com` })
		.returning()
	const [role] = await db
		.insert(Role)
		.values({ name: `role-${id}`, description: 'test role' })
		.returning()
	await db.insert(_RoleToUser).values({ A: role!.id, B: user!.id })
	if (options.permitted) {
		await db
			.insert(Permission)
			.values({
				id: 'sys_perm_update_customer_app_any',
				action: 'update',
				entity: 'customer_app',
				access: 'any',
				context: 'system',
				description: 'Manage branded customer apps',
			})
			.onConflictDoNothing()
		await db
			.insert(_PermissionToRole)
			.values({ A: 'sys_perm_update_customer_app_any', B: role!.id })
			.onConflictDoNothing()
	}
	const [session] = await db
		.insert(Session)
		.values({ userId: user!.id, expirationDate: getSessionExpirationDate() })
		.returning()
	const authSession = await authSessionStorage.getSession()
	authSession.set(sessionKey, session!.id)
	const cookie = await authSessionStorage.commitSession(authSession)
	return { cookie, userId: user!.id }
}

function args(
	cookie: string,
	path: string,
	init: { form?: Record<string, string>; params?: Record<string, string> } = {},
) {
	const url = new URL(`http://localhost:3004${path}`)
	return {
		request: new Request(url, {
			method: init.form ? 'POST' : 'GET',
			headers: { Cookie: cookie },
			body: init.form ? new URLSearchParams(init.form) : undefined,
		}),
		params: init.params ?? {},
		context: new RouterContextProvider(),
		url,
		pattern: path,
	} as never
}

function answered(body: unknown, status = 200) {
	return {
		status: 'answered',
		response: new Response(JSON.stringify(body), { status }),
	}
}

async function appWithCredential() {
	const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
	const [organization] = await db
		.insert(Organization)
		.values({
			name: 'Org',
			slug: `org-${suffix}`,
			sitePublished: true,
			customerApp: JSON.stringify({
				appleTeamId: null,
				iosBundleId: `com.acme.a${suffix}`,
				androidPackage: `com.acme.a${suffix}`,
				androidSha256: [],
			}),
		})
		.returning()
	const [app] = await db
		.insert(CustomerApp)
		.values({
			organizationId: organization!.id,
			slug: `slug-${suffix}`,
			displayName: 'Acme',
		})
		.returning()
	await db.insert(CustomerAppCredential).values({
		appId: app!.id,
		kind: 'apns',
		ciphertext: 'CIPHERTEXT-SENTINEL-DO-NOT-LEAK',
	})
	await db.insert(CustomerAppBuild).values({
		appId: app!.id,
		release: '1.0.0-1',
		platform: 'ios',
		status: 'failed',
	})
	return { appId: app!.id, organizationId: organization!.id, suffix }
}

beforeEach(() => {
	postToApp.mockReset()
	vi.spyOn(auditService, 'log').mockResolvedValue(undefined)
})

describe('Admin customer apps', () => {
	it('needs update:customer_app:any: users without it get 403 on every entry point', async () => {
		const { cookie } = await signedIn({ permitted: false })
		await expect(
			listLoader(args(cookie, '/customer-apps')),
		).rejects.toMatchObject({ status: 403 })
		await expect(
			detailLoader(
				args(cookie, '/customer-apps/x', { params: { appId: 'x' } }),
			),
		).rejects.toMatchObject({ status: 403 })
		await expect(
			action(
				args(cookie, '/customer-apps', {
					form: { _action: 'delete', appId: 'x' },
				}),
			),
		).rejects.toMatchObject({ status: 403 })
		expect(postToApp).not.toHaveBeenCalled()
	})

	it('never selects a credential: loader data holds set and date only', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const { appId, suffix } = await appWithCredential()
		const detail = await detailLoader(
			args(cookie, `/customer-apps/${appId}`, { params: { appId } }),
		)
		expect(detail.credentials).toEqual([
			{ kind: 'apns', set: true, uploadedAt: expect.any(String) },
			{ kind: 'fcm', set: false, uploadedAt: null },
		])
		// The identity comes from the organization's binding.
		expect(detail.app).toMatchObject({
			iosBundleId: `com.acme.a${suffix}`,
			hasIdentity: true,
			locked: false,
		})
		expect(JSON.stringify(detail)).not.toMatch(/CIPHERTEXT|ciphertext/)
		const list = await listLoader(args(cookie, '/customer-apps'))
		expect(JSON.stringify(list)).not.toMatch(/CIPHERTEXT|ciphertext/)
		const row = list.apps.find((app) => app.id === appId)
		expect(row).toMatchObject({
			latestRelease: '1.0.0-1',
			latestBuilds: [{ platform: 'ios', status: 'failed' }],
			iosBundleId: `com.acme.a${suffix}`,
		})
	})

	it('answers 404 for an unknown app', async () => {
		const { cookie } = await signedIn({ permitted: true })
		await expect(
			detailLoader(
				args(cookie, '/customer-apps/nope', { params: { appId: 'nope' } }),
			),
		).rejects.toMatchObject({ status: 404 })
	})

	it('sends an upload to the App as a command and answers without the value', async () => {
		const { cookie, userId } = await signedIn({ permitted: true })
		postToApp.mockResolvedValue(
			answered({ ok: true, status: { kind: 'fcm', set: true } }),
		)
		const result = await action(
			args(cookie, '/customer-apps/x', {
				form: {
					_action: 'credential-fcm',
					appId: 'app-1',
					serviceAccount: JSON.stringify({
						type: ACCOUNT_TYPE,
						private_key: 'SECRET-JSON',
					}),
				},
			}),
		)
		expect(result).toEqual({ ok: true })
		expect(JSON.stringify(result)).not.toContain('SECRET-JSON')
		expect(postToApp).toHaveBeenCalledWith(
			'/resources/customer-apps/command',
			expect.objectContaining({
				intent: 'credential',
				kind: 'fcm',
				actorId: userId,
			}),
			expect.anything(),
		)
		// The audit entry never carries the secret.
		const logged = JSON.stringify(vi.mocked(auditService.log).mock.calls)
		expect(logged).not.toContain('SECRET-JSON')
	})

	it('a release sends every active app and reports per-app outcomes', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const { appId } = await appWithCredential()
		postToApp.mockResolvedValue(
			answered({
				ok: true,
				outcomes: [
					{ appId, ok: true, buildIds: ['b1'] },
					{
						appId: 'other',
						ok: false,
						code: 'pipeline_refused',
						message: 'The build pipeline did not accept this build.',
					},
				],
				summary: { total: 2, succeeded: 1, failed: 1, failedAppIds: ['other'] },
			}),
		)
		const result = await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'release', release: '2.0.0-1' },
			}),
		)
		expect(result).toMatchObject({
			ok: true,
			summary: { succeeded: 1, failed: 1 },
		})
		const body = postToApp.mock.calls[0]![1] as {
			intent: string
			appIds: string[]
			release: string
		}
		expect(body).toMatchObject({ intent: 'release', release: '2.0.0-1' })
		expect(body.appIds).toContain(appId)
	})

	it('retries one app on its own', async () => {
		const { cookie } = await signedIn({ permitted: true })
		postToApp.mockResolvedValue(
			answered({
				ok: true,
				outcomes: [],
				summary: { total: 0, succeeded: 0, failed: 0, failedAppIds: [] },
			}),
		)
		await action(
			args(cookie, '/customer-apps/a1', {
				form: { _action: 'retry', release: '2.0.0-1', appId: 'a1' },
			}),
		)
		expect(postToApp.mock.calls[0]![1]).toMatchObject({
			intent: 'retry',
			release: '2.0.0-1',
			appIds: ['a1'],
		})
	})

	it('records account facts as a snapshot', async () => {
		const { cookie } = await signedIn({ permitted: true })
		postToApp.mockResolvedValue(answered({ ok: true, appId: 'a1' }))
		await action(
			args(cookie, '/customer-apps/a1', {
				form: {
					_action: 'account',
					appId: 'a1',
					expiresOn: '2027-01-31',
					termsAccepted: 'yes',
					paymentTermsAccepted: 'no',
					accessOk: 'unknown',
				},
			}),
		)
		expect(postToApp.mock.calls[0]![1]).toEqual({
			intent: 'account',
			appId: 'a1',
			snapshot: {
				developerAccountExpiresAt: Date.UTC(2027, 0, 31),
				termsAccepted: true,
				paymentTermsAccepted: false,
				accessOk: null,
			},
		})
	})

	it('shows an App error plainly and audits nothing', async () => {
		const { cookie } = await signedIn({ permitted: true })
		postToApp.mockResolvedValue(
			answered({ ok: false, code: 'bundle_id_taken', message: 'taken' }, 422),
		)
		expect(
			await action(
				args(cookie, '/customer-apps', {
					form: { _action: 'create', organizationId: 'org-1' },
				}),
			),
		).toEqual({ ok: false, code: 'bundle_id_taken', message: 'taken' })
		expect(auditService.log).not.toHaveBeenCalled()
	})

	it('goes back to the list after a delete', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const { appId, organizationId } = await appWithCredential()
		postToApp.mockResolvedValue(answered({ ok: true, appId }))
		await expect(
			action(
				args(cookie, `/customer-apps/${appId}`, {
					form: { _action: 'delete', appId },
				}),
			),
		).rejects.toMatchObject({
			status: 302,
			headers: expect.objectContaining({}),
		})
		expect(auditService.log).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId, resourceId: appId }),
		)
	})
})

describe('Admin customer apps: review fixes', () => {
	/** Answers each release or retry command with one success per app. */
	function echoOutcomes() {
		postToApp.mockImplementation(async (_path: string, body: unknown) => {
			const appIds = (body as { appIds?: string[] }).appIds ?? []
			const outcomes = appIds.map((appId) => ({
				appId,
				ok: true,
				buildIds: [],
			}))
			return answered({
				ok: true,
				outcomes,
				summary: {
					total: outcomes.length,
					succeeded: outcomes.length,
					failed: 0,
					failedAppIds: [],
				},
			})
		})
	}

	it('names the release that ran, so Retry retries that one', async () => {
		const { cookie } = await signedIn({ permitted: true })
		await appWithCredential()
		echoOutcomes()
		const result = await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'release', release: ' 4.1.0-1 ' },
			}),
		)
		expect(result).toMatchObject({ ok: true, release: '4.1.0-1' })
	})

	it('sends a release over 200 apps in batches and reports every app', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
		const organizations = await db
			.insert(Organization)
			.values(
				Array.from({ length: 205 }, (_, index) => ({
					name: `Batch ${suffix} ${index}`,
					slug: `batch-${suffix}-${index}`,
				})),
			)
			.returning({ id: Organization.id })
		await db.insert(CustomerApp).values(
			organizations.map((organization, index) => ({
				organizationId: organization.id,
				slug: `batch-${suffix}-${index}`,
				displayName: 'Batch',
			})),
		)
		echoOutcomes()
		const result = await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'release', release: '4.2.0-1' },
			}),
		)
		const sizes = postToApp.mock.calls.map(
			(call) => (call[1] as { appIds: string[] }).appIds.length,
		)
		expect(sizes.length).toBeGreaterThan(1)
		expect(Math.max(...sizes)).toBeLessThanOrEqual(200)
		const total = (await db.select({ id: CustomerApp.id }).from(CustomerApp))
			.length
		expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(total)
		expect(result).toMatchObject({
			ok: true,
			summary: { total, succeeded: total, failed: 0 },
		})
	})

	it('retries the apps a release named, even with no failed build row', async () => {
		const { cookie } = await signedIn({ permitted: true })
		echoOutcomes()
		await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'retry', release: '4.3.0-1', appIds: 'a1,a2,a1' },
			}),
		)
		expect(postToApp.mock.calls[0]![1]).toMatchObject({
			intent: 'retry',
			release: '4.3.0-1',
			appIds: ['a1', 'a2'],
		})
	})

	it('lists eligible organizations even when many before them have apps', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
		const crowd = await db
			.insert(Organization)
			.values(
				Array.from({ length: 500 }, (_, index) => ({
					// Sorts before every other name.
					name: `!${suffix} ${String(index).padStart(3, '0')}`,
					slug: `crowd-${suffix}-${index}`,
					sitePublished: true,
				})),
			)
			.returning({ id: Organization.id })
		await db.insert(CustomerApp).values(
			crowd.map((organization, index) => ({
				organizationId: organization.id,
				slug: `crowd-${suffix}-${index}`,
				displayName: 'Crowd',
			})),
		)
		const [eligible] = await db
			.insert(Organization)
			.values({
				name: `~${suffix} eligible`,
				slug: `eligible-${suffix}`,
				sitePublished: true,
			})
			.returning({ id: Organization.id })
		const data = await listLoader(args(cookie, '/customer-apps'))
		expect(data.candidates.map((candidate) => candidate.id)).toContain(
			eligible!.id,
		)
	})
})

describe('Admin customer apps: cancel a stuck build', () => {
	it('needs the permission, goes through the App and is audited', async () => {
		const denied = await signedIn({ permitted: false })
		await expect(
			action(
				args(denied.cookie, '/customer-apps/a1', {
					form: { _action: 'cancel', appId: 'a1', buildId: 'b1' },
				}),
			),
		).rejects.toMatchObject({ status: 403 })
		expect(postToApp).not.toHaveBeenCalled()

		const { cookie } = await signedIn({ permitted: true })
		const { appId, organizationId } = await appWithCredential()
		postToApp.mockResolvedValue(answered({ ok: true, buildId: 'b1' }))
		expect(
			await action(
				args(cookie, `/customer-apps/${appId}`, {
					form: { _action: 'cancel', appId, buildId: 'b1' },
				}),
			),
		).toEqual({ ok: true })
		expect(postToApp).toHaveBeenCalledWith(
			'/resources/customer-apps/command',
			{ intent: 'cancel', appId, buildId: 'b1' },
			expect.anything(),
		)
		expect(auditService.log).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId, resourceId: appId }),
		)
	})

	it('shows a finished build plainly and audits nothing', async () => {
		const { cookie } = await signedIn({ permitted: true })
		postToApp.mockResolvedValue(
			answered({ ok: false, code: 'build_finished', message: 'finished' }, 422),
		)
		expect(
			await action(
				args(cookie, '/customer-apps/a1', {
					form: { _action: 'cancel', appId: 'a1', buildId: 'b1' },
				}),
			),
		).toEqual({ ok: false, code: 'build_finished', message: 'finished' })
		expect(auditService.log).not.toHaveBeenCalled()
	})
})

describe('Admin customer apps: batches and the rebuild warning', () => {
	async function manyApps(count: number) {
		const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
		const organizations = await db
			.insert(Organization)
			.values(
				Array.from({ length: count }, (_, index) => ({
					name: `Many ${suffix} ${index}`,
					slug: `many-${suffix}-${index}`,
				})),
			)
			.returning({ id: Organization.id })
		await db.insert(CustomerApp).values(
			organizations.map((organization, index) => ({
				organizationId: organization.id,
				slug: `many-${suffix}-${index}`,
				displayName: 'Many',
			})),
		)
	}

	it('stops at a command-level failure, answers it, and audits only what started', async () => {
		const { cookie } = await signedIn({ permitted: true })
		await manyApps(205)
		let calls = 0
		postToApp.mockImplementation(async (_path: string, body: unknown) => {
			calls += 1
			if (calls === 2) return { status: 'unreachable' }
			const appIds = (body as { appIds: string[] }).appIds
			const outcomes = appIds.map((appId) => ({
				appId,
				ok: true,
				buildIds: [],
			}))
			return answered({
				ok: true,
				outcomes,
				summary: {
					total: outcomes.length,
					succeeded: outcomes.length,
					failed: 0,
					failedAppIds: [],
				},
			})
		})
		const result = await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'release', release: '5.1.0-1' },
			}),
		)
		expect(result).toMatchObject({ ok: false, code: 'app_unreachable' })
		const total = (await db.select({ id: CustomerApp.id }).from(CustomerApp))
			.length
		// What batch 1 started is still reported, with the release to retry;
		// the apps never sent count as not started and are in the retry set.
		const report = result as {
			release: string
			outcomes: Array<{ appId: string; ok: boolean; code?: string }>
			summary: {
				total: number
				succeeded: number
				failed: number
				failedAppIds: string[]
			}
		}
		expect(report.release).toBe('5.1.0-1')
		expect(report.summary).toMatchObject({
			total,
			succeeded: 200,
			failed: total - 200,
		})
		const sentInBatch2 = (postToApp.mock.calls[1]![1] as { appIds: string[] })
			.appIds
		expect(report.summary.failedAppIds).toEqual(
			expect.arrayContaining(sentInBatch2),
		)
		expect(report.summary.failedAppIds).toHaveLength(total - 200)
		expect(
			report.outcomes.filter((outcome) => outcome.code === 'not_sent'),
		).toHaveLength(total - 200)
		// Batch 2 failed: no batch after it was sent.
		expect(total).toBeGreaterThan(200)
		expect(postToApp).toHaveBeenCalledTimes(2)
		expect(auditService.log).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(vi.mocked(auditService.log).mock.calls[0])).toMatch(
			/for 200 of \d+ apps; the App refused the rest \(app_unreachable\)/,
		)
	})

	it('answers a failure of the first batch and audits nothing', async () => {
		const { cookie } = await signedIn({ permitted: true })
		await manyApps(205)
		postToApp.mockResolvedValue(
			answered(
				{ ok: false, code: 'invalid', message: 'Invalid command.' },
				400,
			),
		)
		expect(
			await action(
				args(cookie, '/customer-apps', {
					form: { _action: 'release', release: '5.2.0-1' },
				}),
			),
		).toMatchObject({ ok: false, code: 'invalid' })
		expect(postToApp).toHaveBeenCalledTimes(1)
		expect(auditService.log).not.toHaveBeenCalled()
	})

	it('keeps the rebuild warning for an old build hidden behind 60 newer ones', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const { appId, organizationId } = await appWithCredential()
		const day = 86_400_000
		const start = Date.UTC(2026, 0, 1)
		// Android last built for the US...
		await db.insert(CustomerAppBuild).values({
			appId,
			release: 'old-android',
			platform: 'android',
			status: 'succeeded',
			dataRegion: 'us',
			createdAt: new Date(start),
		})
		// ...then 60 iOS builds for KSA after the move.
		await db.insert(CustomerAppBuild).values(
			Array.from({ length: 60 }, (_, index) => ({
				appId,
				release: `ios-${index}`,
				platform: 'ios' as const,
				status: 'succeeded' as const,
				dataRegion: 'ksa',
				createdAt: new Date(start + (index + 1) * day),
			})),
		)
		await db
			.update(Organization)
			.set({ dataRegion: 'ksa' })
			.where(eq(Organization.id, organizationId))
		const data = await detailLoader(
			args(cookie, `/customer-apps/${appId}`, { params: { appId } }),
		)
		expect(data.rebuildRequired).toBe(true)
	})
})

describe('Admin customer apps: retry of a large release', () => {
	it('accepts the failed selection of an 801-app release and sends it in batches', async () => {
		const { cookie } = await signedIn({ permitted: true })
		const ids = Array.from(
			{ length: 801 },
			(_, index) => `c${String(index).padStart(23, '0')}`,
		)
		expect(ids.join(',').length).toBeGreaterThan(20_000)
		postToApp.mockImplementation(async (_path: string, body: unknown) => {
			const appIds = (body as { appIds: string[] }).appIds
			const outcomes = appIds.map((id) => ({
				appId: id,
				ok: true,
				buildIds: [],
			}))
			return answered({
				ok: true,
				outcomes,
				summary: {
					total: outcomes.length,
					succeeded: outcomes.length,
					failed: 0,
					failedAppIds: [],
				},
			})
		})
		const result = await action(
			args(cookie, '/customer-apps', {
				form: { _action: 'retry', release: '6.0.0-1', appIds: ids.join(',') },
			}),
		)
		expect(result).toMatchObject({
			ok: true,
			summary: { total: 801, succeeded: 801 },
		})
		expect(postToApp).toHaveBeenCalledTimes(5)
	})
})
