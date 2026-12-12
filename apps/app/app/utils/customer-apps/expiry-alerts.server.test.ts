import { ConfigFlag, CustomerApp, db, eq, Notification } from '@repo/database'
import { sendEmail } from '@repo/email'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { action as healthJob } from '#app/routes/resources+/jobs.customer-app-health.ts'
import { readLiveEnv } from '#app/utils/env.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { consoleError } from '#tests/setup/setup-test-env.ts'
import {
	addOrganizationMember,
	createTestOrganization,
} from '#tests/test-utils.ts'
import { createMockCustomerAppAdapters } from './adapters.mock.server.ts'
import { setCustomerAppAdapters } from './adapters.select.server.ts'
import {
	CUSTOMER_APP_ALERT_TYPES,
	customerAppAlertKindFromNotificationType,
} from './alerts.ts'
import { notifyDueExpiryAlerts } from './expiry-alerts.server.ts'

vi.mock('@repo/email', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	sendEmail: vi.fn().mockResolvedValue({ status: 'success' }),
}))
vi.mock('#app/utils/sites/kv-cache.server.ts', () => ({
	purgeOrganizationSiteCache: vi.fn(async () => true),
}))

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2031, 5, 1)

afterEach(() => vi.mocked(sendEmail).mockClear())

async function appWithAccount(options: {
	expiresAt: number
	publisher?: 'platform' | 'organization'
	flag?: boolean
}) {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id)
	const [app] = await db
		.insert(CustomerApp)
		.values({
			organizationId: organization.id,
			slug: `exp-${organization.id}`.toLowerCase(),
			displayName: 'Acme',
			publisher: options.publisher ?? 'organization',
			accountSnapshot: JSON.stringify({
				developerAccountExpiresAt: options.expiresAt,
				termsAccepted: true,
				paymentTermsAccepted: true,
				accessOk: true,
			}),
		})
		.returning()
	if (options.flag ?? true) {
		await db.insert(ConfigFlag).values({
			key: 'customer_app.enabled',
			value: true,
			level: 'organization',
			organizationId: organization.id,
		})
	}
	return { user, organization, app: app! }
}

async function notificationsOf(userId: string) {
	return db.select().from(Notification).where(eq(Notification.userId, userId))
}

describe('developer account expiry alerts', () => {
	it('tells the people who run settings 30 days before, once per expiry date', async () => {
		const { user, organization } = await appWithAccount({
			expiresAt: NOW + 20 * DAY,
		})
		await notifyDueExpiryAlerts(NOW)
		await notifyDueExpiryAlerts(NOW + DAY)
		const rows = await notificationsOf(user.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]!.type).toBe(CUSTOMER_APP_ALERT_TYPES.expiring_30)
		expect(customerAppAlertKindFromNotificationType(rows[0]!.type)).toBe(
			'expiring_30',
		)
		expect(JSON.parse(rows[0]!.payload)).toEqual({
			orgSlug: organization.slug,
			kind: 'expiring_30',
		})
		expect(sendEmail).toHaveBeenCalledTimes(1)
		expect(vi.mocked(sendEmail).mock.calls[0]![0]).toMatchObject({
			to: user.email,
		})
	})

	it('retries a failed email on the next run instead of losing it', async () => {
		const { user } = await appWithAccount({ expiresAt: NOW + 6 * DAY })
		vi.mocked(sendEmail).mockRejectedValueOnce(new Error('provider down'))
		// The shared guard stays on: only the expected log is let through.
		consoleError.mockImplementationOnce(() => {})
		expect(await notifyDueExpiryAlerts(NOW)).toMatchObject({
			told: 0,
			sendFailed: 1,
		})
		expect(await notificationsOf(user.id)).toHaveLength(0)
		expect(consoleError).toHaveBeenCalledTimes(1)
		// Logged with ids only, never the address.
		expect(JSON.stringify(consoleError.mock.calls)).toContain(user.id)
		expect(JSON.stringify(consoleError.mock.calls)).not.toContain(user.email)

		vi.mocked(sendEmail).mockResolvedValueOnce({
			status: 'error',
			error: { name: 'rate_limit', message: 'slow down' },
		} as never)
		consoleError.mockImplementationOnce(() => {})
		expect(await notifyDueExpiryAlerts(NOW + DAY)).toMatchObject({
			told: 0,
			sendFailed: 1,
		})
		expect(await notificationsOf(user.id)).toHaveLength(0)
		expect(consoleError).toHaveBeenCalledTimes(2)

		expect(await notifyDueExpiryAlerts(NOW + 2 * DAY)).toMatchObject({
			told: 1,
			sendFailed: 0,
		})
		expect(await notificationsOf(user.id)).toHaveLength(1)
		expect(sendEmail).toHaveBeenCalledTimes(3)
	})

	it('claims at most a budget of alerts per run and continues on the next', async () => {
		const first = await appWithAccount({ expiresAt: NOW + 6 * DAY })
		const second = await appWithAccount({ expiresAt: NOW + 6 * DAY })
		const mine = async () =>
			(await notificationsOf(first.user.id)).length +
			(await notificationsOf(second.user.id)).length
		expect(await notifyDueExpiryAlerts(NOW, { maxClaims: 1 })).toMatchObject({
			deferred: true,
		})
		expect(await mine()).toBe(1)
		await notifyDueExpiryAlerts(NOW + DAY, { maxClaims: 1 })
		expect(await mine()).toBe(2)
		// Alerts already sent are checked again but never repeated.
		await notifyDueExpiryAlerts(NOW + 2 * DAY, { maxClaims: 10 })
		expect(await mine()).toBe(2)
		expect(sendEmail).toHaveBeenCalledTimes(2)
	})

	it('spends the budget only on new claims, not on members already told', async () => {
		const apps = await Promise.all(
			[1, 2, 3].map(() => appWithAccount({ expiresAt: NOW - DAY })),
		)
		// Everyone is told; the expired alerts stay due every day.
		await notifyDueExpiryAlerts(NOW, { maxClaims: 1000 })
		// A new member joins each organization.
		const joined = await Promise.all(
			apps.map(async ({ organization }) => {
				const user = await insertTestUser()
				await addOrganizationMember(user.id, organization.id, 'org_role_admin')
				return user
			}),
		)
		const newlyTold = async () =>
			(await Promise.all(joined.map((user) => notificationsOf(user.id)))).flat()
				.length
		// Members already told cost nothing: the one claim of this run goes
		// to a new member, whatever order the alerts come in.
		await notifyDueExpiryAlerts(NOW + DAY, { maxClaims: 1 })
		expect(await newlyTold()).toBe(1)
		await notifyDueExpiryAlerts(NOW + 2 * DAY, { maxClaims: 2 })
		expect(await newlyTold()).toBe(3)
	})

	it('sends the 7 day and the expired alerts as the date comes closer', async () => {
		const { user } = await appWithAccount({ expiresAt: NOW + 20 * DAY })
		await notifyDueExpiryAlerts(NOW)
		await notifyDueExpiryAlerts(NOW + 14 * DAY)
		await notifyDueExpiryAlerts(NOW + 21 * DAY)
		expect(
			(await notificationsOf(user.id)).map((row) => row.type).sort(),
		).toEqual(
			[
				CUSTOMER_APP_ALERT_TYPES.expired,
				CUSTOMER_APP_ALERT_TYPES.expiring_30,
				CUSTOMER_APP_ALERT_TYPES.expiring_7,
			].sort(),
		)
	})

	it('re-arms after a renewal (a new expiry date)', async () => {
		const { user, app } = await appWithAccount({ expiresAt: NOW + 20 * DAY })
		await notifyDueExpiryAlerts(NOW)
		const renewed = NOW + 385 * DAY
		await db
			.update(CustomerApp)
			.set({
				accountSnapshot: JSON.stringify({
					developerAccountExpiresAt: renewed,
					termsAccepted: true,
					paymentTermsAccepted: true,
					accessOk: true,
				}),
			})
			.where(eq(CustomerApp.id, app.id))
		await notifyDueExpiryAlerts(renewed - 20 * DAY)
		expect(await notificationsOf(user.id)).toHaveLength(2)
	})

	it('says nothing for the platform’s own account, or while the flag is off', async () => {
		const platform = await appWithAccount({
			expiresAt: NOW - DAY,
			publisher: 'platform',
		})
		const flagOff = await appWithAccount({ expiresAt: NOW - DAY, flag: false })
		await notifyDueExpiryAlerts(NOW)
		expect(await notificationsOf(platform.user.id)).toEqual([])
		expect(await notificationsOf(flagOff.user.id)).toEqual([])
	})
})

describe('the daily job route', () => {
	const call = (authorization: string | null, method = 'POST') =>
		healthJob({
			request: new Request(
				'http://localhost/resources/jobs/customer-app-health',
				{
					method,
					headers: authorization ? { Authorization: authorization } : {},
				},
			),
			params: {},
			context: {},
		} as never)

	it('refuses a missing or wrong token before doing anything', async () => {
		const adapters = createMockCustomerAppAdapters()
		setCustomerAppAdapters(adapters)
		try {
			for (const authorization of [null, 'Bearer wrong-token-value']) {
				const outcome = await call(authorization).catch(
					(error: unknown) => error,
				)
				expect(outcome).toBeInstanceOf(Response)
				expect((outcome as Response).status).toBe(401)
			}
			expect(adapters.store.fetches).toBe(0)
		} finally {
			setCustomerAppAdapters(null)
		}
	})

	it('runs with the internal token and answers counts only', async () => {
		setCustomerAppAdapters(createMockCustomerAppAdapters())
		try {
			const response = (await call(
				`Bearer ${readLiveEnv('INTERNAL_COMMAND_TOKEN')}`,
			)) as Response
			expect(response.status).toBe(200)
			const body = (await response.json()) as Record<string, unknown>
			expect(Object.keys(body).sort()).toEqual([
				'alerts',
				'health',
				'success',
				'taps',
				'timestamp',
			])
		} finally {
			setCustomerAppAdapters(null)
		}
	})
})
