import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExpoPushProvider, MockPushProvider } from '@repo/common/expo-push'
import { brand } from '@repo/config/brand'
import {
	fetchOciEngagementEvents,
	isOciEngagementLoggingConfigured,
} from '@repo/email'
import { sendSms } from '@repo/sms'
import {
	customers,
	customerSubscriptions,
	destroyTenantDb,
	getTenantDb,
	marketingCampaigns,
	marketingMessages,
	provisionTenantDb,
	type TenantDatabase,
} from '@repo/tenant-db'
import { getBroadcastHourlyCap } from '../lib/rate-limit.ts'
import { syncEnvFromProcess } from '../lib/secrets.ts'
import { sendTenantEmail } from '../lib/tenant-email.ts'
import { operatorRoutes } from '../routes/operator.ts'
import {
	BROADCAST_MAX_FAILURES,
	BROADCAST_STALE_MS,
	broadcastLease,
	dispatchBroadcast,
	nextBroadcastWakeAt,
	runBroadcastTick,
	startBroadcastTickForOrg,
} from './broadcast-dispatch.ts'
import {
	registerDevice,
	setCustomerPushProvider,
	setMarketingPreference,
} from './customer-push.ts'
import {
	emailConsentHash,
	loadBroadcastAudience,
	setCustomerSubscription,
} from './marketing-audience.ts'

vi.mock('@repo/email', () => ({
	getOciMarketingMetrics: vi.fn().mockResolvedValue(null),
	isOciEngagementLoggingConfigured: vi.fn().mockReturnValue(false),
	fetchOciEngagementEvents: vi.fn().mockResolvedValue([]),
}))
vi.mock('./marketing-audience.ts', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('./marketing-audience.ts')>()
	return {
		...actual,
		loadBroadcastAudience: vi.fn(actual.loadBroadcastAudience),
	}
})
vi.mock('@repo/sms', () => ({
	sendSms: vi.fn().mockResolvedValue({ success: true }),
}))
vi.mock('../lib/rate-limit.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../lib/rate-limit.ts')>()
	return {
		...actual,
		getBroadcastHourlyCap: vi.fn(actual.getBroadcastHourlyCap),
	}
})
vi.mock('../lib/tenant-email.ts', () => ({
	sendTenantEmail: vi.fn().mockResolvedValue({ status: 'success' }),
}))

const orgId = 'clw9x0a12000008l00bcast01'
const operatorSecret = 'test-operator-secret-123456789'

async function emailCustomers(db: TenantDatabase, n: number) {
	const rows = await db
		.insert(customers)
		.values(
			Array.from({ length: n }, (_, i) => ({
				name: `C${String(i).padStart(3, '0')}`,
				email: `c${String(i).padStart(3, '0')}@example.com`,
			})),
		)
		.returning()
	await db.insert(customerSubscriptions).values(
		rows.map((c) => ({
			customerId: c.id,
			topic: 'marketing' as const,
			channel: 'email' as const,
			source: 'signup' as const,
			subscribedAt: new Date(),
			confirmedEmailHash: emailConsentHash(c.email!),
		})),
	)
	return rows.sort((a, b) => a.id.localeCompare(b.id))
}

async function smsCustomers(db: TenantDatabase, n: number) {
	const rows = await db
		.insert(customers)
		.values(
			Array.from({ length: n }, (_, i) => ({
				name: `S${i}`,
				phone: `+1555000${String(i).padStart(4, '0')}`,
				phoneVerified: true,
			})),
		)
		.returning()
	await db.insert(customerSubscriptions).values(
		rows.map((c) => ({
			customerId: c.id,
			topic: 'marketing' as const,
			channel: 'sms' as const,
			source: 'signup' as const,
			subscribedAt: new Date(),
		})),
	)
	return rows
}

async function campaign(
	db: TenantDatabase,
	values: Partial<typeof marketingCampaigns.$inferInsert> = {},
) {
	const id = randomUUID()
	await db.insert(marketingCampaigns).values({
		id,
		name: 'Promo',
		channel: 'email',
		subject: 'Hi',
		content: 'Hello {{customer.name}}',
		status: 'Processing',
		segmentationRules: JSON.stringify({ audience: 'all' }),
		...values,
	})
	return id
}

async function getCampaign(db: TenantDatabase, id: string) {
	return db
		.select()
		.from(marketingCampaigns)
		.where(eq(marketingCampaigns.id, id))
		.get()
}

async function messagesOf(db: TenantDatabase, id: string) {
	return db
		.select()
		.from(marketingMessages)
		.where(eq(marketingMessages.campaignId, id))
		.all()
}

function emailedTo() {
	return vi.mocked(sendTenantEmail).mock.calls.map(([input]) => input.to)
}

describe('broadcast dispatch', () => {
	let tempDir: string
	const savedCap = process.env.GLOBAL_SMS_CAP

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-api-bcast-'))
		process.env.TENANT_DB_DIR = tempDir
		process.env.DATA_REGION = 'us'
		process.env.AUTH_HMAC_SECRET = 'test-hmac-secret-123456789'
		process.env.TENANT_OPERATOR_TOKEN = operatorSecret
		await provisionTenantDb(orgId)
		vi.mocked(sendTenantEmail).mockReset()
		vi.mocked(sendTenantEmail).mockResolvedValue({
			status: 'success',
		} as never)
		vi.mocked(sendSms).mockClear()
	})

	afterEach(async () => {
		if (savedCap === undefined) delete process.env.GLOBAL_SMS_CAP
		else process.env.GLOBAL_SMS_CAP = savedCap
		await destroyTenantDb(orgId).catch(() => {})
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it('resumes a stale Processing broadcast, sending only to customers without a message', async () => {
		const db = await getTenantDb(orgId)
		const [done, inFlight, todo] = await emailCustomers(db, 3)
		const now = Date.now()
		const id = await campaign(db, {
			updatedAt: new Date(now - BROADCAST_STALE_MS - 60_000),
		})
		await db.insert(marketingMessages).values([
			{
				id: randomUUID(),
				campaignId: id,
				customerId: done!.id,
				status: 'Sent',
			},
			// The dispatch died mid-send: this one may have gone out.
			{
				id: randomUUID(),
				campaignId: id,
				customerId: inFlight!.id,
				status: 'Processing',
			},
		])

		const result = await runBroadcastTick(orgId, db, now)

		expect(result.outcomes).toEqual(['completed'])
		expect(emailedTo()).toEqual([todo!.email])
		expect((await getCampaign(db, id))?.status).toBe('Completed')
		const byCustomer = Object.fromEntries(
			(await messagesOf(db, id)).map((m) => [m.customerId, m.status]),
		)
		expect(byCustomer).toEqual({
			[done!.id]: 'Sent',
			[inFlight!.id]: 'Unknown',
			[todo!.id]: 'Sent',
		})
	})

	it('two dispatches of one campaign running at once send once per customer', async () => {
		const db = await getTenantDb(orgId)
		const people = await emailCustomers(db, 30)
		const now = Date.now()
		const lease = broadcastLease(now)
		const id = await campaign(db, { updatedAt: lease })

		// Both hold the same lease (the heartbeat stays in one second), so the
		// lease alone does not keep them apart.
		const outcomes = await Promise.all([
			dispatchBroadcast(orgId, id, lease, { now: () => now }),
			dispatchBroadcast(orgId, id, lease, { now: () => now }),
		])

		expect(outcomes).toContain('completed')
		expect([...emailedTo()].sort()).toEqual(
			people.map((person) => person.email).sort(),
		)
		expect(await messagesOf(db, id)).toHaveLength(30)
	})

	it('does not resume a Processing broadcast whose dispatcher is alive', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const now = Date.now()
		const id = await campaign(db, { updatedAt: new Date(now - 60_000) })

		const result = await runBroadcastTick(orgId, db, now)

		expect(result.claimed).toBe(0)
		expect(emailedTo()).toEqual([])
		expect((await getCampaign(db, id))?.status).toBe('Processing')
	})

	it('a re-send reaches only those who did not open, and fails without open data', async () => {
		const db = await getTenantDb(orgId)
		const [opened, quiet] = await emailCustomers(db, 2)
		const original = await campaign(db, { status: 'Completed' })
		await db.insert(marketingMessages).values([
			{
				campaignId: original,
				customerId: opened!.id,
				channel: 'email',
				status: 'Sent',
				openedAt: new Date(),
			},
			{
				campaignId: original,
				customerId: quiet!.id,
				channel: 'email',
				status: 'Sent',
			},
		])

		// No engagement logging: "not opened" cannot be known, so nothing is sent.
		const off = broadcastLease(Date.now())
		const failedId = await campaign(db, {
			updatedAt: off,
			retargetOfCampaignId: await campaign(db, { status: 'Completed' }),
		})
		expect(await dispatchBroadcast(orgId, failedId, off)).toBe('failed')
		expect((await getCampaign(db, failedId))?.status).toBe('Failed')
		expect(emailedTo()).toEqual([])

		vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(true)
		try {
			const lease = broadcastLease(Date.now() + 5_000)
			const id = await campaign(db, {
				updatedAt: lease,
				retargetOfCampaignId: original,
			})
			expect(await dispatchBroadcast(orgId, id, lease)).toBe('completed')
			expect(emailedTo()).toEqual([quiet!.email])
		} finally {
			vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(false)
		}
	})

	it('a re-send whose open-data sync keeps failing counts toward the failure cap', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const original = await campaign(db, { status: 'Completed' })
		vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(true)
		vi.mocked(fetchOciEngagementEvents).mockRejectedValue(new Error('down'))
		try {
			const lease = broadcastLease(Date.now())
			const id = await campaign(db, {
				updatedAt: lease,
				retargetOfCampaignId: original,
				dispatchFailures: BROADCAST_MAX_FAILURES - 1,
			})
			expect(await dispatchBroadcast(orgId, id, lease)).toBe('failed')
			expect((await getCampaign(db, id))?.status).toBe('Failed')
			expect(emailedTo()).toEqual([])
		} finally {
			vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(false)
			vi.mocked(fetchOciEngagementEvents).mockResolvedValue([])
		}
	})

	it('a re-send of an old broadcast asks for no more than 14 days of opens', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const original = await campaign(db, {
			status: 'Completed',
			createdAt: new Date(Date.now() - 40 * 24 * 3_600_000),
		})
		vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(true)
		vi.mocked(fetchOciEngagementEvents).mockClear()
		try {
			const lease = broadcastLease(Date.now())
			const id = await campaign(db, {
				updatedAt: lease,
				retargetOfCampaignId: original,
			})
			await dispatchBroadcast(orgId, id, lease)
			const asked = vi.mocked(fetchOciEngagementEvents).mock.calls[0]![0]
			expect(asked?.lookbackHours).toBe(14 * 24)
		} finally {
			vi.mocked(isOciEngagementLoggingConfigured).mockReturnValue(false)
		}
	})

	it('a dispatcher that lost its lease stops before sending', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 2)
		const now = Date.now()
		const id = await campaign(db, { updatedAt: broadcastLease(now) })

		// Someone else holds the campaign now (a different heartbeat value).
		const outcome = await dispatchBroadcast(
			orgId,
			id,
			broadcastLease(now - 3_600_000),
		)

		expect(outcome).toBe('lost_lease')
		expect(emailedTo()).toEqual([])
	})

	it('creates a future broadcast as Scheduled and the tick sends it once due', async () => {
		process.env.JWT_SECRET = operatorSecret
		const db = await getTenantDb(orgId)
		const [customer] = await emailCustomers(db, 1)
		const token = await new SignJWT({
			orgId,
			role: 'operator',
			canUpdate: true,
		})
			.setProtectedHeader({ alg: 'HS256' })
			.setAudience('tenant-api-operator')
			.setIssuer(brand.shortName)
			.setExpirationTime('1h')
			.sign(new TextEncoder().encode(operatorSecret))
		const app = new Hono()
		app.route('/operator', operatorRoutes)
		const scheduledAt = new Date(Date.now() + 3_600_000)

		const res = await app.request('/operator/marketing/campaigns', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				name: 'Later',
				channel: 'email',
				subject: 'Hi',
				content: 'Hello',
				audience: 'all',
				scheduledAt: scheduledAt.toISOString(),
			}),
		})
		expect(res.status).toBe(200)
		const { campaignId } = (await res.json()) as { campaignId: string }

		// Not yet due.
		await runBroadcastTick(orgId, db, Date.now())
		expect(emailedTo()).toEqual([])

		const result = await runBroadcastTick(
			orgId,
			db,
			scheduledAt.getTime() + 1000,
		)
		expect(result.outcomes).toEqual(['completed'])
		expect(emailedTo()).toEqual([customer!.email])
		expect((await getCampaign(db, campaignId))?.status).toBe('Completed')
	})

	it('never sends a Draft, even one with a past scheduled time', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const now = Date.now()
		const id = await campaign(db, {
			status: 'Draft',
			scheduledAt: new Date(now - 60_000),
		})

		const result = await runBroadcastTick(orgId, db, now)

		expect(result.claimed).toBe(0)
		expect(emailedTo()).toEqual([])
		expect((await getCampaign(db, id))?.status).toBe('Draft')
		expect(await nextBroadcastWakeAt(db, now)).toBeNull()
	})

	it('leaves a broadcast Processing after an unexpected error, and resumes it', async () => {
		const db = await getTenantDb(orgId)
		const [customer] = await emailCustomers(db, 1)
		const now = Date.now()
		const id = await campaign(db, { updatedAt: broadcastLease(now) })
		vi.mocked(getBroadcastHourlyCap).mockImplementationOnce(() => {
			throw new Error('storage blip')
		})

		expect(await dispatchBroadcast(orgId, id, broadcastLease(now))).toBe(
			'retry',
		)
		expect((await getCampaign(db, id))?.status).toBe('Processing')
		expect(emailedTo()).toEqual([])

		const later = now + BROADCAST_STALE_MS + 1000
		const result = await runBroadcastTick(orgId, db, later)
		expect(result.outcomes).toEqual(['completed'])
		expect(emailedTo()).toEqual([customer!.email])
	})

	it('a dispatcher that lost its lease does not count a failure', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const now = Date.now()
		// Another dispatcher holds the campaign now (a newer lease).
		const id = await campaign(db, {
			dispatchFailures: BROADCAST_MAX_FAILURES - 1,
			updatedAt: broadcastLease(now),
		})
		vi.mocked(getBroadcastHourlyCap).mockImplementationOnce(() => {
			throw new Error('storage blip')
		})

		expect(
			await dispatchBroadcast(orgId, id, broadcastLease(now - 60_000)),
		).toBe('lost_lease')
		const stored = await getCampaign(db, id)
		expect(stored?.status).toBe('Processing')
		expect(stored?.dispatchFailures).toBe(BROADCAST_MAX_FAILURES - 1)
	})

	it('fails a broadcast after repeated errors, and a sent batch resets the count', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		const now = Date.now()
		const id = await campaign(db, {
			dispatchFailures: BROADCAST_MAX_FAILURES - 1,
			updatedAt: broadcastLease(now),
		})
		vi.mocked(getBroadcastHourlyCap).mockImplementationOnce(() => {
			throw new Error('storage blip')
		})

		expect(await dispatchBroadcast(orgId, id, broadcastLease(now))).toBe(
			'failed',
		)
		expect((await getCampaign(db, id))?.status).toBe('Failed')

		const recovering = await campaign(db, {
			dispatchFailures: BROADCAST_MAX_FAILURES - 1,
			updatedAt: broadcastLease(now),
		})
		expect(
			await dispatchBroadcast(orgId, recovering, broadcastLease(now)),
		).toBe('completed')
		expect((await getCampaign(db, recovering))?.dispatchFailures).toBe(0)
	})

	it('the tick pass claims a due broadcast and sends it detached, without holding the tick', async () => {
		const db = await getTenantDb(orgId)
		const [customer] = await emailCustomers(db, 1)
		const now = Date.now()
		const id = await campaign(db, {
			status: 'Scheduled',
			scheduledAt: new Date(now - 60_000),
		})
		let releaseSend!: () => void
		vi.mocked(sendTenantEmail).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseSend = () => resolve({ status: 'success' } as never)
				}),
		)
		const detached: Promise<unknown>[] = []

		const result = await startBroadcastTickForOrg(orgId, {
			now,
			runDetached: (task) => detached.push(task),
		})

		// The pass returned while the send is still in flight.
		expect(result?.claimed).toBe(1)
		expect(detached).toHaveLength(1)
		expect((await getCampaign(db, id))?.status).toBe('Processing')
		await vi.waitFor(() => expect(emailedTo()).toEqual([customer!.email]))
		releaseSend()
		await Promise.all(detached)
		expect((await getCampaign(db, id))?.status).toBe('Completed')
		// A second pass right away finds nothing to claim.
		expect(
			(await startBroadcastTickForOrg(orgId, { now: now + 1000 }))?.claimed,
		).toBe(0)
	})

	it('reports when the tick next has broadcast work', async () => {
		const db = await getTenantDb(orgId)
		const now = Date.now()
		expect(await nextBroadcastWakeAt(db, now)).toBeNull()

		const at = new Date(Math.floor((now + 3_600_000) / 1000) * 1000)
		await campaign(db, { status: 'Scheduled', scheduledAt: at })
		expect(await nextBroadcastWakeAt(db, now)).toBe(at.getTime())

		// A send in progress is looked at again once its lease could go stale.
		const lease = broadcastLease(now)
		await campaign(db, { status: 'Processing', updatedAt: lease })
		expect(await nextBroadcastWakeAt(db, now)).toBe(
			lease.getTime() + BROADCAST_STALE_MS + 1000,
		)
	})

	it('counts every recipient against the durable hourly cap', async () => {
		process.env.GLOBAL_SMS_CAP = '3'
		const db = await getTenantDb(orgId)
		const people = await smsCustomers(db, 4)
		// One text already went out this hour (another campaign).
		const earlier = await campaign(db, { channel: 'sms', status: 'Completed' })
		await db.insert(marketingMessages).values({
			id: randomUUID(),
			campaignId: earlier,
			customerId: people[0]!.id,
			channel: 'sms',
			status: 'Sent',
			sentAt: new Date(),
		})
		const now = Date.now()
		const id = await campaign(db, {
			channel: 'sms',
			updatedAt: broadcastLease(now),
		})

		const outcome = await dispatchBroadcast(orgId, id, broadcastLease(now))

		expect(outcome).toBe('throttled')
		expect(vi.mocked(sendSms)).toHaveBeenCalledTimes(2)
		expect(await messagesOf(db, id)).toHaveLength(2)
		// Left Processing: the tick resumes it once the window has room.
		expect((await getCampaign(db, id))?.status).toBe('Processing')
	})

	it('honours an unsubscribe made while the broadcast is being sent', async () => {
		const db = await getTenantDb(orgId)
		const people = await emailCustomers(db, 30)
		const last = people[29]!
		vi.mocked(sendTenantEmail).mockImplementation(async (input) => {
			if (input.to === people[0]!.email) {
				await setCustomerSubscription(db, {
					customerId: last.id,
					topic: 'marketing',
					channel: 'email',
					subscribed: false,
					source: 'customer',
				})
			}
			return { status: 'success' } as never
		})
		const now = Date.now()
		const id = await campaign(db, { updatedAt: broadcastLease(now) })

		await dispatchBroadcast(orgId, id, broadcastLease(now))

		expect(emailedTo()).toHaveLength(29)
		expect(emailedTo()).not.toContain(last.email)
		expect((await getCampaign(db, id))?.status).toBe('Completed')
	})

	it('skips a text whose customer opted out after the batch consent read', async () => {
		const db = await getTenantDb(orgId)
		const people = await smsCustomers(db, 2)
		const real = vi.mocked(loadBroadcastAudience).getMockImplementation()!
		let calls = 0
		vi.mocked(loadBroadcastAudience).mockImplementation(async (...args) => {
			const audience = await real(...args)
			// The first read picks recipients; the second is the batch's own.
			// A STOP commits after the batch read, before the provider call.
			if (++calls !== 2) return audience
			await setCustomerSubscription(db, {
				customerId: people[1]!.id,
				topic: 'marketing',
				channel: 'sms',
				subscribed: false,
				source: 'sms_reply',
			})
			return audience
		})
		const now = Date.now()
		const id = await campaign(db, {
			channel: 'sms',
			updatedAt: broadcastLease(now),
		})

		await dispatchBroadcast(orgId, id, broadcastLease(now))

		expect(vi.mocked(sendSms)).toHaveBeenCalledTimes(1)
		const byCustomer = Object.fromEntries(
			(await messagesOf(db, id)).map((m) => [m.customerId, m.status]),
		)
		expect(byCustomer[people[0]!.id]).toBe('Sent')
		expect(byCustomer[people[1]!.id]).toBe('Cancelled')
		vi.mocked(loadBroadcastAudience).mockImplementation(real)
		vi.mocked(loadBroadcastAudience).mockImplementation(real)
	})

	it('does not overwrite an engagement status recorded during the send', async () => {
		const db = await getTenantDb(orgId)
		await emailCustomers(db, 1)
		vi.mocked(sendTenantEmail).mockImplementation(async (input) => {
			// Engagement sync lands before the batch records its outcome.
			await db
				.update(marketingMessages)
				.set({ status: 'Opened', openedAt: new Date() })
				.where(eq(marketingMessages.id, input.context!.messageId!))
			return { status: 'success' } as never
		})
		const now = Date.now()
		const id = await campaign(db, { updatedAt: broadcastLease(now) })

		await dispatchBroadcast(orgId, id, broadcastLease(now))

		const [message] = await messagesOf(db, id)
		expect(message?.status).toBe('Opened')
	})
})

describe('push broadcast', () => {
	let tempDir: string
	let provider: MockPushProvider

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-api-bpush-'))
		process.env.TENANT_DB_DIR = tempDir
		process.env.DATA_REGION = 'us'
		process.env.AUTH_HMAC_SECRET = 'test-hmac-secret-123456789'
		process.env.TENANT_OPERATOR_TOKEN = operatorSecret
		delete process.env.PUSH_ENABLED
		delete process.env.PUSH_KSA_APPROVED
		syncEnvFromProcess()
		provider = new MockPushProvider()
		setCustomerPushProvider(provider)
		await provisionTenantDb(orgId)
		vi.mocked(sendTenantEmail).mockClear()
		vi.mocked(sendSms).mockClear()
	})

	afterEach(async () => {
		setCustomerPushProvider(null)
		vi.unstubAllEnvs()
		process.env.DATA_REGION = 'us'
		syncEnvFromProcess()
		await destroyTenantDb(orgId).catch(() => {})
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	/** Customers: opted in with a phone, opted in without one, opted out with one. */
	async function pushCustomers(db: TenantDatabase) {
		const [optedIn, noDevice, optedOut, emailOnly] = await db
			.insert(customers)
			.values([
				{ name: 'In', phone: '+15550001001', phoneVerified: true },
				{ name: 'NoPhone' },
				{ name: 'Out' },
				{ name: 'Mail', email: 'mail@example.com' },
			])
			.returning()
		await registerDevice(db, optedIn!.id, {
			token: 'ExponentPushToken[bcastoptedin01]',
			platform: 'ios',
			locale: 'en',
		})
		await registerDevice(db, optedOut!.id, {
			token: 'ExponentPushToken[bcastoptedout1]',
			platform: 'android',
			locale: 'ar',
		})
		await setMarketingPreference(db, optedIn!.id, true)
		await setMarketingPreference(db, noDevice!.id, true)
		await setMarketingPreference(db, optedOut!.id, false)
		// An email subscription is not a push opt-in.
		await db.insert(customerSubscriptions).values({
			customerId: emailOnly!.id,
			topic: 'marketing',
			channel: 'email',
			source: 'signup',
			subscribedAt: new Date(),
			confirmedEmailHash: emailConsentHash(emailOnly!.email!),
		})
		return { optedIn: optedIn!, noDevice: noDevice!, optedOut: optedOut! }
	}

	it('reaches only opted-in customers with a phone, as written', async () => {
		const db = await getTenantDb(orgId)
		const { optedIn } = await pushCustomers(db)
		const lease = broadcastLease(Date.now())
		const id = await campaign(db, {
			channel: 'push',
			subject: 'Weekend special',
			content: 'Two for one on Saturday',
			pushPath: '/menu',
			updatedAt: lease,
		})

		expect(await dispatchBroadcast(orgId, id, lease)).toBe('completed')

		expect(provider.sent).toHaveLength(1)
		const [message] = await messagesOf(db, id)
		expect(provider.sent[0]).toMatchObject({
			token: 'ExponentPushToken[bcastoptedin01]',
			title: 'Weekend special',
			body: 'Two for one on Saturday',
			data: { kind: 'marketing', url: '/menu', messageId: message!.id },
		})
		expect(JSON.stringify(provider.sent)).not.toContain('+1555')
		expect(await messagesOf(db, id)).toEqual([
			expect.objectContaining({
				customerId: optedIn.id,
				channel: 'push',
				status: 'Sent',
			}),
		])
		expect(vi.mocked(sendTenantEmail)).not.toHaveBeenCalled()
		expect((await getCampaign(db, id))?.targetAudienceCount).toBe(1)
	})

	it('records a push whose answer was lost as Unknown, not Failed', async () => {
		const db = await getTenantDb(orgId)
		const { optedIn } = await pushCustomers(db)
		setCustomerPushProvider(
			new ExpoPushProvider({
				fetchImpl: async () =>
					new Response('{"data": [', {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					}),
			}),
		)
		const lease = broadcastLease(Date.now())
		const id = await campaign(db, {
			channel: 'push',
			subject: 'Hi',
			content: 'News',
			updatedAt: lease,
		})

		expect(await dispatchBroadcast(orgId, id, lease)).toBe('completed')
		expect(await messagesOf(db, id)).toEqual([
			expect.objectContaining({ customerId: optedIn.id, status: 'Unknown' }),
		])
	})

	it('fails the campaign when push is switched off on the node', async () => {
		vi.stubEnv('DATA_REGION', 'ksa')
		syncEnvFromProcess()
		const db = await getTenantDb(orgId)
		await pushCustomers(db)
		const lease = broadcastLease(Date.now())
		const id = await campaign(db, {
			channel: 'push',
			subject: 'Hi',
			content: 'News',
			updatedAt: lease,
		})
		vi.spyOn(console, 'error').mockImplementation(() => {})

		expect(await dispatchBroadcast(orgId, id, lease)).toBe('failed')
		expect((await getCampaign(db, id))?.status).toBe('Failed')
		expect(provider.sent).toEqual([])
		expect(await messagesOf(db, id)).toEqual([])
	})

	it('fails a stored push with no title or a merge tag before sending', async () => {
		const db = await getTenantDb(orgId)
		await pushCustomers(db)
		vi.spyOn(console, 'error').mockImplementation(() => {})
		for (const message of [
			{ subject: '  ', content: 'News' },
			{ subject: 'Hi {{name}}', content: 'News' },
			{ subject: 'Hi', content: 'News for {{name}}' },
		]) {
			const lease = broadcastLease(Date.now())
			const id = await campaign(db, {
				channel: 'push',
				...message,
				updatedAt: lease,
			})
			expect(await dispatchBroadcast(orgId, id, lease)).toBe('failed')
			expect((await getCampaign(db, id))?.status).toBe('Failed')
			expect(await messagesOf(db, id)).toEqual([])
		}
		expect(provider.sent).toEqual([])
	})

	it('the operator route checks a push before saving it', async () => {
		process.env.JWT_SECRET = operatorSecret
		const db = await getTenantDb(orgId)
		await pushCustomers(db)
		const token = await new SignJWT({
			orgId,
			role: 'operator',
			canUpdate: true,
		})
			.setProtectedHeader({ alg: 'HS256' })
			.setAudience('tenant-api-operator')
			.setIssuer(brand.shortName)
			.setExpirationTime('1h')
			.sign(new TextEncoder().encode(operatorSecret))
		const app = new Hono()
		app.route('/operator', operatorRoutes)
		const post = (body: Record<string, unknown>) =>
			app.request('/operator/marketing/campaigns', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					name: 'Push',
					channel: 'push',
					audience: 'all',
					scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
					...body,
				}),
			})

		const tagged = await post({ subject: 'Hi {{name}}', content: 'x' })
		expect(tagged.status).toBe(400)
		expect(await tagged.json()).toMatchObject({
			error: 'broadcast_blocked',
			problems: expect.arrayContaining(['push_merge_tags']),
		})
		expect((await post({ subject: 'a'.repeat(81), content: 'x' })).status).toBe(
			400,
		)
		expect(
			(await post({ subject: 'Hi', content: 'a'.repeat(241) })).status,
		).toBe(400)
		for (const pushPath of ['//evil.test', 'https://example.com']) {
			const badPath = await post({ subject: 'Hi', content: 'x', pushPath })
			expect(badPath.status).toBe(400)
			expect(await badPath.json()).toEqual({ error: 'invalid_push_path' })
		}
		const emailWithPath = await post({
			channel: 'email',
			subject: 'Hi',
			content: 'x',
			pushPath: '/menu',
		})
		expect(await emailWithPath.json()).toMatchObject({
			error: 'push_path_not_allowed',
		})

		const ok = await post({ subject: 'Hi', content: 'News', pushPath: '/menu' })
		expect(ok.status).toBe(200)
		const { campaignId } = (await ok.json()) as { campaignId: string }
		expect(await getCampaign(db, campaignId)).toMatchObject({
			channel: 'push',
			subject: 'Hi',
			pushPath: '/menu',
			status: 'Scheduled',
		})

		// Saving a scheduled push (no Send now) is checked too.
		const patch = (body: Record<string, unknown>) =>
			app.request(`/operator/marketing/campaigns/${campaignId}`, {
				method: 'PATCH',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(body),
			})
		const blankTitle = await patch({ subject: '   ' })
		expect(blankTitle.status).toBe(400)
		expect(await blankTitle.json()).toMatchObject({
			error: 'broadcast_blocked',
			problems: expect.arrayContaining(['empty_message']),
		})
		const taggedEdit = await patch({ content: 'Hi {{name}}' })
		expect(taggedEdit.status).toBe(400)
		expect(await taggedEdit.json()).toMatchObject({
			problems: expect.arrayContaining(['push_merge_tags']),
		})
		expect(await getCampaign(db, campaignId)).toMatchObject({
			subject: 'Hi',
			content: 'News',
		})
		expect((await patch({ subject: 'Hello' })).status).toBe(200)
	})
})
