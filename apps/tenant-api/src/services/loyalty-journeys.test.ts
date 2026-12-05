import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
	customers,
	destroyTenantDb,
	getTenantDb,
	loyaltyReferrals,
	loyaltyRedemptions,
	loyaltyRewards,
	loyaltyTiers,
	marketingJourneys,
	marketingTriggerEmissions,
	provisionTenantDb,
	type TenantDatabase,
} from '@repo/tenant-db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateAndSpawnTriggers } from './journey-service.ts'
import { emitPointsExpiring, runLoyaltyJourneys } from './loyalty-journeys.ts'
import { adjustPoints, saveProgram } from './loyalty-service.ts'

const ORG = 'clw9x0a12000008l00loyj07'
const flag = vi.hoisted(() => vi.fn())
vi.mock('../lib/loyalty-flag.ts', () => ({ isLoyaltyEnabled: flag }))
vi.mock('./journey-service.ts', () => ({ evaluateAndSpawnTriggers: vi.fn() }))

const STARTED = {
	success: true,
	spawnedCount: 1,
	runs: [{ journeyId: 'j', runId: 'r', workflowInstanceId: 'wf-1' }],
}
const PROGRAM = {
	status: 'active' as const,
	unitLabel: 'points' as const,
	earnMethod: 'visit' as const,
	earnPoints: 1,
	earnPerMinor: 100,
	currency: null,
	minimumSpendMinor: 0,
	timeZone: 'UTC',
	welcomePoints: 0,
}
const NOW = Date.UTC(2027, 5, 10, 12)

describe('loyalty journey triggers', () => {
	let dir: string
	let db: TenantDatabase
	let sam: string

	async function journey(trigger: string) {
		const [row] = await db
			.insert(marketingJourneys)
			.values({
				name: trigger,
				triggerType: trigger as never,
				status: 'active',
				publishedAt: new Date(NOW - 60_000),
			})
			.returning()
		return row!.id
	}
	const give = async (customerId: string, points: number, key: string) => {
		const result = await adjustPoints(db, {
			customerId,
			points,
			reason: 'goodwill',
			idempotencyKey: key,
			actor: 'op',
			now: NOW - 1000,
		})
		expect(result.ok).toBe(true)
	}

	beforeEach(async () => {
		flag.mockReset()
		flag.mockResolvedValue(true)
		vi.mocked(evaluateAndSpawnTriggers).mockReset()
		vi.mocked(evaluateAndSpawnTriggers).mockResolvedValue(STARTED as never)
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-api-loyj-'))
		process.env.TENANT_DB_DIR = dir
		await provisionTenantDb(ORG)
		db = await getTenantDb(ORG)
		await saveProgram(db, { ...PROGRAM, actor: 'op' } as never)
		const [row] = await db
			.insert(customers)
			.values({ name: 'Sam', phone: '+15550000001' })
			.returning()
		sam = row!.id
	})

	afterEach(async () => {
		await destroyTenantDb(ORG).catch(() => {})
		fs.rmSync(dir, { recursive: true, force: true })
		delete process.env.TENANT_DB_DIR
	})

	it('starts nothing while the flag is off or unknown', async () => {
		await journey('loyalty_welcome_paid')
		flag.mockResolvedValue(null)
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
		flag.mockResolvedValue(false)
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
		expect(evaluateAndSpawnTriggers).not.toHaveBeenCalled()
	})

	it('reward redeemed: once per confirmed redemption, ids only', async () => {
		const id = await journey('loyalty_reward_redeemed')
		const [reward] = await db
			.insert(loyaltyRewards)
			.values({ name: 'Coffee', pointsCost: 5 })
			.returning()
		const base = {
			customerId: sam,
			rewardId: reward!.id,
			rewardName: 'Coffee',
			points: 5,
			initiator: 'operator',
			createdBy: 'op',
		} as const
		const [confirmed] = await db
			.insert(loyaltyRedemptions)
			.values({ ...base, idempotencyKey: 'a' })
			.returning()
		await db
			.update(loyaltyRedemptions)
			.set({ state: 'confirmed', decidedAt: NOW - 1000, decidedBy: 'op' })
			.where(eq(loyaltyRedemptions.id, confirmed!.id))
		await db.insert(loyaltyRedemptions).values({ ...base, idempotencyKey: 'b' })
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 1 })
		expect(evaluateAndSpawnTriggers).toHaveBeenCalledWith(
			ORG,
			'loyalty_reward_redeemed',
			sam,
			undefined,
			{ redemptionId: confirmed!.id, rewardId: reward!.id },
			{ journeyId: id },
		)
		// A second pass starts nothing.
		expect(await runLoyaltyJourneys(ORG, { now: NOW + 1000 })).toEqual({
			started: 0,
		})
		const rows = await db.select().from(marketingTriggerEmissions).all()
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			status: 'fired',
			ref: `${confirmed!.id}:${id}`,
		})
	})

	it('does not replay events from before the journey was published', async () => {
		await journey('loyalty_reward_redeemed')
		const [reward] = await db
			.insert(loyaltyRewards)
			.values({ name: 'Coffee', pointsCost: 5 })
			.returning()
		const [old] = await db
			.insert(loyaltyRedemptions)
			.values({
				customerId: sam,
				rewardId: reward!.id,
				rewardName: 'Coffee',
				points: 5,
				initiator: 'operator',
				createdBy: 'op',
				idempotencyKey: 'old',
			})
			.returning()
		await db
			.update(loyaltyRedemptions)
			.set({ state: 'confirmed', decidedAt: NOW - 3_600_000, decidedBy: 'op' })
			.where(eq(loyaltyRedemptions.id, old!.id))
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
	})

	it('referral credited: the referrer starts it', async () => {
		await journey('loyalty_referral_credited')
		const [friend] = await db
			.insert(customers)
			.values({ name: 'Friend', phone: '+15550000002' })
			.returning()
		const [referral] = await db
			.insert(loyaltyReferrals)
			.values({
				referrerCustomerId: sam,
				refereeCustomerId: friend!.id,
				status: 'credited',
				referrerPoints: 5,
				creditedAt: NOW - 1000,
			})
			.returning()
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 1 })
		expect(evaluateAndSpawnTriggers).toHaveBeenCalledWith(
			ORG,
			'loyalty_referral_credited',
			sam,
			undefined,
			{ referralId: referral!.id },
			expect.anything(),
		)
	})

	it('welcome paid: starts for the welcome ledger row only', async () => {
		await journey('loyalty_welcome_paid')
		await saveProgram(db, {
			...PROGRAM,
			welcomePoints: 10,
			actor: 'op',
		} as never)
		const { grantWelcomeBonus } = await import('./loyalty-service.ts')
		await give(sam, 3, 'adj-1')
		const granted = await grantWelcomeBonus(db, {
			customerId: sam,
			actor: 'op',
			now: NOW - 500,
		} as never)
		expect(granted.ok).toBe(true)
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 1 })
		expect(
			vi.mocked(evaluateAndSpawnTriggers).mock.calls[0]?.slice(0, 3),
		).toEqual([ORG, 'loyalty_welcome_paid', sam])
	})

	it('tier reached: only for a crossing since the journey began, once per tier', async () => {
		await db.insert(loyaltyTiers).values([
			{ name: 'Silver', threshold: 10, multiplierBp: 10000 },
			{ name: 'Gold', threshold: 50, multiplierBp: 10000 },
		] as never)
		const tiers = await db.select().from(loyaltyTiers).all()
		const gold = tiers.find((t) => t.name === 'Gold')!
		const silver = tiers.find((t) => t.name === 'Silver')!
		await journey('loyalty_tier_reached')
		await give(sam, 12, 'e1')
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 1 })
		expect(vi.mocked(evaluateAndSpawnTriggers).mock.calls[0]?.[4]).toEqual({
			tierId: silver.id,
		})
		await give(sam, 45, 'e2')
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 1 })
		expect(vi.mocked(evaluateAndSpawnTriggers).mock.calls[1]?.[4]).toEqual({
			tierId: gold.id,
		})
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
	})

	it('tier reached: a customer already in the tier before publication is skipped', async () => {
		await db
			.insert(loyaltyTiers)
			.values({ name: 'Silver', threshold: 10, multiplierBp: 10000 } as never)
		await adjustPoints(db, {
			customerId: sam,
			points: 20,
			reason: 'goodwill',
			idempotencyKey: 'old',
			actor: 'op',
			now: NOW - 3_600_000,
		})
		await journey('loyalty_tier_reached')
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
	})

	it('releases the claim when nothing started so a later pass retries', async () => {
		await journey('loyalty_welcome_paid')
		await saveProgram(db, {
			...PROGRAM,
			welcomePoints: 10,
			actor: 'op',
		} as never)
		const { grantWelcomeBonus } = await import('./loyalty-service.ts')
		await grantWelcomeBonus(db, {
			customerId: sam,
			actor: 'op',
			now: NOW - 500,
		} as never)
		vi.mocked(evaluateAndSpawnTriggers).mockResolvedValueOnce({
			success: true,
			spawnedCount: 0,
			runs: [],
		} as never)
		expect(await runLoyaltyJourneys(ORG, { now: NOW })).toEqual({ started: 0 })
		expect(await runLoyaltyJourneys(ORG, { now: NOW + 1000 })).toEqual({
			started: 1,
		})
	})

	it('points expiring: once per customer and expiry date', async () => {
		const id = await journey('loyalty_points_expiring')
		const input = {
			customerId: sam,
			expiresAt: NOW + 86_400_000,
			stage: 30,
			now: NOW,
		}
		expect(await emitPointsExpiring(db, ORG, input)).toBe(1)
		expect(await emitPointsExpiring(db, ORG, { ...input, stage: 7 })).toBe(0)
		expect(evaluateAndSpawnTriggers).toHaveBeenCalledWith(
			ORG,
			'loyalty_points_expiring',
			sam,
			undefined,
			{ expiresAt: input.expiresAt, stage: 30 },
			{ journeyId: id },
		)
		// A later lot (another date) starts again.
		expect(
			await emitPointsExpiring(db, ORG, {
				...input,
				expiresAt: input.expiresAt + 86_400_000,
			}),
		).toBe(1)
	})
})
