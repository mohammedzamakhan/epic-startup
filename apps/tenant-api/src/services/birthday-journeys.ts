import {
	birthdayDue,
	candidateBirthMonthDays,
	DEFAULT_BIRTHDAY_DAYS_BEFORE,
} from '@repo/common/birthday'
import { isValidTimeZone, localParts } from '@repo/staffing'
import {
	customers,
	getTenantDb,
	marketingJourneys,
	type TenantDatabase,
} from '@repo/tenant-db'
import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { evaluateAndSpawnTriggers } from './journey-service.ts'
import {
	claimEmission,
	settleEmission,
	TRIGGER_BATCH,
} from './trigger-emissions.ts'

/**
 * Birthday journeys: the trigger `birthday_coming_up` starts a journey N days
 * before a guest's birthday (default 7), at 10:00 local time. Local time is the
 * journey's own `timeZone` setting, else UTC.
 *
 * Once per guest per year per journey: the emission ref is `<year>:<journey>`,
 * so changing the birthday after it fired never fires it again that year. 29
 * February is celebrated on 28 February in a non-leap year. A birthday is not
 * consent: the journey's steps check marketing consent like any other.
 *
 * The birthday itself never leaves this module: not in the run context, not in
 * the log. Only the year and ids do.
 */

const BIRTHDAY_PAGE_SIZE = 500

type BirthdayJourney = {
	id: string
	daysBefore: number
	timeZone: string | null
}

function readConfig(raw: unknown): {
	daysBefore?: unknown
	timeZone?: unknown
} {
	try {
		const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
		return parsed && typeof parsed === 'object' ? parsed : {}
	} catch {
		return {}
	}
}

async function activeBirthdayJourneys(
	db: TenantDatabase,
): Promise<BirthdayJourney[]> {
	const rows = await db
		.select({
			id: marketingJourneys.id,
			triggerConfig: marketingJourneys.triggerConfig,
		})
		.from(marketingJourneys)
		.where(
			and(
				eq(marketingJourneys.status, 'active'),
				eq(marketingJourneys.triggerType, 'birthday_coming_up'),
			),
		)
		.all()
	return rows.map((row) => {
		const config = readConfig(row.triggerConfig)
		const days =
			typeof config.daysBefore === 'number'
				? Math.min(Math.max(Math.floor(config.daysBefore), 0), 60)
				: DEFAULT_BIRTHDAY_DAYS_BEFORE
		const zone =
			typeof config.timeZone === 'string' && isValidTimeZone(config.timeZone)
				? config.timeZone
				: null
		return { id: row.id, daysBefore: days, timeZone: zone }
	})
}

export async function runBirthdayJourneys(
	orgId: string,
	options: { now?: number } = {},
): Promise<{ started: number }> {
	const now = options.now ?? Date.now()
	let started = 0
	try {
		const db = await getTenantDb(orgId)
		const journeys = await activeBirthdayJourneys(db)
		if (journeys.length === 0) return { started: 0 }
		const utc = new Date(now)
		const utcDay = {
			year: utc.getUTCFullYear(),
			month: utc.getUTCMonth() + 1,
			day: utc.getUTCDate(),
		}
		for (const journey of journeys) {
			const zone = journey.timeZone ?? 'UTC'
			const local = localParts(now, zone)
			const monthDays = candidateBirthMonthDays(utcDay, journey.daysBefore)
			let startedHere = 0
			let after = ''
			// Page by id so guests who are not due, or already started, can never
			// fill a window and hide a guest who is due.
			while (startedHere < TRIGGER_BATCH) {
				const page = await db
					.select({
						id: customers.id,
						birthMonthDay: customers.birthMonthDay,
					})
					.from(customers)
					.where(
						and(
							// bounded: at most 8 month-day values (`candidateBirthMonthDays`)
							inArray(customers.birthMonthDay, monthDays),
							gt(customers.id, after),
						),
					)
					.orderBy(asc(customers.id))
					.limit(BIRTHDAY_PAGE_SIZE)
					.all()
				if (page.length === 0) break
				after = page[page.length - 1]!.id
				for (const guest of page) {
					if (startedHere >= TRIGGER_BATCH) break
					if (!guest.birthMonthDay) continue
					const decision = birthdayDue({
						birthMonthDay: guest.birthMonthDay,
						daysBefore: journey.daysBefore,
						today: { year: local.year, month: local.month, day: local.day },
						hour: local.hour,
					})
					if (!decision.due) continue
					const emission = {
						customerId: guest.id,
						trigger: 'birthday_coming_up',
						ref: `${decision.year}:${journey.id}`,
					}
					if (!(await claimEmission(db, emission, now))) continue
					let confirmed = false
					try {
						const result = await evaluateAndSpawnTriggers(
							orgId,
							'birthday_coming_up',
							guest.id,
							undefined,
							{ birthdayYear: decision.year },
							{ journeyId: journey.id },
						)
						confirmed = result.runs.some((run) =>
							Boolean(run.workflowInstanceId),
						)
					} catch (error) {
						console.error('Birthday journey could not start', {
							orgId,
							error: error instanceof Error ? error.name : 'unknown',
						})
						await settleEmission(db, emission, false, now).catch(() => {})
						continue
					}
					// The workflow worker did not accept the run (down, or an error):
					// leave the claim pending. It is retaken once stale, so the guest
					// is retried a few minutes later instead of losing the year.
					if (!confirmed) continue
					await settleEmission(db, emission, true, now)
					startedHere += 1
					started += 1
				}
				if (page.length < BIRTHDAY_PAGE_SIZE) break
			}
		}
	} catch (error) {
		console.error('Birthday journeys could not run', {
			orgId,
			error: error instanceof Error ? error.name : 'unknown',
		})
	}
	return { started }
}
