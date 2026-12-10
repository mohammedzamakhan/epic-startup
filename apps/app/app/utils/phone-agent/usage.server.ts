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

const USAGE_TIMEOUT_MS = 5_000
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

	const token = ENV.INTERNAL_COMMAND_TOKEN
	if (!token || token.length < 16) return null
	assertSecretNotPlaceholder('INTERNAL_COMMAND_TOKEN', token)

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
		if (!response.ok) return null
		const parsed = phoneUsageReportSchema.safeParse(await response.json())
		if (!parsed.success) return null
		report = parsed.data
	} catch {
		return null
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
		// Infinity does not survive JSON; the card shows "none included" instead.
		percentUsed: Number.isFinite(summary.percentUsed)
			? summary.percentUsed
			: null,
	}
}
