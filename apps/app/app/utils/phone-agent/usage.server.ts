import { getFeatureFlag } from '@repo/common/feature-flags'
import { billingPeriod } from '@repo/common/marketing-allowance'
import {
	DEFAULT_EXTRA_MINUTE_MINOR,
	includedMinutesFor,
	PHONE_EXTRA_MINUTE_FLAG,
	PHONE_INCLUDED_MINUTES_FLAG,
	PHONE_USAGE_PATH,
	phoneUsageReportSchema,
	summarizeUsage,
	type UsageSummary,
} from '@repo/common/phone-usage'
import { db, eq, Organization } from '@repo/database'
import { assertSecretNotPlaceholder } from '@repo/security'
import { ENV } from 'varlock/env'
import { getBoundTenantApiService } from '#app/utils/tenant-api-service.server.ts'
import { resolveRegionalTenantApiUrls } from '#app/utils/tenant-api.server.ts'

// The card is not essential; the page does not wait on it (it streams).
const USAGE_TIMEOUT_MS = 3_000
/** The key for calls that came in without a scope. */
export const NO_SCOPE_KEY = ''

export type PhoneUsageView = Omit<UsageSummary, 'percentUsed'> & {
	/** Share of the included minutes used; null when the plan includes none. */
	percentUsed: number | null
}

function numberFlag(value: unknown) {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
		? value
		: null
}

/**
 * Fetches this month's answered minutes from the organization's region (counts
 * only) and rolls them up against the plan. Returns null when the region does
 * not answer, so the page still loads.
 */
export async function loadPhoneUsage(input: {
	organizationId: string
	scopeIds: readonly string[]
	now?: number
}): Promise<PhoneUsageView | null> {
	const now = input.now ?? Date.now()
	const [organization] = await db
		.select({
			dataRegion: Organization.dataRegion,
			planName: Organization.planName,
		})
		.from(Organization)
		.where(eq(Organization.id, input.organizationId))
		.limit(1)
	if (!organization) return null

	// Failures are logged with ids and status only, so a missing card can be
	// told apart from a month with no calls.
	const unavailable = (reason: string, detail?: unknown) => {
		console.warn('Phone usage unavailable', {
			organizationId: input.organizationId,
			dataRegion: organization.dataRegion,
			reason,
			...(detail === undefined ? {} : { detail }),
		})
		return null
	}
	const token = ENV.INTERNAL_COMMAND_TOKEN
	if (!token || token.length < 16) return unavailable('token_missing')
	try {
		assertSecretNotPlaceholder('INTERNAL_COMMAND_TOKEN', token)
	} catch {
		return unavailable('token_placeholder')
	}

	const period = billingPeriod(now)
	const from = new Date(period.startsAt).toISOString().slice(0, 10)
	const { tenantApiUrl } = resolveRegionalTenantApiUrls(organization.dataRegion)
	const bound =
		organization.dataRegion === 'ksa' ? null : getBoundTenantApiService()
	const fetchImpl = bound ? bound.fetch.bind(bound) : fetch
	const query = new URLSearchParams({ orgId: input.organizationId, from })

	let report
	try {
		const response = await fetchImpl(
			`${tenantApiUrl}${PHONE_USAGE_PATH}?${query}`,
			{
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
			},
		)
		if (!response.ok) return unavailable('region_status', response.status)
		const parsed = phoneUsageReportSchema.safeParse(
			await response.json().catch(() => null),
		)
		if (!parsed.success) return unavailable('region_shape')
		report = parsed.data
	} catch (error) {
		return unavailable(
			error instanceof Error && error.name === 'TimeoutError'
				? 'region_timeout'
				: 'region_unreachable',
		)
	}

	const [includedOverride, extraMinuteOverride] = await Promise.all([
		getFeatureFlag(PHONE_INCLUDED_MINUTES_FLAG, {
			organizationId: input.organizationId,
		}),
		getFeatureFlag(PHONE_EXTRA_MINUTE_FLAG, {
			organizationId: input.organizationId,
		}),
	])
	const summary = summarizeUsage({
		days: report.days.map((entry) => ({
			locationKey: entry.scopeId ?? NO_SCOPE_KEY,
			day: entry.day,
			calls: entry.calls,
			seconds: entry.seconds,
		})),
		includedMinutes: includedMinutesFor({
			planName: organization.planName,
			locationCount: input.scopeIds.length,
			perLocationOverride: numberFlag(includedOverride),
		}),
		extraMinuteMinor:
			numberFlag(extraMinuteOverride) ?? DEFAULT_EXTRA_MINUTE_MINOR,
		now,
		period,
	})
	return {
		...summary,
		// With nothing included there is no share to show (and Infinity does not
		// survive JSON); the card says the plan includes none instead.
		percentUsed:
			summary.minutesIncluded > 0 && Number.isFinite(summary.percentUsed)
				? summary.percentUsed
				: null,
	}
}
