import { tierStanding, type LoyaltyJourneyTrigger } from '@repo/common/loyalty'
import {
	getTenantDb,
	journeyRuns,
	loyaltyAccounts,
	loyaltyLedger,
	loyaltyReferrals,
	loyaltyRedemptions,
	loyaltyTiers,
	marketingJourneys,
	marketingTriggerEmissions,
	type TenantDatabase,
} from '@repo/tenant-db'
import { and, asc, eq, gt, gte, inArray, isNotNull, sql } from 'drizzle-orm'
import { isLoyaltyEnabled } from '../lib/loyalty-flag.ts'
import { evaluateAndSpawnTriggers } from './journey-service.ts'
import {
	claimEmission,
	settleEmission,
	TRIGGER_BATCH,
} from './trigger-emissions.ts'

/**
 * Loyalty journey triggers (slice 7). Each is found by reading what the
 * loyalty tables already hold, so no earn, redeem or referral code path is
 * touched and a missed tick only delays a journey:
 *
 * - `loyalty_welcome_paid`: a `welcome` ledger row.
 * - `loyalty_reward_redeemed`: a redemption that was confirmed.
 * - `loyalty_referral_credited`: a credited referral (the referrer starts it).
 * - `loyalty_tier_reached`: the customer's lifetime earned crossed into a tier
 *   (computed, like the wallet: there is no stored tier).
 * - `loyalty_points_expiring`: raised by the expiry pass for a lot about to
 *   lapse (see `emitPointsExpiring`).
 *
 * A journey only hears about events from its own publication on (never older
 * than `LOOKBACK_MS`), so turning one on never replays history. Once per
 * `(customer, trigger, event, journey)`: the emission ref is `<event>:<journey>`.
 * Only ids reach the run context: no name, balance or tier label.
 * Flag-gated by `loyalty.enabled` (fail closed) and never throws.
 */

const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
const PAGE = 200
/** Account pages one tier scan reads per journey and pass. */
const MAX_TIER_PAGES = 10

type Journey = { id: string; since: number }
type Candidate = { customerId: string; ref: string; context: object }
type Finder = (
	db: TenantDatabase,
	journey: Journey,
	after: string,
) => Promise<{ rows: Candidate[]; last: string | null }>

export type LoyaltyJourneyRun = { started: number }

/** True when `ref:<journey>` was already fired for this customer (a subquery, not an id list). */
function notFired(
	trigger: LoyaltyJourneyTrigger,
	customerId: unknown,
	eventId: unknown,
	journeyId: string,
) {
	return sql`NOT EXISTS (SELECT 1 FROM ${marketingTriggerEmissions} e WHERE e.customer_id = ${customerId} AND e.trigger = ${trigger} AND e.status = 'fired' AND e.ref = ${eventId} || ':' || ${journeyId})`
}

const finders: Record<
	Exclude<
		LoyaltyJourneyTrigger,
		'loyalty_points_expiring' | 'loyalty_tier_reached'
	>,
	Finder
> = {
	loyalty_welcome_paid: async (db, journey, after) => {
		const rows = await db
			.select({ id: loyaltyLedger.id, customerId: loyaltyLedger.customerId })
			.from(loyaltyLedger)
			.where(
				and(
					eq(loyaltyLedger.type, 'welcome'),
					gte(loyaltyLedger.createdAt, journey.since),
					gt(loyaltyLedger.id, after),
					notFired(
						'loyalty_welcome_paid',
						loyaltyLedger.customerId,
						loyaltyLedger.id,
						journey.id,
					),
				),
			)
			.orderBy(asc(loyaltyLedger.id))
			.limit(PAGE)
		return {
			rows: rows.map((r) => ({
				customerId: r.customerId,
				ref: r.id,
				context: { ledgerId: r.id },
			})),
			last: rows.at(-1)?.id ?? null,
		}
	},
	loyalty_reward_redeemed: async (db, journey, after) => {
		const rows = await db
			.select({
				id: loyaltyRedemptions.id,
				customerId: loyaltyRedemptions.customerId,
				rewardId: loyaltyRedemptions.rewardId,
			})
			.from(loyaltyRedemptions)
			.where(
				and(
					eq(loyaltyRedemptions.state, 'confirmed'),
					gte(loyaltyRedemptions.decidedAt, journey.since),
					gt(loyaltyRedemptions.id, after),
					notFired(
						'loyalty_reward_redeemed',
						loyaltyRedemptions.customerId,
						loyaltyRedemptions.id,
						journey.id,
					),
				),
			)
			.orderBy(asc(loyaltyRedemptions.id))
			.limit(PAGE)
		return {
			rows: rows.map((r) => ({
				customerId: r.customerId,
				ref: r.id,
				context: { redemptionId: r.id, rewardId: r.rewardId },
			})),
			last: rows.at(-1)?.id ?? null,
		}
	},
	loyalty_referral_credited: async (db, journey, after) => {
		const rows = await db
			.select({
				id: loyaltyReferrals.id,
				customerId: loyaltyReferrals.referrerCustomerId,
			})
			.from(loyaltyReferrals)
			.where(
				and(
					eq(loyaltyReferrals.status, 'credited'),
					gte(loyaltyReferrals.creditedAt, journey.since),
					gt(loyaltyReferrals.id, after),
					notFired(
						'loyalty_referral_credited',
						loyaltyReferrals.referrerCustomerId,
						loyaltyReferrals.id,
						journey.id,
					),
				),
			)
			.orderBy(asc(loyaltyReferrals.id))
			.limit(PAGE)
		return {
			rows: rows.map((r) => ({
				customerId: r.customerId,
				ref: r.id,
				context: { referralId: r.id },
			})),
			last: rows.at(-1)?.id ?? null,
		}
	},
}

/**
 * Accounts that earned since the journey began and now stand in a higher tier
 * than they did before those earnings. The ref is the tier id, so a customer
 * enters once per tier (falling and rising again does not repeat it).
 */
const findTierReached: Finder = async (db, journey, after) => {
	const tiers = await db
		.select({
			id: loyaltyTiers.id,
			name: loyaltyTiers.name,
			threshold: loyaltyTiers.threshold,
			multiplierBp: loyaltyTiers.multiplierBp,
		})
		.from(loyaltyTiers)
		.orderBy(asc(loyaltyTiers.threshold), asc(loyaltyTiers.id))
	if (tiers.length === 0) return { rows: [], last: null }
	const accounts = await db
		.select({
			customerId: loyaltyAccounts.customerId,
			lifetime: loyaltyAccounts.lifetimeEarned,
		})
		.from(loyaltyAccounts)
		.where(
			and(
				gt(loyaltyAccounts.customerId, after),
				gte(loyaltyAccounts.updatedAt, journey.since),
				gte(loyaltyAccounts.lifetimeEarned, tiers[0]!.threshold),
			),
		)
		.orderBy(asc(loyaltyAccounts.customerId))
		.limit(PAGE)
	const rows: Candidate[] = []
	for (const account of accounts) {
		const [recent] = await db
			.select({ total: sql<number>`COALESCE(SUM(${loyaltyLedger.points}), 0)` })
			.from(loyaltyLedger)
			.where(
				and(
					eq(loyaltyLedger.customerId, account.customerId),
					gt(loyaltyLedger.points, 0),
					gte(loyaltyLedger.createdAt, journey.since),
				),
			)
		const before = Math.max(0, account.lifetime - Number(recent?.total ?? 0))
		const nowTier = tierStanding(tiers, account.lifetime).current
		if (!nowTier) continue
		const beforeTier = tierStanding(tiers, before).current
		if (beforeTier && beforeTier.name === nowTier.name) continue
		const tier = tiers.find((t) => t.name === nowTier.name)
		if (!tier) continue
		rows.push({
			customerId: account.customerId,
			ref: tier.id,
			context: { tierId: tier.id },
		})
	}
	return { rows, last: accounts.at(-1)?.customerId ?? null }
}

async function activeJourneys(
	db: TenantDatabase,
	trigger: LoyaltyJourneyTrigger,
	now: number,
): Promise<Journey[]> {
	const rows = await db
		.select({
			id: marketingJourneys.id,
			publishedAt: marketingJourneys.publishedAt,
			createdAt: marketingJourneys.createdAt,
		})
		.from(marketingJourneys)
		.where(
			and(
				eq(marketingJourneys.status, 'active'),
				eq(marketingJourneys.triggerType, trigger),
			),
		)
	return rows.map((row) => {
		const began = (row.publishedAt ?? row.createdAt)?.getTime() ?? now
		return { id: row.id, since: Math.max(began, now - LOOKBACK_MS) }
	})
}

/**
 * Starts one journey for one customer under a claim, and settles the claim:
 * fired when a run started, released when nothing did or the dispatch threw
 * (a stale claim is retaken a few times at most, see `trigger-emissions`).
 */
async function startOne(
	db: TenantDatabase,
	orgId: string,
	trigger: LoyaltyJourneyTrigger,
	journeyId: string,
	candidate: Candidate,
	now: number,
): Promise<boolean> {
	const emission = {
		customerId: candidate.customerId,
		trigger,
		ref: `${candidate.ref}:${journeyId}`,
	}
	const claimedAt = Math.max(now, Date.now())
	if (!(await claimEmission(db, emission, claimedAt))) return false
	let result: Awaited<ReturnType<typeof evaluateAndSpawnTriggers>>
	try {
		result = await evaluateAndSpawnTriggers(
			orgId,
			trigger,
			candidate.customerId,
			undefined,
			candidate.context as Record<string, unknown>,
			{ journeyId },
		)
	} catch (error) {
		console.error('Loyalty journey could not start', {
			orgId,
			trigger,
			error: error instanceof Error ? error.name : 'unknown',
		})
		await settleEmission(db, emission, false, claimedAt).catch(() => {})
		return false
	}
	if (result.runs.length === 0) {
		await settleEmission(db, emission, false, claimedAt).catch(() => {})
		return false
	}
	const runIds = result.runs.map((run) => run.runId)
	const failed = await db
		.select({ id: journeyRuns.id })
		.from(journeyRuns)
		.where(
			and(
				// bounded: the runs this call just created
				inArray(journeyRuns.id, runIds),
				eq(journeyRuns.status, 'running'),
				isNotNull(journeyRuns.errorMessage),
			),
		)
	if (failed.length > 0) {
		// A refused dispatch: close the run as failed and leave the claim pending
		// so it is retaken once stale.
		await db
			.update(journeyRuns)
			.set({ status: 'failed', updatedAt: new Date() })
			.where(
				inArray(
					journeyRuns.id,
					failed.map((run) => run.id),
				),
			)
		return false
	}
	try {
		await settleEmission(db, emission, true, claimedAt)
	} catch {
		await settleEmission(db, emission, true, claimedAt)
	}
	return true
}

export async function runLoyaltyJourneys(
	orgId: string,
	options: { now?: number; db?: TenantDatabase; skipFlag?: boolean } = {},
): Promise<LoyaltyJourneyRun> {
	const now = options.now ?? Date.now()
	let started = 0
	try {
		if (!options.skipFlag && (await isLoyaltyEnabled(orgId, now)) !== true) {
			return { started: 0 }
		}
		const db = options.db ?? (await getTenantDb(orgId))
		const jobs: [LoyaltyJourneyTrigger, Finder, number][] = [
			['loyalty_welcome_paid', finders.loyalty_welcome_paid, Infinity],
			['loyalty_reward_redeemed', finders.loyalty_reward_redeemed, Infinity],
			[
				'loyalty_referral_credited',
				finders.loyalty_referral_credited,
				Infinity,
			],
			['loyalty_tier_reached', findTierReached, MAX_TIER_PAGES],
		]
		for (const [trigger, find, maxPages] of jobs) {
			for (const journey of await activeJourneys(db, trigger, now)) {
				let after = ''
				let startedHere = 0
				for (let page = 0; page < maxPages; page += 1) {
					const { rows, last } = await find(db, journey, after)
					for (const candidate of rows) {
						if (startedHere >= TRIGGER_BATCH) break
						if (
							await startOne(db, orgId, trigger, journey.id, candidate, now)
						) {
							startedHere += 1
							started += 1
						}
					}
					if (last === null || startedHere >= TRIGGER_BATCH) break
					after = last
				}
			}
		}
	} catch (error) {
		console.error('Loyalty journeys could not run', {
			orgId,
			error: error instanceof Error ? error.name : 'unknown',
		})
	}
	return { started }
}

/**
 * Called by the expiry pass for a customer whose next lot is about to lapse.
 * Once per customer, expiry date and journey (the first stage that sees it).
 * The caller already checked the flag. Never throws.
 */
export async function emitPointsExpiring(
	db: TenantDatabase,
	orgId: string,
	input: { customerId: string; expiresAt: number; stage: number; now: number },
): Promise<number> {
	let started = 0
	try {
		for (const journey of await activeJourneys(
			db,
			'loyalty_points_expiring',
			input.now,
		)) {
			const [fired] = await db
				.select({ id: marketingTriggerEmissions.id })
				.from(marketingTriggerEmissions)
				.where(
					and(
						eq(marketingTriggerEmissions.customerId, input.customerId),
						eq(marketingTriggerEmissions.trigger, 'loyalty_points_expiring'),
						eq(marketingTriggerEmissions.status, 'fired'),
						eq(
							marketingTriggerEmissions.ref,
							`${input.expiresAt}:${journey.id}`,
						),
					),
				)
				.limit(1)
			if (fired) continue
			if (
				await startOne(
					db,
					orgId,
					'loyalty_points_expiring',
					journey.id,
					{
						customerId: input.customerId,
						ref: String(input.expiresAt),
						context: { expiresAt: input.expiresAt, stage: input.stage },
					},
					input.now,
				)
			) {
				started += 1
			}
		}
	} catch (error) {
		console.error('Loyalty expiring journey could not start', {
			orgId,
			error: error instanceof Error ? error.name : 'unknown',
		})
	}
	return started
}
