import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
	customers,
	destroyTenantDb,
	getTenantDb,
	marketingJourneys,
	marketingTriggerEmissions,
	provisionTenantDb,
	type TenantDatabase,
} from '@repo/tenant-db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runBirthdayJourneys } from './birthday-journeys.ts'
import { evaluateAndSpawnTriggers } from './journey-service.ts'

vi.mock('./journey-service.ts', () => ({
	evaluateAndSpawnTriggers: vi.fn().mockResolvedValue({ success: true }),
}))

const ORG = 'clw9x0a12000008l00bday03'
// 3 March 2027 10:00 UTC: seven days before a 10 March birthday.
const TEN_AM = Date.UTC(2027, 2, 3, 10)

describe('birthday journeys', () => {
	let dir: string
	let db: TenantDatabase
	let journeyId: string

	beforeEach(async () => {
		vi.mocked(evaluateAndSpawnTriggers).mockClear()
		vi.mocked(evaluateAndSpawnTriggers).mockResolvedValue({
			success: true,
		} as never)
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-api-bday-'))
		process.env.TENANT_DB_DIR = dir
		await provisionTenantDb(ORG)
		db = await getTenantDb(ORG)
		const [journey] = await db
			.insert(marketingJourneys)
			.values({
				name: 'Birthday',
				triggerType: 'birthday_coming_up',
				status: 'active',
				triggerConfig: { daysBefore: 7, timeZone: 'UTC' },
			})
			.returning()
		journeyId = journey!.id
	})

	afterEach(async () => {
		await destroyTenantDb(ORG).catch(() => {})
		fs.rmSync(dir, { recursive: true, force: true })
		delete process.env.TENANT_DB_DIR
	})

	async function guest(birthMonthDay: string | null, phone: string) {
		const [row] = await db
			.insert(customers)
			.values({ name: 'Guest', phone, birthMonthDay })
			.returning()
		return row!.id
	}

	it('starts the journey once, N days before, from 10:00 local', async () => {
		const id = await guest('03-10', '+15550000001')
		await guest(null, '+15550000002')
		await guest('07-04', '+15550000003')

		expect(
			await runBirthdayJourneys(ORG, { now: TEN_AM - 60 * 60 * 1000 }),
		).toEqual({ started: 0 })
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM })).toEqual({
			started: 1,
		})
		expect(evaluateAndSpawnTriggers).toHaveBeenCalledWith(
			ORG,
			'birthday_coming_up',
			id,
			undefined,
			{ birthdayYear: 2027 },
			{ journeyId },
		)
		// A later pass the same day, and the catch-up day, start nothing.
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM + 1000 })).toEqual({
			started: 0,
		})
		expect(
			await runBirthdayJourneys(ORG, { now: TEN_AM + 24 * 3600 * 1000 }),
		).toEqual({ started: 0 })
		const rows = await db.select().from(marketingTriggerEmissions).all()
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({ status: 'fired', ref: `2027:${journeyId}` })
	})

	it('catches up the next day when the pass was down', async () => {
		await guest('03-10', '+15550000001')
		const nextDay = Date.UTC(2027, 2, 4, 3)
		expect(await runBirthdayJourneys(ORG, { now: nextDay })).toEqual({
			started: 1,
		})
	})

	it('releases the claim when starting fails, so the next pass retries', async () => {
		await guest('03-10', '+15550000001')
		vi.mocked(evaluateAndSpawnTriggers).mockRejectedValueOnce(new Error('x'))
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM })).toEqual({
			started: 0,
		})
		expect(await db.select().from(marketingTriggerEmissions).all()).toEqual([])
		// Nothing about the guest is logged.
		expect(JSON.stringify(errors.mock.calls)).not.toContain('03-10')
		errors.mockRestore()
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM + 1000 })).toEqual({
			started: 1,
		})
	})

	it('ignores paused journeys', async () => {
		await guest('03-10', '+15550000001')
		await db.update(marketingJourneys).set({ status: 'paused' })
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM })).toEqual({
			started: 0,
		})
		expect(evaluateAndSpawnTriggers).not.toHaveBeenCalled()
	})

	it('uses the journey time zone for 10:00 local', async () => {
		await db
			.update(marketingJourneys)
			.set({ triggerConfig: { daysBefore: 7, timeZone: 'Asia/Riyadh' } })
		await guest('03-10', '+15550000001')
		// 10:00 UTC is 13:00 in Riyadh: due. 06:00 UTC is 09:00 there: not yet.
		expect(
			await runBirthdayJourneys(ORG, { now: Date.UTC(2027, 2, 3, 6) }),
		).toEqual({ started: 0 })
		expect(await runBirthdayJourneys(ORG, { now: TEN_AM })).toEqual({
			started: 1,
		})
	})
})
