import {
	db,
	eq,
	Organization,
	ReportSchedule,
	ReportScheduleRecipient,
	SavedReport,
	User,
	UserOrganization,
} from '@repo/database'
import { createReportDefinition } from '@repo/reports'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	addOrganizationMember,
	createTestUser,
	setupTestOrgWithUser,
} from '#tests/test-utils.ts'
import {
	resolveCsvLinkGrants,
	runDueReportSchedules,
	type RunSchedulesDeps,
} from './schedule-runner.server.ts'

function definition(columns: string[]) {
	return createReportDefinition({
		subject: 'shop_orders',
		timeframe: { field: 'createdAt', preset: 'all_time' },
		groupBy: [],
		columns,
		visualization: {
			chartStyle: 'table',
			measure: 'count',
			sortBy: 'none',
			hideCounts: false,
		},
		settings: { title: 'Orders', notes: '', timezone: 'UTC' },
	})
}

/** A daily 08:00 UTC schedule created long ago, with the owner as recipient. */
async function seed(columns = ['status']) {
	const { user, organization } = await setupTestOrgWithUser('admin')
	await db
		.update(Organization)
		.set({ hasProvisionedDb: true, dataRegion: 'us' })
		.where(eq(Organization.id, organization.id))
	const [report] = await db
		.insert(SavedReport)
		.values({
			scope: 'organization',
			organizationId: organization.id,
			createdById: user.id,
			title: 'Orders',
			notes: '',
			definition: JSON.stringify(definition(columns)),
		})
		.returning()
	const [schedule] = await db
		.insert(ReportSchedule)
		.values({
			organizationId: organization.id,
			savedReportId: report!.id,
			cadence: 'daily',
			hour: 8,
			timeZone: 'UTC',
			createdById: user.id,
			createdAt: new Date('2026-01-01T00:00:00Z'),
		})
		.returning()
	await db
		.insert(ReportScheduleRecipient)
		.values({ scheduleId: schedule!.id, userId: user.id })
	return { user, organization, schedule: schedule! }
}

const NOW = new Date('2026-03-10T08:05:00Z')

function ok(results: Array<{ userId: string; status: string }>) {
	return new Response(JSON.stringify({ results }), { status: 200 })
}

async function reload(id: string) {
	const [row] = await db
		.select()
		.from(ReportSchedule)
		.where(eq(ReportSchedule.id, id))
	return row!
}

const post = vi.fn()
const sendEmailImpl = vi.fn().mockResolvedValue({ status: 'sent' })
const deps = (now = NOW) =>
	({ now, post, sendEmailImpl }) as unknown as RunSchedulesDeps

beforeEach(() => {
	post.mockReset()
	sendEmailImpl.mockClear()
})

describe('runDueReportSchedules', () => {
	it('sends a due schedule once, with grants and no figures', async () => {
		const { user, schedule } = await seed()
		post.mockResolvedValue(ok([{ userId: user.id, status: 'sent' }]))
		const summary = await runDueReportSchedules(deps())
		expect(summary).toMatchObject({ due: 1, sent: 1, failed: 0 })
		expect(post).toHaveBeenCalledTimes(1)
		const call = post.mock.calls[0]![0]
		expect(call).toMatchObject({ dataRegion: 'us', path: 'send' })
		expect(call.body).toMatchObject({
			scheduleId: schedule.id,
			runKey: '2026-03-10',
			now: '2026-03-10T08:00:00.000Z',
			report: { kind: 'saved', title: 'Orders' },
		})
		const [recipient] = call.body.recipients
		expect(recipient.userId).toBe(user.id)
		expect(recipient.grants.subjects).toContain('shop_orders')
		expect(recipient.grants.scopeIds).toBeDefined()
		expect(recipient.unsubscribeUrl).toContain('/resources/report-unsubscribe')
		const row = await reload(schedule.id)
		expect(row.lastRunKey).toBe('2026-03-10')
		expect(row.lastSentAt).not.toBeNull()

		// The same tick again does nothing.
		const again = await runDueReportSchedules(deps())
		expect(again.due).toBe(0)
		expect(post).toHaveBeenCalledTimes(1)
	})

	it('leaves a schedule that is not due, paused, or not provisioned alone', async () => {
		const early = await seed()
		const paused = await seed()
		await db
			.update(ReportSchedule)
			.set({ pausedAt: NOW, pausedReason: 'manual' })
			.where(eq(ReportSchedule.id, paused.schedule.id))
		await runDueReportSchedules(deps(new Date('2026-03-10T07:00:00Z')))
		expect(post).not.toHaveBeenCalled()
		await db
			.update(Organization)
			.set({ hasProvisionedDb: false })
			.where(eq(Organization.id, early.organization.id))
		await runDueReportSchedules(deps())
		expect(post).not.toHaveBeenCalled()
	})

	it('skips unsubscribed recipients and former members, sends to the rest', async () => {
		const { user, organization, schedule } = await seed()
		const gone = await createTestUser()
		const quiet = await createTestUser()
		await addOrganizationMember(gone.id, organization.id)
		await addOrganizationMember(quiet.id, organization.id)
		await db.insert(ReportScheduleRecipient).values([
			{ scheduleId: schedule.id, userId: gone.id },
			{ scheduleId: schedule.id, userId: quiet.id, unsubscribedAt: NOW },
		])
		await db
			.update(UserOrganization)
			.set({ active: false })
			.where(eq(UserOrganization.userId, gone.id))
		post.mockResolvedValue(ok([{ userId: user.id, status: 'sent' }]))
		await runDueReportSchedules(deps())
		const ids = post.mock.calls[0]![0].body.recipients.map(
			(r: { userId: string }) => r.userId,
		)
		expect(ids).toEqual([user.id])
		const [goneRow] = await db
			.select()
			.from(ReportScheduleRecipient)
			.where(eq(ReportScheduleRecipient.userId, gone.id))
		expect(goneRow!.lastStatus).toBe('skipped_not_member')
	})

	it('skips a recipient without the grants for the report', async () => {
		const { organization, schedule } = await seed()
		const member = await createTestUser()
		await addOrganizationMember(member.id, organization.id)
		await db
			.delete(ReportScheduleRecipient)
			.where(eq(ReportScheduleRecipient.scheduleId, schedule.id))
		await db
			.insert(ReportScheduleRecipient)
			.values({ scheduleId: schedule.id, userId: member.id })
		const summary = await runDueReportSchedules(deps())
		expect(post).not.toHaveBeenCalled()
		expect(summary.skipped).toBe(1)
		const [row] = await db
			.select()
			.from(ReportScheduleRecipient)
			.where(eq(ReportScheduleRecipient.scheduleId, schedule.id))
		expect(row!.lastStatus).toBe('skipped_no_access')
	})

	it('refuses a report that now reads a personal field, without calling the region', async () => {
		const { schedule } = await seed(['status', 'customerName'])
		const summary = await runDueReportSchedules(deps())
		expect(post).not.toHaveBeenCalled()
		expect(summary.due).toBe(1)
		const row = await reload(schedule.id)
		expect(row.lastError).toBe('report_has_personal_fields')
		expect(row.nextAttemptAt).not.toBeNull()
	})

	it('retries a failed run from the same key, then pauses after three failed days', async () => {
		const { user, schedule } = await seed()
		post.mockRejectedValue(new Error('down'))
		await runDueReportSchedules(deps())
		let row = await reload(schedule.id)
		expect(row).toMatchObject({
			lastRunKey: '2026-03-10',
			retryCount: 1,
			lastError: 'region_unreachable',
		})
		expect(row.nextAttemptAt!.getTime()).toBe(NOW.getTime() + 30 * 60_000)

		// The retry is not due yet.
		await runDueReportSchedules(deps())
		expect(post).toHaveBeenCalledTimes(1)

		// Second attempt, then the third, then the failure is recorded.
		let later = new Date(NOW.getTime() + 31 * 60_000)
		await runDueReportSchedules(deps(later))
		later = new Date(later.getTime() + 2 * 3_600_000 + 60_000)
		await runDueReportSchedules(deps(later))
		row = await reload(schedule.id)
		expect(row).toMatchObject({ failureDays: 1, nextAttemptAt: null })

		// Two more failed days already on record: the next failed day pauses.
		await db
			.update(ReportSchedule)
			.set({ failureDays: 2, lastRunKey: '2026-03-09' })
			.where(eq(ReportSchedule.id, schedule.id))
		for (const offset of [0, 31 * 60_000, 2 * 3_600_000 + 32 * 60_000]) {
			await runDueReportSchedules(deps(new Date(NOW.getTime() + offset)))
		}
		row = await reload(schedule.id)
		expect(row.pausedReason).toBe('failures')
		expect(row.pausedAt).not.toBeNull()
		expect(sendEmailImpl).toHaveBeenCalledTimes(1)
		expect(sendEmailImpl.mock.calls[0]![0].to).toBe(user.email)
	})

	it('treats a region 422 as a failure and a partial success as sent', async () => {
		const { user, schedule } = await seed()
		post.mockResolvedValue(new Response('{}', { status: 422 }))
		await runDueReportSchedules(deps())
		expect((await reload(schedule.id)).lastError).toBe(
			'report_has_personal_fields',
		)

		await db
			.update(ReportSchedule)
			.set({ lastRunKey: null, nextAttemptAt: null, retryCount: 0 })
			.where(eq(ReportSchedule.id, schedule.id))
		post.mockResolvedValue(
			ok([
				{ userId: user.id, status: 'sent' },
				{ userId: 'someone', status: 'failed' },
			]),
		)
		const summary = await runDueReportSchedules(deps())
		expect(summary.sent).toBe(1)
	})

	it('pauses, and sends nothing, when an abandoned retry was the third failed day', async () => {
		const { schedule } = await seed()
		await db
			.update(ReportSchedule)
			.set({
				failureDays: 2,
				lastRunKey: '2026-03-09',
				retryCount: 1,
				nextAttemptAt: new Date('2026-03-09T09:00:00Z'),
			})
			.where(eq(ReportSchedule.id, schedule.id))
		await runDueReportSchedules(deps())
		expect(
			post.mock.calls.some(([call]) => call.body.scheduleId === schedule.id),
		).toBe(false)
		const row = await reload(schedule.id)
		expect(row.pausedReason).toBe('failures')
		expect(sendEmailImpl).toHaveBeenCalledTimes(1)
	})

	it('cuts long names to the contract length', async () => {
		const { user, organization } = await seed()
		await db
			.update(Organization)
			.set({ name: 'N'.repeat(200) })
			.where(eq(Organization.id, organization.id))
		post.mockResolvedValue(ok([{ userId: user.id, status: 'sent' }]))
		const summary = await runDueReportSchedules(deps())
		expect(summary.sent).toBeGreaterThanOrEqual(1)
		const body = post.mock.calls.find(
			([call]) => call.body.orgId === organization.id,
		)![0].body
		expect(body.organizationName).toHaveLength(120)
	})

	it('skips an address the region would refuse instead of failing the batch', async () => {
		const { user, organization } = await seed()
		await db
			.update(User)
			.set({ email: 'not-an-email' })
			.where(eq(User.id, user.id))
		await runDueReportSchedules(deps())
		expect(
			post.mock.calls.some(([call]) => call.body.orgId === organization.id),
		).toBe(false)
		const [row] = await db
			.select()
			.from(ReportScheduleRecipient)
			.where(eq(ReportScheduleRecipient.userId, user.id))
		expect(row!.lastStatus).toBe('skipped_invalid_recipient')
	})

	it('sends the built-in daily summary: the region builds it, no definition crosses', async () => {
		const { user, schedule } = await seed()
		await db
			.update(ReportSchedule)
			.set({ savedReportId: null, builtIn: 'daily_summary' })
			.where(eq(ReportSchedule.id, schedule.id))
		post.mockResolvedValue(ok([{ userId: user.id, status: 'sent' }]))
		const summary = await runDueReportSchedules(deps())
		expect(summary).toMatchObject({ due: 1, sent: 1, failed: 0 })
		const call = post.mock.calls[0]![0]
		expect(call.path).toBe('send')
		expect(call.body.report).toEqual({ kind: 'daily_summary' })
		expect(call.body.reportUrl).toMatch(/\/reports$/)
		expect(call.body.recipients[0].userId).toBe(user.id)
		const row = await reload(schedule.id)
		expect(row.lastRunKey).toBe('2026-03-10')
		expect(row.lastSentAt).not.toBeNull()
	})
	it('a deferred retry outside its catch-up window is dropped, not posted on every tick', async () => {
		const { schedule } = await seed()
		await db
			.update(ReportSchedule)
			.set({
				savedReportId: null,
				builtIn: 'daily_summary',
				// An earlier attempt failed and scheduled a retry for the same day.
				lastRunKey: '2026-03-10',
				retryCount: 1,
				nextAttemptAt: new Date('2026-03-10T14:00:00Z'),
				lastError: 'region_500',
			})
			.where(eq(ReportSchedule.id, schedule.id))
		post.mockResolvedValue(new Response('{}', { status: 400 }))
		// 15:05 is past the 6-hour catch-up window for an 08:00 schedule.
		const late = new Date('2026-03-10T15:05:00Z')
		await runDueReportSchedules(deps(late))
		const row = await reload(schedule.id)
		expect(row.lastError).toBe('region_400')
		expect(row.nextAttemptAt).toBeNull()
		expect(row.failureDays).toBe(0)
		const calls = post.mock.calls.length
		await runDueReportSchedules(deps(new Date('2026-03-10T16:05:00Z')))
		expect(post.mock.calls).toHaveLength(calls)
	})

	it('a deferred retry inside its window is tried again the next hour', async () => {
		const { schedule } = await seed()
		await db
			.update(ReportSchedule)
			.set({
				savedReportId: null,
				builtIn: 'daily_summary',
				lastRunKey: '2026-03-10',
				retryCount: 1,
				nextAttemptAt: new Date('2026-03-10T08:30:00Z'),
			})
			.where(eq(ReportSchedule.id, schedule.id))
		post.mockResolvedValue(new Response('{}', { status: 400 }))
		await runDueReportSchedules(deps(new Date('2026-03-10T09:05:00Z')))
		const row = await reload(schedule.id)
		expect(row.nextAttemptAt!.toISOString()).toBe('2026-03-10T10:05:00.000Z')
		expect(row.retryCount).toBe(1)
	})

	it('defers the summary when the region answers 400 (not upgraded yet): no failed day, tried again', async () => {
		const { user, schedule } = await seed()
		await db
			.update(ReportSchedule)
			.set({ savedReportId: null, builtIn: 'daily_summary' })
			.where(eq(ReportSchedule.id, schedule.id))
		post.mockResolvedValue(new Response('{}', { status: 400 }))
		const summary = await runDueReportSchedules(deps())
		expect(summary).toMatchObject({ due: 1, failed: 0, paused: 0 })
		const row = await reload(schedule.id)
		// Visible, not a failed day, and the day is still open.
		expect(row.lastError).toBe('region_400')
		expect(row.failureDays).toBe(0)
		expect(row.pausedAt).toBeNull()
		expect(row.lastRunKey).toBeNull()
		const [recipient] = await db
			.select()
			.from(ReportScheduleRecipient)
			.where(eq(ReportScheduleRecipient.userId, user.id))
		expect(recipient!.lastStatus).toBe('skipped_region_not_ready')

		// The region is upgraded by the next tick: it sends, and the error clears.
		post.mockResolvedValue(ok([{ userId: user.id, status: 'sent' }]))
		const next = await runDueReportSchedules(
			deps(new Date('2026-03-10T09:05:00Z')),
		)
		expect(next).toMatchObject({ due: 1, sent: 1 })
		const after = await reload(schedule.id)
		expect(after.lastRunKey).toBe('2026-03-10')
		expect(after.lastError).toBeNull()
	})
})

describe('resolveCsvLinkGrants', () => {
	it('answers active with current grants for a live recipient', async () => {
		const { user, organization, schedule } = await seed()
		const answer = await resolveCsvLinkGrants({
			organizationId: organization.id,
			scheduleId: schedule.id,
			userId: user.id,
		})
		expect(answer.active).toBe(true)
		if (answer.active) {
			expect(answer.grants.subjects).toContain('shop_orders')
			expect(Object.keys(answer.grants).sort()).toEqual([
				'scopeIds',
				'subjects',
			])
		}
	})

	it('revokes for a missing schedule, another org, a stranger, unsubscribe or a pause', async () => {
		const { user, organization, schedule } = await seed()
		const other = await seed()
		const base = {
			organizationId: organization.id,
			scheduleId: schedule.id,
			userId: user.id,
		}
		const revoked = { active: false }
		expect(
			await resolveCsvLinkGrants({ ...base, scheduleId: 'missing' }),
		).toEqual(revoked)
		expect(
			await resolveCsvLinkGrants({
				...base,
				organizationId: other.organization.id,
			}),
		).toEqual(revoked)
		expect(await resolveCsvLinkGrants({ ...base, userId: 'stranger' })).toEqual(
			revoked,
		)
		await db
			.update(ReportScheduleRecipient)
			.set({ unsubscribedAt: NOW })
			.where(eq(ReportScheduleRecipient.scheduleId, schedule.id))
		expect(await resolveCsvLinkGrants(base)).toEqual(revoked)
		await db
			.update(ReportScheduleRecipient)
			.set({ unsubscribedAt: null })
			.where(eq(ReportScheduleRecipient.scheduleId, schedule.id))
		await db
			.update(ReportSchedule)
			.set({ pausedAt: NOW, pausedReason: 'manual' })
			.where(eq(ReportSchedule.id, schedule.id))
		expect(await resolveCsvLinkGrants(base)).toEqual(revoked)
	})
})
