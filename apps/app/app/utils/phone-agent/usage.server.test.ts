import { ConfigFlag, db, eq, Organization } from '@repo/database'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestOrganization, createTestUser } from '#tests/test-utils.ts'
import { loadPhoneUsage } from './usage.server.ts'

// The 10th of a 30-day month, at noon UTC.
const NOW = Date.parse('2026-11-10T12:00:00Z')

async function organization(planName: string | null, dataRegion = 'us') {
	const user = await createTestUser()
	const org = await createTestOrganization(user.id)
	await db
		.update(Organization)
		.set({ planName, dataRegion })
		.where(eq(Organization.id, org.id))
	return org.id
}

describe('loadPhoneUsage', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>
	let requested: string[]

	beforeEach(() => {
		requested = []
		fetchSpy = vi.spyOn(globalThis, 'fetch')
	})
	afterEach(() => fetchSpy.mockRestore())

	const respond = (body: unknown, status = 200) =>
		fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
			requested.push(String(input))
			return Response.json(body, { status })
		})

	it('rolls the month up against the plan, per scope', async () => {
		const orgId = await organization('Growth')
		respond({
			days: [
				{ day: '2026-11-01', scopeId: 'a', calls: 3, seconds: 125 },
				{ day: '2026-11-02', scopeId: 'b', calls: 1, seconds: 59 },
				{ day: '2026-11-03', scopeId: null, calls: 1, seconds: 30 },
			],
		})
		const usage = await loadPhoneUsage({
			organizationId: orgId,
			scopeIds: ['a', 'b'],
			now: NOW,
		})
		const url = new URL(requested[0]!)
		expect(url.pathname).toBe('/api/voice/usage')
		expect(url.searchParams.get('orgId')).toBe(orgId)
		expect(url.searchParams.get('from')).toBe('2026-11-01')
		expect(usage).toMatchObject({
			periodKey: '2026-11',
			calls: 5,
			// Growth includes 300 a scope, pooled across two.
			minutesIncluded: 600,
			// 3 + 1 + 1, each scope rounded up on its own.
			minutesUsed: 5,
			minutesExtra: 0,
			currency: 'USD',
			final: false,
		})
		expect(usage?.locations.map((entry) => entry.locationKey)).toEqual([
			'a',
			'',
			'b',
		])
	})

	it('uses the organization flags for included minutes and the rate', async () => {
		const orgId = await organization(null)
		await db.insert(ConfigFlag).values([
			{
				key: 'phone_agent.included_minutes',
				value: 1,
				level: 'organization',
				organizationId: orgId,
			},
			{
				key: 'phone_agent.extra_minute_minor',
				value: 20,
				level: 'organization',
				organizationId: orgId,
			},
		])
		respond({
			days: [{ day: '2026-11-04', scopeId: null, calls: 2, seconds: 300 }],
		})
		const usage = await loadPhoneUsage({
			organizationId: orgId,
			scopeIds: [],
			now: NOW,
		})
		expect(usage).toMatchObject({
			minutesIncluded: 1,
			minutesUsed: 5,
			minutesExtra: 4,
			estimatedCostMinor: 80,
			percentUsed: 5,
		})
	})

	it('sends a plan that includes nothing as no percentage', async () => {
		const orgId = await organization(null)
		await db.insert(ConfigFlag).values({
			key: 'phone_agent.included_minutes',
			value: 0,
			level: 'organization',
			organizationId: orgId,
		})
		respond({
			days: [{ day: '2026-11-04', scopeId: null, calls: 1, seconds: 60 }],
		})
		const usage = await loadPhoneUsage({
			organizationId: orgId,
			scopeIds: [],
			now: NOW,
		})
		expect(usage?.percentUsed).toBeNull()
		// Nothing used yet is still no share of nothing.
		respond({ days: [] })
		expect(
			(await loadPhoneUsage({ organizationId: orgId, scopeIds: [], now: NOW }))
				?.percentUsed,
		).toBeNull()
		expect(
			(JSON.parse(JSON.stringify(usage)) as { percentUsed: unknown })
				.percentUsed,
		).toBeNull()
	})

	it('returns null and logs why when the region fails or answers something else', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const orgId = await organization('Pro')
		respond({ error: 'down' }, 503)
		expect(
			await loadPhoneUsage({ organizationId: orgId, scopeIds: [], now: NOW }),
		).toBeNull()
		respond({ days: [{ day: '2026-11-01', callerPhone: '+12125550100' }] })
		expect(
			await loadPhoneUsage({ organizationId: orgId, scopeIds: [], now: NOW }),
		).toBeNull()
		fetchSpy.mockRejectedValue(
			Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
		)
		expect(
			await loadPhoneUsage({ organizationId: orgId, scopeIds: [], now: NOW }),
		).toBeNull()
		expect(warn.mock.calls.map((call) => call[1].reason)).toEqual([
			'region_status',
			'region_shape',
			'region_timeout',
		])
		expect(warn.mock.calls[0]![1]).toMatchObject({
			organizationId: orgId,
			detail: 503,
		})
		warn.mockRestore()
	})
})
