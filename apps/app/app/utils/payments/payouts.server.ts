import {
	buildMockPayoutsSnapshot,
	fetchStripeConnectPayoutsSnapshot,
	type ProviderPayoutsSnapshot,
} from '@repo/payments'
import { getPaymentsMockStatus } from '#app/utils/payments-mock/gate.server.ts'
import { stripe } from '#app/utils/payments.server.ts'
import { normalizeShopProcessor } from '#app/utils/shop.types.ts'

export type PayoutsView =
	| { state: 'unsupported' }
	| { state: 'not-connected' }
	| { state: 'unavailable' }
	| { state: 'ready'; snapshot: ProviderPayoutsSnapshot }

/**
 * Read-only balance and payout list for an organization's Stripe Connect
 * account. Only the Connect processor in the US has this view; Checkout.com
 * and Polar organizations get `unsupported`. A provider failure is logged
 * without the error body and surfaces as `unavailable`, never as a message.
 */
export async function getPayoutsView(
	organization: {
		dataRegion: string | null
		shopPaymentProvider: string | null
		stripeConnectAccountId: string | null
	},
	request?: Request,
): Promise<PayoutsView> {
	if ((organization.dataRegion || 'us') !== 'us') {
		return { state: 'unsupported' }
	}
	if (normalizeShopProcessor(organization.shopPaymentProvider) !== 'connect') {
		return { state: 'unsupported' }
	}
	if (getPaymentsMockStatus(request).enabled) {
		return {
			state: 'ready',
			snapshot: buildMockPayoutsSnapshot({ provider: 'connect' }),
		}
	}
	if (!organization.stripeConnectAccountId) return { state: 'not-connected' }
	try {
		return {
			state: 'ready',
			snapshot: await fetchStripeConnectPayoutsSnapshot(
				stripe,
				organization.stripeConnectAccountId,
			),
		}
	} catch (error) {
		console.error(
			'Failed to load payouts:',
			error instanceof Error ? error.name : 'unknown error',
		)
		return { state: 'unavailable' }
	}
}
