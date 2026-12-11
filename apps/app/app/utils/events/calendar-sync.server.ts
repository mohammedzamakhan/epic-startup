import { createId } from '@paralleldrive/cuid2'
import {
	and,
	asc,
	count,
	db,
	eq,
	inArray,
	isNull,
	lte,
	or,
	Organization,
	SiteEvent,
	SiteEventCalendarSource,
	sql,
} from '@repo/database'
import { decryptAsync, encryptAsync, getEncryptionKey } from '@repo/security'
import { ENV } from 'varlock/env'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'
import { getSiteTimeZone } from '#app/utils/website/site-time-zone.server.ts'
import { normalizeCalendarAddress } from './calendar-address.ts'
import {
	fetchCalendarFeed,
	type CalendarFetchDeps,
	type CalendarFetchError,
} from './calendar-fetch.server.ts'
import { parseCalendar, type CalendarOccurrence } from './ical.ts'
import { eventsEnabled } from './site-events.server.ts'

/**
 * Google Calendar on the website's events. A connected calendar is read
 * (never written) a few times a day and mapped into the existing `SiteEvent`
 * store with a source id, so imported events and events made in the App are
 * one list and one public calendar.
 *
 * - What the calendar owns (title, description, time) is rewritten on every
 *   sync. What the operator adds (hidden, photo, ticket or booking link) lives
 *   in the same row and is never touched by a sync, so it survives updates.
 * - An occurrence that is no longer in the feed (deleted, cancelled, moved out
 *   of the window) is removed at the next sync. A failed fetch removes nothing.
 * - The address may be a secret one: it is stored encrypted and never logged,
 *   never part of an error, and never shown beyond its host.
 */

export const CALENDAR_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000
/** How long a read holds its source before another caller may take it. */
export const CALENDAR_SYNC_LEASE_MS = 10 * 60 * 1000
export const CALENDAR_FAILURE_RETRY_MS = 60 * 60 * 1000
export const MAX_CALENDARS_PER_ORGANIZATION = 5
const SWEEP_LIMIT = 25
/**
 * Rows one sweep may write before it stops. D1 caps the queries of one Worker
 * invocation, so a sweep that met several large, changed calendars leaves the
 * rest due: their own wake-ups or the next hourly sweep read them.
 */
export const SWEEP_WRITE_BUDGET = 400
const WRITE_CHUNK = 40
/**
 * `status` while a read holds the source. Every outcome replaces it; a read
 * that crashed leaves it until the lease (`nextSyncAt`) runs out.
 */
const SYNCING = 'syncing'

const key = () => getEncryptionKey('INTEGRATION_ENCRYPTION_KEY')

export type CalendarDeps = CalendarFetchDeps & {
	now?: () => number
	/** Ask jobs-cron to wake the App at the next sync (best effort). */
	wake?: (sourceId: string, runAt: Date) => Promise<boolean>
	purge?: (organizationId: string) => Promise<unknown>
}

export type ConnectError =
	| 'invalid_calendar_address'
	| 'url_not_allowed'
	| 'fetch_failed'
	| 'invalid_calendar'
	| 'too_large'
	| 'too_many_events'
	| 'too_many_calendars'
	/** The same calendar is already connected and being read right now. */
	| 'busy'

export type SyncReport = {
	created: number
	updated: number
	removed: number
	kept: number
	skipped: number
}

/**
 * Asks jobs-cron to run the calendar workflow at `runAt` (`step.sleepUntil`):
 * the payload carries only the source id and the time. The hourly sweep is the
 * fallback when this cannot be started.
 */
export async function wakeCalendarWorkflow(
	sourceId: string,
	runAt: Date,
): Promise<boolean> {
	const workerUrl =
		typeof ENV.JOBS_CRON_WORKER_URL === 'string'
			? ENV.JOBS_CRON_WORKER_URL.trim()
			: ''
	if (!workerUrl) return false
	try {
		const response = await fetch(
			`${workerUrl.replace(/\/$/u, '')}/workflows/calendar-sync/start`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${ENV.INTERNAL_COMMAND_TOKEN}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ sourceId, runAt: runAt.toISOString() }),
				signal: AbortSignal.timeout(5_000),
			},
		)
		return response.ok
	} catch {
		return false
	}
}

async function sha(value: string) {
	const digest = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(value),
	)
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('')
}

export async function connectCalendar(
	input: {
		organizationId: string
		userId: string
		address: unknown
		label?: string
	},
	deps: CalendarDeps = {},
): Promise<
	| { ok: true; sourceId: string; report: SyncReport }
	| { ok: false; error: ConnectError }
> {
	const now = deps.now?.() ?? Date.now()
	const address = normalizeCalendarAddress(input.address)
	if (!address.ok) return { ok: false, error: address.error }
	// The same calendar again (including one a failed connect could not clean
	// up) is read into its existing source, never added a second time.
	const existing = await findSourceByAddress(input.organizationId, address.url)
	if (existing) {
		const outcome = await syncCalendarSource(existing, deps)
		if (outcome.ok)
			return { ok: true, sourceId: existing, report: outcome.report }
		if (outcome.error === 'busy' || outcome.error === 'not_due') {
			return { ok: false, error: 'busy' }
		}
		return {
			ok: false,
			error: CONNECT_ERROR_FOR[outcome.error] ?? 'fetch_failed',
		}
	}
	if (
		(await countCalendars(input.organizationId)) >=
		MAX_CALENDARS_PER_ORGANIZATION
	) {
		return { ok: false, error: 'too_many_calendars' }
	}
	// Read it first: an address that is not a calendar is refused before anything
	// is stored.
	const timezone = await getSiteTimeZone(input.organizationId)
	const fetched = await fetchCalendarFeed(address.url, deps)
	if (!fetched.ok) return { ok: false, error: fetched.error }
	const parsed = parseCalendar(fetched.text, { defaultTimezone: timezone, now })
	if (!parsed.ok) return { ok: false, error: parsed.error }

	const id = createId()
	// The new source starts leased (`syncing`), so the sweep and a wake-up leave
	// it alone until this first import has finished.
	await db.insert(SiteEventCalendarSource).values({
		id,
		organizationId: input.organizationId,
		label: (input.label?.trim() || parsed.name || 'Google Calendar').slice(
			0,
			120,
		),
		urlEncrypted: await encryptAsync(address.url, key()),
		urlHint: address.hint,
		timezone,
		createdById: input.userId,
		status: SYNCING,
		nextSyncAt: new Date(now + CALENDAR_SYNC_LEASE_MS),
	})
	// Two connections at once can both pass the checks above. SQLite gives
	// each new row a rowid above every row that exists when it is inserted, so
	// in rowid order a later insert always comes after an earlier one, and every
	// request sees the same order: the first five keep their place, and a later
	// copy of a calendar another request is already adding steps aside.
	const sources = await db
		.select({
			id: SiteEventCalendarSource.id,
			urlEncrypted: SiteEventCalendarSource.urlEncrypted,
		})
		.from(SiteEventCalendarSource)
		// bounded: MAX_CALENDARS_PER_ORGANIZATION plus racing inserts
		.where(eq(SiteEventCalendarSource.organizationId, input.organizationId))
		.orderBy(sql`rowid`)
	const place = sources.findIndex((row) => row.id === id)
	if (place < 0 || place >= MAX_CALENDARS_PER_ORGANIZATION) {
		await removeSource(id)
		return { ok: false, error: 'too_many_calendars' }
	}
	for (const earlier of sources.slice(0, place)) {
		const same = await decryptAsync(earlier.urlEncrypted, key()).then(
			(url) => url === address.url,
			() => false,
		)
		if (same) {
			await removeSource(id)
			return { ok: false, error: 'busy' }
		}
	}
	try {
		const report = await applyFeed(
			id,
			parsed.occurrences,
			parsed.skipped,
			deps,
			now,
			{ keep: new Set(parsed.trimmedKeys), noDelete: parsed.partial },
		)
		return { ok: true, sourceId: id, report }
	} catch (error) {
		// Nothing half-connected stays behind: connecting again starts clean
		// instead of adding a second source for the same calendar.
		await removeSource(id).catch(() => {})
		throw error
	}
}

async function countCalendars(organizationId: string) {
	const [existing] = await db
		.select({ total: count() })
		.from(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.organizationId, organizationId))
	return existing?.total ?? 0
}

/** Sync failures a reconnect reports as the matching connect error. */
const CONNECT_ERROR_FOR: Partial<Record<string, ConnectError>> = {
	url_not_allowed: 'url_not_allowed',
	fetch_failed: 'fetch_failed',
	invalid_calendar: 'invalid_calendar',
	too_large: 'too_large',
	too_many_events: 'too_many_events',
}

/** The organization's source for this address, if it is already connected. */
async function findSourceByAddress(organizationId: string, url: string) {
	const sources = await db
		.select({
			id: SiteEventCalendarSource.id,
			urlEncrypted: SiteEventCalendarSource.urlEncrypted,
		})
		.from(SiteEventCalendarSource)
		// bounded: at most MAX_CALENDARS_PER_ORGANIZATION (plus a race's extra)
		.where(eq(SiteEventCalendarSource.organizationId, organizationId))
	for (const source of sources) {
		try {
			if ((await decryptAsync(source.urlEncrypted, key())) === url) {
				return source.id
			}
		} catch {
			// An unreadable address cannot be this one.
		}
	}
	return null
}

async function removeSource(sourceId: string) {
	await db.delete(SiteEvent).where(eq(SiteEvent.sourceId, sourceId))
	await db
		.delete(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.id, sourceId))
}

export async function disconnectCalendar(input: {
	organizationId: string
	sourceId: string
	purge?: CalendarDeps['purge']
}) {
	const [source] = await db
		.select({ id: SiteEventCalendarSource.id })
		.from(SiteEventCalendarSource)
		.where(
			and(
				eq(SiteEventCalendarSource.id, input.sourceId),
				eq(SiteEventCalendarSource.organizationId, input.organizationId),
			),
		)
		.limit(1)
	if (!source) return { ok: false as const }
	// Imported events go with the connection (the row's foreign key cascades too).
	await db.delete(SiteEvent).where(eq(SiteEvent.sourceId, source.id))
	await db
		.delete(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.id, source.id))
	await (input.purge ?? purgeFor)(input.organizationId)
	return { ok: true as const }
}

async function purgeFor(organizationId: string) {
	const [org] = await db
		.select({
			slug: Organization.slug,
			customDomain: Organization.customDomain,
		})
		.from(Organization)
		.where(eq(Organization.id, organizationId))
		.limit(1)
	if (org) {
		await purgeOrganizationSiteCache(organizationId, org.slug, org.customDomain)
	}
}

/**
 * Makes the stored events of one source equal to the feed, keeping what the
 * operator added. Returns what changed.
 */
async function applyFeed(
	sourceId: string,
	occurrences: CalendarOccurrence[],
	skipped: number,
	deps: CalendarDeps,
	now: number,
	guard: { keep?: ReadonlySet<string>; noDelete?: boolean } = {},
): Promise<SyncReport> {
	const [source] = await db
		.select()
		.from(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.id, sourceId))
		.limit(1)
	if (!source) return { created: 0, updated: 0, removed: 0, kept: 0, skipped }
	const [org] = await db
		.select({ defaultLocale: Organization.siteDefaultLocale })
		.from(Organization)
		.where(eq(Organization.id, source.organizationId))
		.limit(1)
	const defaultLocale = org?.defaultLocale || 'en'
	const existing = await db
		.select({
			id: SiteEvent.id,
			sourceKey: SiteEvent.sourceKey,
			title: SiteEvent.title,
			description: SiteEvent.description,
			startLocal: SiteEvent.startLocal,
			endLocal: SiteEvent.endLocal,
			timezone: SiteEvent.timezone,
		})
		.from(SiteEvent)
		.where(eq(SiteEvent.sourceId, sourceId))
	const byKey = new Map(existing.map((row) => [row.sourceKey ?? '', row]))
	const report: SyncReport = {
		created: 0,
		updated: 0,
		removed: 0,
		kept: 0,
		skipped,
	}

	const inserts: Array<typeof SiteEvent.$inferInsert> = []
	const updates: Array<{
		id: string
		values: Partial<typeof SiteEvent.$inferInsert>
	}> = []
	const wanted = new Set<string>()
	for (const occurrence of occurrences) {
		wanted.add(occurrence.key)
		const title = JSON.stringify({ [defaultLocale]: occurrence.title })
		const description = occurrence.description
			? JSON.stringify({ [defaultLocale]: occurrence.description })
			: null
		const row = byKey.get(occurrence.key)
		if (!row) {
			inserts.push({
				id: createId(),
				organizationId: source.organizationId,
				slug: `cal-${(await sha(`${sourceId}|${occurrence.key}`)).slice(0, 14)}`,
				// A new imported event is shown at once; hiding it is the operator's call.
				status: 'published',
				title,
				description,
				startLocal: occurrence.startLocal,
				endLocal: occurrence.endLocal,
				timezone: occurrence.timezone,
				sourceId,
				sourceKey: occurrence.key,
			})
			report.created++
			continue
		}
		const same =
			row.title === title &&
			(row.description ?? null) === description &&
			row.startLocal === occurrence.startLocal &&
			row.endLocal === occurrence.endLocal &&
			row.timezone === occurrence.timezone
		if (same) {
			report.kept++
			continue
		}
		// Only what the calendar owns. `status`, `imageUrl`, `linkUrl`,
		// `linkLabel` and `slug` are the operator's and stay.
		updates.push({
			id: row.id,
			values: {
				title,
				description,
				startLocal: occurrence.startLocal,
				endLocal: occurrence.endLocal,
				timezone: occurrence.timezone,
			},
		})
		report.updated++
	}
	// Gone from the calendar: not in the feed, and not merely cut by a limit. When
	// a limit stopped the read early nothing is removed at all.
	const removed = guard.noDelete
		? []
		: existing.filter(
				(row) =>
					!wanted.has(row.sourceKey ?? '') &&
					!guard.keep?.has(row.sourceKey ?? ''),
			)
	report.removed = removed.length

	for (let i = 0; i < inserts.length; i += WRITE_CHUNK) {
		await db.batch(
			inserts
				.slice(i, i + WRITE_CHUNK)
				.map((values) => db.insert(SiteEvent).values(values)) as never,
		)
	}
	for (let i = 0; i < updates.length; i += WRITE_CHUNK) {
		await db.batch(
			updates
				.slice(i, i + WRITE_CHUNK)
				.map((update) =>
					db
						.update(SiteEvent)
						.set(update.values)
						.where(eq(SiteEvent.id, update.id)),
				) as never,
		)
	}
	for (let i = 0; i < removed.length; i += 80) {
		await db.delete(SiteEvent).where(
			inArray(
				SiteEvent.id,
				removed.slice(i, i + 80).map((row) => row.id),
			),
		)
	}
	const nextSyncAt = new Date(now + CALENDAR_SYNC_INTERVAL_MS)
	await db
		.update(SiteEventCalendarSource)
		.set({
			status: 'active',
			lastError: null,
			lastSyncedAt: new Date(now),
			nextSyncAt,
		})
		.where(eq(SiteEventCalendarSource.id, sourceId))
	if (report.created || report.updated || report.removed) {
		await (deps.purge ?? purgeFor)(source.organizationId)
	}
	await (deps.wake ?? wakeCalendarWorkflow)(sourceId, nextSyncAt).catch(
		() => false,
	)
	return report
}

export type SyncOutcome =
	| { ok: true; report: SyncReport }
	| {
			ok: false
			error:
				| CalendarFetchError
				| 'not_found'
				| 'paused'
				| 'not_due'
				| 'busy'
				| 'events_disabled'
				| 'decrypt_failed'
				| 'too_many_events'
				| 'empty_calendar'
	  }

/**
 * Reads one calendar and reconciles its events. A failed read changes no
 * event: the source is marked and tried again in an hour.
 */
export async function syncCalendarSource(
	sourceId: string,
	deps: CalendarDeps = {},
	options: { onlyIfDue?: boolean } = {},
): Promise<SyncOutcome> {
	const now = deps.now?.() ?? Date.now()
	const [source] = await db
		.select()
		.from(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.id, sourceId))
		.limit(1)
	if (!source) return { ok: false, error: 'not_found' }
	if (source.status === 'paused') return { ok: false, error: 'paused' }
	// A wake-up that arrives after another sync already moved the time on does
	// nothing, so two pending wake-ups never double the chain.
	if (
		options.onlyIfDue &&
		source.nextSyncAt &&
		source.nextSyncAt.getTime() > now
	) {
		return { ok: false, error: 'not_due' }
	}
	// Another read holds the source right now. A manual "Update now" skips the
	// schedule, never an active read.
	if (
		source.status === SYNCING &&
		source.nextSyncAt &&
		source.nextSyncAt.getTime() > now
	) {
		return { ok: false, error: 'busy' }
	}
	// One caller reads a source at a time (the sweep, a wake-up and a manual
	// "Update now" can arrive together): the next time moves ahead by compare and
	// set, and the caller that lost it does nothing. A crashed run is retried
	// when the lease runs out; every outcome below sets the real next time.
	const claimed = await db
		.update(SiteEventCalendarSource)
		.set({
			status: SYNCING,
			nextSyncAt: new Date(now + CALENDAR_SYNC_LEASE_MS),
		})
		.where(
			and(
				eq(SiteEventCalendarSource.id, sourceId),
				source.nextSyncAt
					? eq(SiteEventCalendarSource.nextSyncAt, source.nextSyncAt)
					: isNull(SiteEventCalendarSource.nextSyncAt),
			),
		)
		.returning({ id: SiteEventCalendarSource.id })
	if (claimed.length === 0) return { ok: false, error: 'not_due' }
	const retry = async (error: string, delay: number) => {
		await db
			.update(SiteEventCalendarSource)
			.set({
				status: 'error',
				lastError: error,
				nextSyncAt: new Date(now + delay),
			})
			.where(eq(SiteEventCalendarSource.id, sourceId))
		await (deps.wake ?? wakeCalendarWorkflow)(
			sourceId,
			new Date(now + delay),
		).catch(() => false)
	}
	// Website events are off: nothing to show, nothing to fetch.
	if (!(await eventsEnabled(source.organizationId))) {
		await db
			.update(SiteEventCalendarSource)
			.set({
				status: source.status === SYNCING ? 'active' : source.status,
				nextSyncAt: new Date(now + CALENDAR_SYNC_INTERVAL_MS),
			})
			.where(eq(SiteEventCalendarSource.id, sourceId))
		return { ok: false, error: 'events_disabled' }
	}
	let url: string
	try {
		url = await decryptAsync(source.urlEncrypted, key())
	} catch {
		await retry('decrypt_failed', CALENDAR_SYNC_INTERVAL_MS)
		return { ok: false, error: 'decrypt_failed' }
	}
	const fetched = await fetchCalendarFeed(url, deps)
	if (!fetched.ok) {
		await retry(fetched.error, CALENDAR_FAILURE_RETRY_MS)
		return { ok: false, error: fetched.error }
	}
	const parsed = parseCalendar(fetched.text, {
		defaultTimezone: source.timezone,
		now,
	})
	// A feed that yields nothing but problems must not wipe the site's events.
	if (!parsed.ok || (parsed.occurrences.length === 0 && parsed.skipped > 0)) {
		const error = parsed.ok ? 'invalid_calendar' : parsed.error
		await retry(error, CALENDAR_FAILURE_RETRY_MS)
		return { ok: false, error }
	}
	// A calendar with nothing in it may be one that was made private or emptied
	// by mistake. The first empty read keeps the events and tries again in an
	// hour; only a second empty read in a row takes them off the site.
	if (parsed.occurrences.length === 0 && !parsed.partial) {
		const [stored] = await db
			.select({ total: count() })
			.from(SiteEvent)
			.where(eq(SiteEvent.sourceId, sourceId))
		if ((stored?.total ?? 0) > 0 && source.lastError !== 'empty_calendar') {
			await retry('empty_calendar', CALENDAR_FAILURE_RETRY_MS)
			return { ok: false, error: 'empty_calendar' }
		}
	}
	return {
		ok: true,
		report: await applyFeed(
			sourceId,
			parsed.occurrences,
			parsed.skipped,
			deps,
			now,
			{ keep: new Set(parsed.trimmedKeys), noDelete: parsed.partial },
		),
	}
}

/**
 * The hourly sweep (and the wake-up of a source that is due): syncs every
 * calendar whose time has come. One source failing never stops the others.
 */
export async function syncDueCalendars(
	deps: CalendarDeps = {},
	options: { writeBudget?: number } = {},
) {
	const writeBudget = options.writeBudget ?? SWEEP_WRITE_BUDGET
	const now = deps.now?.() ?? Date.now()
	const due = await db
		.select({ id: SiteEventCalendarSource.id })
		.from(SiteEventCalendarSource)
		.where(
			and(
				or(
					isNull(SiteEventCalendarSource.nextSyncAt),
					lte(SiteEventCalendarSource.nextSyncAt, new Date(now)),
				),
				// `syncing` here is a read that crashed: its lease has run out.
				inArray(SiteEventCalendarSource.status, ['active', 'error', SYNCING]),
			),
		)
		.orderBy(asc(SiteEventCalendarSource.nextSyncAt))
		.limit(SWEEP_LIMIT)
	let synced = 0
	let failed = 0
	let written = 0
	for (const { id } of due) {
		if (written >= writeBudget) break
		try {
			// Due again at the time of the read: a wake-up that finished meanwhile
			// moved the time on, and this source is not read twice.
			const outcome = await syncCalendarSource(id, deps, { onlyIfDue: true })
			if (outcome.ok) {
				synced++
				written +=
					outcome.report.created +
					outcome.report.updated +
					outcome.report.removed
			} else if (outcome.error !== 'not_due') {
				failed++
			}
		} catch {
			failed++
		}
	}
	return { due: due.length, synced, failed }
}
