import {
	type LoyaltyWallet,
	type LoyaltyWalletEntry,
	type LoyaltyWalletRedemption,
	type LoyaltyWalletReward,
} from '@repo/common/loyalty'
import { tenantFetch } from '~/lib/client-auth'

/**
 * Browser side of the customer loyalty wallet. Every call goes straight from
 * the visitor's browser to the regional tenant-api with the customer's own
 * token (see `docs/loyalty.md`); Sites never proxies it, because balances and
 * history are customer data that must stay in their region.
 */

export type WalletResult<T> =
	| { kind: 'ok'; data: T }
	/** 401 after a refresh: the session ended. */
	| { kind: 'signed_out' }
	/** The organization has loyalty off, or the node cannot confirm it. */
	| { kind: 'unavailable' }
	| { kind: 'error'; status: number; code: string | null }

async function read<T>(
	path: string,
	init: RequestInit | undefined,
	pick: (body: Record<string, unknown>) => T | null,
): Promise<WalletResult<T>> {
	const res = await tenantFetch(path, init)
	if (res.status === 401) return { kind: 'signed_out' }
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
	const code = typeof body.error === 'string' ? body.error : null
	if (code === 'loyalty_unavailable') return { kind: 'unavailable' }
	if (!res.ok) return { kind: 'error', status: res.status, code }
	const data = pick(body)
	return data === null
		? { kind: 'error', status: res.status, code: null }
		: { kind: 'ok', data }
}

export function loadWallet() {
	return read<LoyaltyWallet>('/loyalty/wallet', undefined, (body) =>
		body.wallet && typeof body.wallet === 'object'
			? (body.wallet as LoyaltyWallet)
			: null,
	)
}

export function loadRewards() {
	return read<LoyaltyWalletReward[]>('/loyalty/rewards', undefined, (body) =>
		Array.isArray(body.rewards)
			? (body.rewards as LoyaltyWalletReward[])
			: null,
	)
}

export function loadHistory(page: number) {
	const safePage = Number.isSafeInteger(page) && page >= 1 ? page : 1
	return read<{ entries: LoyaltyWalletEntry[]; total: number; limit: number }>(
		`/loyalty/history?page=${safePage}`,
		undefined,
		(body) =>
			Array.isArray(body.entries) &&
			typeof body.total === 'number' &&
			typeof body.limit === 'number'
				? {
						entries: body.entries as LoyaltyWalletEntry[],
						total: body.total,
						limit: body.limit,
					}
				: null,
	)
}

type Settled = { redemption: LoyaltyWalletRedemption; balance: number }

function pickSettled(body: Record<string, unknown>): Settled | null {
	return body.redemption &&
		typeof body.redemption === 'object' &&
		typeof body.balance === 'number'
		? {
				redemption: body.redemption as LoyaltyWalletRedemption,
				balance: body.balance,
			}
		: null
}

export function claimReward(rewardId: string, idempotencyKey: string) {
	return read<Settled>(
		'/loyalty/redemptions',
		{ method: 'POST', body: JSON.stringify({ rewardId, idempotencyKey }) },
		pickSettled,
	)
}

export function cancelClaim(redemptionId: string) {
	return read<Settled>(
		`/loyalty/redemptions/${encodeURIComponent(redemptionId)}/cancel`,
		{ method: 'POST' },
		pickSettled,
	)
}

/**
 * One idempotency key per claim attempt. A retry after a dropped connection
 * reuses the key, so the same claim can never hold points twice; once the
 * server has answered (success or refusal) the next click starts a new claim.
 */
export function createClaimKeys(makeKey: () => string = defaultKey) {
	const pending = new Map<string, string>()
	return {
		keyFor(rewardId: string) {
			let key = pending.get(rewardId)
			if (!key) {
				key = makeKey()
				pending.set(rewardId, key)
			}
			return key
		},
		settle(rewardId: string) {
			pending.delete(rewardId)
		},
	}
}

function defaultKey() {
	return `claim-${globalThis.crypto.randomUUID()}`
}

/** Label keys the page provides; server codes map onto them. */
export type WalletErrorKey =
	'insufficient' | 'paused' | 'gone' | 'tooMany' | 'decided' | 'generic'

export function walletErrorKey(code: string | null): WalletErrorKey {
	switch (code) {
		case 'insufficient_balance':
			return 'insufficient'
		case 'program_inactive':
			return 'paused'
		case 'reward_archived':
		case 'reward_not_found':
			return 'gone'
		case 'too_many_holds':
			return 'tooMany'
		case 'redemption_decided':
		case 'redemption_not_found':
			return 'decided'
		default:
			return 'generic'
	}
}

/** True when the server gave a definite answer, so the claim key is spent. */
export function isDefinitive(result: WalletResult<unknown>): boolean {
	return (
		result.kind === 'ok' ||
		result.kind === 'unavailable' ||
		(result.kind === 'error' &&
			result.status >= 400 &&
			result.status < 500 &&
			// Not processed, or unsure: a retry must reuse the key.
			result.status !== 408 &&
			result.status !== 429)
	)
}

export function formatPoints(value: number, locale: string): string {
	try {
		return new Intl.NumberFormat(locale).format(value)
	} catch {
		return String(value)
	}
}
