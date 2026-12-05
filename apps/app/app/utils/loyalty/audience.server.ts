import {
	loyaltyAudienceSchema,
	type LoyaltyAudienceFilter,
} from '@repo/common/loyalty'
import { loyaltyEnabled } from '#app/utils/loyalty/access.server.ts'
import { getOperatorTenantClient } from '#app/utils/tenant-api.server.ts'

export type LoyaltyAudienceOptions =
	| { enabled: false }
	| { enabled: true; tiers: Array<{ id: string; name: string }> }

/**
 * What the broadcast editor needs to offer a loyalty audience: whether the
 * program flag is on and the tier names. The token stays on the server (no
 * `area`), and tier names are not customer data. Any failure hides the tier
 * picker rather than breaking the editor.
 */
export async function loadLoyaltyAudienceOptions(
	request: Request,
	orgSlug: string,
	orgId: string,
): Promise<LoyaltyAudienceOptions> {
	if (!(await loyaltyEnabled(orgId))) return { enabled: false }
	try {
		const { fetchTenant } = await getOperatorTenantClient(request, orgSlug, {
			claims: { loyalty: true },
		})
		const res = await fetchTenant('/operator/loyalty/tiers')
		if (!res.ok) return { enabled: true, tiers: [] }
		const body = (await res.json()) as {
			tiers?: Array<{ id: string; name: string }>
		}
		return {
			enabled: true,
			tiers: (body.tiers ?? []).map((tier) => ({
				id: tier.id,
				name: tier.name,
			})),
		}
	} catch {
		return { enabled: true, tiers: [] }
	}
}

export type LoyaltyAudienceForm =
	| { status: 'untouched' }
	| { status: 'invalid' }
	| { status: 'set'; filter: LoyaltyAudienceFilter | null }

function count(value: FormDataEntryValue | null) {
	if (typeof value !== 'string' || value.trim() === '') return undefined
	return /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN
}

/**
 * Reads the loyalty audience fields. `untouched` when the editor did not
 * render the control (flag off), so the stored rule is left alone; `set` with
 * `null` removes the rule.
 */
export function readLoyaltyAudienceForm(
	formData: FormData,
): LoyaltyAudienceForm {
	if (formData.get('loyaltyAudience') !== '1') return { status: 'untouched' }
	const tierId = String(formData.get('loyaltyTierId') ?? '').trim()
	const minBalance = count(formData.get('loyaltyMinBalance'))
	const maxBalance = count(formData.get('loyaltyMaxBalance'))
	const minLifetimeEarned = count(formData.get('loyaltyMinLifetime'))
	const candidate = {
		...(tierId ? { tierId } : {}),
		...(minBalance !== undefined ? { minBalance } : {}),
		...(maxBalance !== undefined ? { maxBalance } : {}),
		...(minLifetimeEarned !== undefined ? { minLifetimeEarned } : {}),
	}
	if (Object.keys(candidate).length === 0) {
		return { status: 'set', filter: null }
	}
	const parsed = loyaltyAudienceSchema.safeParse(candidate)
	return parsed.success
		? { status: 'set', filter: parsed.data }
		: { status: 'invalid' }
}
