/**
 * Connecting a Google Calendar and keeping the website's events in step
 * with it. The feed is a fixture served by an injected `fetch`: nothing here
 * reaches a real calendar host.
 */
import {
	db,
	eq,
	Organization,
	SiteEvent,
	SiteEventCalendarSource,
	sql,
} from '@repo/database'
import { encryptAsync, getEncryptionKey } from '@repo/security'
import { describe, expect, it, vi } from 'vitest'
import { setOrgFlag, setupSeoOrganization } from '#tests/seo-utils.ts'
import { fetchCalendarFeed } from './calendar-fetch.server.ts'
import {
	CALENDAR_FAILURE_RETRY_MS,
	CALENDAR_SYNC_INTERVAL_MS,
	CALENDAR_SYNC_LEASE_MS,
	MAX_CALENDARS_PER_ORGANIZATION,
	connectCalendar,
	disconnectCalendar,
	syncCalendarSource,
	syncDueCalendars,
} from './calendar-sync.server.ts'
import { ICAL_MAX_EVENTS, ICAL_MAX_OCCURRENCES } from './ical.ts'
import { buildPublicEventsPayload } from './site-events.server.ts'

function titleEn(raw: string) {
	return (JSON.parse(raw) as { en: string }).en
}

const NOW = Date.UTC(2026, 2, 1, 12, 0, 0)
const SECRET_URL =
	'https://calendar.google.com/calendar/ical/abc%40group.calendar.google.com/private-SECRETTOKEN123/basic.ics'
const publicResolve = async () => ['142.250.1.1']
/** A different calendar's secret address (the same address is one source). */
const calendarUrl = (n: number) =>
	`https://calendar.google.com/calendar/ical/cal${n}%40group.calendar.google.com/private-TOKEN${n}/basic.ics`

function vevent(lines: string[]) {
	return `BEGIN:VEVENT\r\n${lines.join('\r\n')}\r\nEND:VEVENT`
}
function feed(...events: string[]) {
	return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Club nights\r\n${events.join('\r\n')}\r\nEND:VCALENDAR\r\n`
}
const quiz = (title = 'Quiz night', extra: string[] = []) =>
	vevent([
		'UID:quiz@google.com',
		`SUMMARY:${title}`,
		'DESCRIPTION:Teams of four',
		'DTSTART;TZID=America/New_York:20260312T200000',
		'DTEND;TZID=America/New_York:20260312T220000',
		...extra,
	])
const band = vevent([
	'UID:band@google.com',
	'SUMMARY:Live band',
	'DTSTART;TZID=America/New_York:20260320T210000',
	'DTEND;TZID=America/New_York:20260320T230000',
])

function serve(body: string, init: ResponseInit = {}) {
	return vi.fn(
		async () =>
			new Response(body, {
				status: 200,
				headers: { 'content-type': 'text/calendar; charset=utf-8' },
				...init,
			}),
	)
}

async function setup(options: { events?: boolean } = {}) {
	const ctx = await setupSeoOrganization()
	if (options.events !== false) {
		await setOrgFlag(ctx.organization.id, 'website.events', true)
	}
	await db
		.update(Organization)
		.set({ staffingTimeZone: 'America/New_York' })
		.where(eq(Organization.id, ctx.organization.id))
	return ctx
}

function deps(fetchMock: ReturnType<typeof serve>, now = NOW) {
	return {
		fetch: fetchMock as unknown as typeof fetch,
		resolve: publicResolve,
		now: () => now,
		wake: vi.fn(async () => true),
		purge: vi.fn(async () => true),
	}
}

async function connect(
	ctx: Awaited<ReturnType<typeof setup>>,
	body: string,
	address: string = SECRET_URL,
	extra: Partial<Parameters<typeof connectCalendar>[0]> = {},
) {
	const d = deps(serve(body))
	const result = await connectCalendar(
		{
			organizationId: ctx.organization.id,
			userId: ctx.userId,
			address,
			...extra,
		},
		d,
	)
	return { result, d }
}

const eventsOf = (sourceId: string) =>
	db.select().from(SiteEvent).where(eq(SiteEvent.sourceId, sourceId))

describe('connecting a calendar', () => {
	it('reads the feed, stores the events and keeps the address encrypted', async () => {
		const ctx = await setup()
		const { result, d } = await connect(ctx, feed(quiz(), band))
		expect(result).toMatchObject({ ok: true, report: { created: 2 } })
		if (!result.ok) return
		const [source] = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.id, result.sourceId))
		expect(source).toMatchObject({
			organizationId: ctx.organization.id,
			label: 'Club nights',
			urlHint: 'calendar.google.com',
			status: 'active',
			timezone: 'America/New_York',
		})
		// The secret address is never stored or shown in the clear.
		expect(JSON.stringify(source)).not.toContain('SECRETTOKEN123')
		expect(source!.urlEncrypted).not.toContain('calendar.google.com')
		expect(source!.nextSyncAt!.getTime()).toBe(NOW + CALENDAR_SYNC_INTERVAL_MS)
		// The next wake-up is scheduled, and the cache purged.
		expect(d.wake).toHaveBeenCalledWith(
			result.sourceId,
			new Date(NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(d.purge).toHaveBeenCalledWith(ctx.organization.id)
		const rows = await eventsOf(result.sourceId)
		expect(rows).toHaveLength(2)
		expect(rows.every((row) => row.status === 'published')).toBe(true)
		expect(rows.find((row) => row.sourceKey?.startsWith('quiz'))).toMatchObject(
			{
				startLocal: '2026-03-12T20:00',
				endLocal: '2026-03-12T22:00',
				timezone: 'America/New_York',
			},
		)
	})

	it('turns a calendar id and an embed link into the public feed', async () => {
		const ctx = await setup()
		const calls: string[] = []
		const d = {
			...deps(serve(feed(quiz()))),
			fetch: vi.fn(async (url: string) => {
				calls.push(url)
				return new Response(feed(quiz()), {
					headers: { 'content-type': 'text/calendar' },
				})
			}) as unknown as typeof fetch,
		}
		await connectCalendar(
			{
				organizationId: ctx.organization.id,
				userId: ctx.userId,
				address: 'pub@group.calendar.google.com',
			},
			d,
		)
		await connectCalendar(
			{
				organizationId: ctx.organization.id,
				userId: ctx.userId,
				address:
					'https://calendar.google.com/calendar/embed?src=pub%40group.calendar.google.com',
			},
			d,
		)
		expect(calls).toEqual([
			'https://calendar.google.com/calendar/ical/pub%40group.calendar.google.com/public/basic.ics',
			'https://calendar.google.com/calendar/ical/pub%40group.calendar.google.com/public/basic.ics',
		])
	})

	it('shows the imported events with the events made in the App, as plain text', async () => {
		const ctx = await setup()
		await connect(ctx, feed(quiz('<img src=x onerror=alert(1)> Quiz'), band))
		const { events } = await buildPublicEventsPayload(
			{ id: ctx.organization.id, siteDefaultLocale: 'en' },
			{ now: new Date(NOW) },
		)
		expect(events.map((event) => event.title).sort()).toEqual([
			'<img src=x onerror=alert(1)> Quiz',
			'Live band',
		])
		// Plain strings: Sites renders them escaped, never as markup.
		expect(typeof events[0]!.title).toBe('string')
		expect(
			events.find((event) => event.title === 'Live band')?.occurrences[0],
		).toMatchObject({
			date: '2026-03-20',
		})
	})

	it('refuses more than five calendars', async () => {
		const ctx = await setup()
		for (let i = 0; i < MAX_CALENDARS_PER_ORGANIZATION; i++) {
			expect((await connect(ctx, feed(quiz()), calendarUrl(i))).result.ok).toBe(
				true,
			)
		}
		expect((await connect(ctx, feed(quiz()), calendarUrl(99))).result).toEqual({
			ok: false,
			error: 'too_many_calendars',
		})
	})
})

describe('a connection is all or nothing', () => {
	it('a first import that fails leaves nothing behind, so connecting again makes one source', async () => {
		const ctx = await setup()
		const failing = {
			...deps(serve(feed(quiz(), band))),
			purge: vi.fn(async () => {
				throw new Error('cache down')
			}),
		}
		await expect(
			connectCalendar(
				{
					organizationId: ctx.organization.id,
					userId: ctx.userId,
					address: SECRET_URL,
				},
				failing,
			),
		).rejects.toThrow('cache down')
		const sourcesOf = () =>
			db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		expect(await sourcesOf()).toHaveLength(0)
		expect(
			await db
				.select()
				.from(SiteEvent)
				.where(eq(SiteEvent.organizationId, ctx.organization.id)),
		).toHaveLength(0)
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		expect(await sourcesOf()).toHaveLength(1)
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
	})

	it('when the import and its cleanup both fail, the reconnect reuses what was left', async () => {
		const ctx = await setup()
		const failing = {
			...deps(serve(feed(quiz(), band))),
			purge: vi.fn(async () => {
				// The cleanup that follows cannot delete either.
				await db.run(
					sql.raw(
						`CREATE TRIGGER test_no_event_delete BEFORE DELETE ON "SiteEvent" BEGIN SELECT RAISE(ABORT, 'database down'); END`,
					),
				)
				throw new Error('cache down')
			}),
		}
		try {
			await expect(
				connectCalendar(
					{
						organizationId: ctx.organization.id,
						userId: ctx.userId,
						address: SECRET_URL,
					},
					failing,
				),
			).rejects.toThrow('cache down')
		} finally {
			await db.run(sql.raw('DROP TRIGGER IF EXISTS test_no_event_delete'))
		}
		const sourcesOf = () =>
			db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		// The source and its events stayed behind.
		const [left] = await sourcesOf()
		expect(left).toBeDefined()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		expect(result.sourceId).toBe(left!.id)
		expect(await sourcesOf()).toHaveLength(1)
		expect(await eventsOf(left!.id)).toHaveLength(2)
	})

	it('a half-made source a failed cleanup left behind is reused, never duplicated, on reconnect', async () => {
		const ctx = await setup()
		// What a first import leaves when it fails and its cleanup fails too:
		// the source, still leased as `syncing`, with none of its events.
		const { result: made } = await connect(ctx, feed(quiz(), band))
		if (!made.ok) throw new Error(made.error)
		await db.delete(SiteEvent).where(eq(SiteEvent.sourceId, made.sourceId))
		await db
			.update(SiteEventCalendarSource)
			.set({
				status: 'syncing',
				nextSyncAt: new Date(NOW + CALENDAR_SYNC_LEASE_MS),
			})
			.where(eq(SiteEventCalendarSource.id, made.sourceId))
		const sourcesOf = () =>
			db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))

		// While its lease lasts, connecting the same address again says busy.
		const { result: early } = await connect(ctx, feed(quiz(), band))
		expect(early).toEqual({ ok: false, error: 'busy' })
		expect(await sourcesOf()).toHaveLength(1)

		// Once the lease ends, the same address reads into that source.
		const later = deps(
			serve(feed(quiz(), band)),
			NOW + CALENDAR_SYNC_LEASE_MS + 1,
		)
		const result = await connectCalendar(
			{
				organizationId: ctx.organization.id,
				userId: ctx.userId,
				address: SECRET_URL,
			},
			later,
		)
		if (!result.ok) throw new Error(result.error)
		expect(result.sourceId).toBe(made.sourceId)
		expect(await sourcesOf()).toHaveLength(1)
		expect(await eventsOf(made.sourceId)).toHaveLength(2)
	})

	it('connecting a calendar that is already connected updates it instead of adding another', async () => {
		const ctx = await setup()
		const { result: first } = await connect(ctx, feed(quiz()))
		if (!first.ok) throw new Error(first.error)
		const { result: again } = await connect(ctx, feed(quiz(), band))
		if (!again.ok) throw new Error(again.error)
		expect(again.sourceId).toBe(first.sourceId)
		expect(await eventsOf(first.sourceId)).toHaveLength(2)
		expect(
			await db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id)),
		).toHaveLength(1)
	})

	/**
	 * A source another request inserts while this one reads its feed: the
	 * moment two connections race. Its `createdAt` is later than this request's
	 * own row, as a millisecond tie or a clock step can make it.
	 */
	function racingInsert(
		ctx: Awaited<ReturnType<typeof setup>>,
		body: string,
		url: string,
	) {
		return vi.fn(async () => {
			await db.insert(SiteEventCalendarSource).values({
				id: `race-${url.length}-${Math.random().toString(36).slice(2)}`,
				organizationId: ctx.organization.id,
				label: 'Racing',
				urlEncrypted: await encryptAsync(
					url,
					getEncryptionKey('INTEGRATION_ENCRYPTION_KEY'),
				),
				urlHint: 'calendar.google.com',
				timezone: 'America/New_York',
				createdById: ctx.userId,
				status: 'syncing',
				nextSyncAt: new Date(NOW + CALENDAR_SYNC_LEASE_MS),
				createdAt: new Date(Date.UTC(2100, 0, 1)),
			})
			return new Response(body, {
				headers: { 'content-type': 'text/calendar; charset=utf-8' },
			})
		})
	}

	it('a connection that loses a race for the last place steps aside, whatever the timestamps say', async () => {
		const ctx = await setup()
		for (let i = 0; i < MAX_CALENDARS_PER_ORGANIZATION - 1; i++) {
			expect((await connect(ctx, feed(quiz()), calendarUrl(i))).result.ok).toBe(
				true,
			)
		}
		const result = await connectCalendar(
			{
				organizationId: ctx.organization.id,
				userId: ctx.userId,
				address: calendarUrl(70),
			},
			deps(racingInsert(ctx, feed(quiz()), calendarUrl(71)) as never),
		)
		expect(result).toEqual({ ok: false, error: 'too_many_calendars' })
		const sources = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		expect(sources).toHaveLength(MAX_CALENDARS_PER_ORGANIZATION)
	})

	it('the same calendar connected twice at once is added once', async () => {
		const ctx = await setup()
		const result = await connectCalendar(
			{
				organizationId: ctx.organization.id,
				userId: ctx.userId,
				address: calendarUrl(80),
			},
			deps(racingInsert(ctx, feed(quiz()), calendarUrl(80)) as never),
		)
		expect(result).toEqual({ ok: false, error: 'busy' })
		const sources = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		expect(sources.map((row) => row.label)).toEqual(['Racing'])
		const both = await Promise.all([
			connect(ctx, feed(band), calendarUrl(81)),
			connect(ctx, feed(band), calendarUrl(81)),
		])
		expect(both.map((r) => r.result.ok).sort()).toEqual([false, true])
		expect(both.find((r) => !r.result.ok)!.result).toEqual({
			ok: false,
			error: 'busy',
		})
		expect(
			await db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id)),
		).toHaveLength(2)
	})

	it('two connections at once never pass the five-calendar limit', async () => {
		const ctx = await setup()
		for (let i = 0; i < MAX_CALENDARS_PER_ORGANIZATION - 1; i++) {
			expect((await connect(ctx, feed(quiz()), calendarUrl(i))).result.ok).toBe(
				true,
			)
		}
		const results = await Promise.all([
			connect(ctx, feed(quiz()), calendarUrl(50)),
			connect(ctx, feed(band), calendarUrl(51)),
		])
		const sources = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		expect(sources).toHaveLength(MAX_CALENDARS_PER_ORGANIZATION)
		expect(results.filter((r) => r.result.ok)).toHaveLength(1)
		expect(results.filter((r) => !r.result.ok).map((r) => r.result)).toEqual([
			{ ok: false, error: 'too_many_calendars' },
		])
	})
})

describe('events appear and stay in step with the calendar', () => {
	it('brings a new calendar event to the site at the next update, within the interval', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz()))
		if (!result.ok) throw new Error(result.error)
		expect(await eventsOf(result.sourceId)).toHaveLength(1)
		const later = NOW + CALENDAR_SYNC_INTERVAL_MS
		const outcome = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(quiz(), band)), later),
		)
		expect(outcome).toMatchObject({ ok: true, report: { created: 1, kept: 1 } })
		const titles = (await eventsOf(result.sourceId))
			.map((row) => titleEn(row.title))
			.sort()
		expect(titles).toEqual(['Live band', 'Quiz night'])
		const [source] = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.id, result.sourceId))
		expect(source!.lastSyncedAt!.getTime()).toBe(later)
		expect(source!.nextSyncAt!.getTime()).toBe(
			later + CALENDAR_SYNC_INTERVAL_MS,
		)
	})

	it('a hidden imported event stays hidden, and its photo and link stay, after updates', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const rows = await eventsOf(result.sourceId)
		const quizRow = rows.find((row) => row.sourceKey?.startsWith('quiz'))!
		await db
			.update(SiteEvent)
			.set({
				status: 'draft',
				imageUrl: 'https://cdn.example/quiz.jpg',
				linkUrl: 'https://tickets.example/quiz',
				linkLabel: JSON.stringify({ en: 'Tickets' }),
				slug: 'my-quiz',
			})
			.where(eq(SiteEvent.id, quizRow.id))
		// The calendar renames it and moves it an hour.
		const changed = quiz('Big quiz night').replace('T200000', 'T190000')
		const outcome = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(changed, band)), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(outcome).toMatchObject({ ok: true, report: { updated: 1 } })
		const [after] = await db
			.select()
			.from(SiteEvent)
			.where(eq(SiteEvent.id, quizRow.id))
		// What the calendar owns follows it...
		expect(titleEn(after!.title)).toBe('Big quiz night')
		expect(after!.startLocal).toBe('2026-03-12T19:00')
		// ...what the operator added does not change.
		expect(after).toMatchObject({
			status: 'draft',
			imageUrl: 'https://cdn.example/quiz.jpg',
			linkUrl: 'https://tickets.example/quiz',
			slug: 'my-quiz',
		})
		// Still hidden from the public site.
		const { events } = await buildPublicEventsPayload(
			{ id: ctx.organization.id, siteDefaultLocale: 'en' },
			{ now: new Date(NOW) },
		)
		expect(events.map((event) => event.title)).toEqual(['Live band'])
	})

	it('removes an event from the site when it is deleted or cancelled in the calendar', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		// Deleted: gone from the feed.
		const deleted = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(band)), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(deleted).toMatchObject({ ok: true, report: { removed: 1, kept: 1 } })
		expect(
			(await eventsOf(result.sourceId)).map((row) => titleEn(row.title)),
		).toEqual(['Live band'])
		const { events } = await buildPublicEventsPayload(
			{ id: ctx.organization.id, siteDefaultLocale: 'en' },
			{ now: new Date(NOW) },
		)
		expect(events.map((event) => event.title)).toEqual(['Live band'])
		// Cancelled: still in the feed, marked cancelled.
		const cancelled = band.replace(
			'SUMMARY:Live band',
			'STATUS:CANCELLED\r\nSUMMARY:Live band',
		)
		// The only event left is cancelled: the calendar now reads as empty. One
		// empty read keeps the site's events (a private or emptied calendar must
		// not wipe them); a second one in a row removes them.
		const first = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(cancelled)), NOW + 2 * CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(first).toEqual({ ok: false, error: 'empty_calendar' })
		expect(await eventsOf(result.sourceId)).toHaveLength(1)
		await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(cancelled)), NOW + 3 * CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(await eventsOf(result.sourceId)).toHaveLength(0)
	})

	it('an emptied calendar keeps its events once, and a calendar that fills again recovers', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const empty = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed()), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(empty).toEqual({ ok: false, error: 'empty_calendar' })
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
		// It comes back: nothing was lost, and the next empty read starts over.
		await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(quiz(), band)), NOW + 2 * CALENDAR_SYNC_INTERVAL_MS),
		)
		const again = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed()), NOW + 3 * CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(again).toEqual({ ok: false, error: 'empty_calendar' })
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
	})

	it('two syncs at once read the calendar once: the other does nothing', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const d = deps(serve(feed(quiz(), band)), NOW + CALENDAR_SYNC_INTERVAL_MS)
		const outcomes = await Promise.all([
			syncCalendarSource(result.sourceId, d),
			syncCalendarSource(result.sourceId, d),
		])
		expect(outcomes.filter((o) => o.ok)).toHaveLength(1)
		expect(outcomes.filter((o) => !o.ok)).toEqual([
			{ ok: false, error: 'not_due' },
		])
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
	})

	it('"Update now" never joins a read that is in progress; a crashed read is taken over when its lease ends', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		// Other tests' sources share this database: run before any of them is due.
		const at = NOW - 60 * 60_000
		const leaseEnd = new Date(at + CALENDAR_SYNC_LEASE_MS)
		// A wake-up holds the source (as its claim leaves it).
		await db
			.update(SiteEventCalendarSource)
			.set({ status: 'syncing', nextSyncAt: leaseEnd })
			.where(eq(SiteEventCalendarSource.id, result.sourceId))
		const fetchMock = serve(feed(quiz(), band))
		expect(
			await syncCalendarSource(result.sourceId, deps(fetchMock, at)),
		).toEqual({ ok: false, error: 'busy' })
		await syncDueCalendars(deps(fetchMock, at))
		expect(fetchMock).not.toHaveBeenCalled()
		const read = async () =>
			(
				await db
					.select()
					.from(SiteEventCalendarSource)
					.where(eq(SiteEventCalendarSource.id, result.sourceId))
			)[0]!
		expect(await read()).toMatchObject({
			status: 'syncing',
			nextSyncAt: leaseEnd,
		})
		// The holder never finished: once the lease is over the sweep reads it.
		const after = leaseEnd.getTime() + 1
		await syncDueCalendars(deps(fetchMock, after))
		expect(await read()).toMatchObject({
			status: 'active',
			lastSyncedAt: new Date(after),
		})
	})

	it('a feed with more upcoming events than the limit deletes nothing', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const flood = Array.from({ length: ICAL_MAX_EVENTS + 20 }, (_, i) =>
			vevent([
				`UID:flood${i}@x`,
				`SUMMARY:Flood ${i}`,
				'DTSTART:20260320T170000Z',
				'DTEND:20260320T180000Z',
			]),
		)
		const outcome = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(...flood)), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(outcome).toEqual({ ok: false, error: 'too_many_events' })
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
	})

	it('what the occurrence cap cuts is not removed, and keeps what the operator added', async () => {
		const ctx = await setup()
		const many = (count: number) =>
			Array.from({ length: count }, (_, i) =>
				vevent([
					`UID:cap${i}@x`,
					`SUMMARY:Cap ${i}`,
					`DTSTART:2026032${String(i % 9)}T${String(10 + (i % 10)).padStart(2, '0')}0000Z`,
					`DTEND:2026032${String(i % 9)}T${String(10 + (i % 10)).padStart(2, '0')}3000Z`,
				]),
			)
		const total = ICAL_MAX_OCCURRENCES + 30
		const { result } = await connect(ctx, feed(...many(total)))
		if (!result.ok) throw new Error(result.error)
		const stored = await eventsOf(result.sourceId)
		expect(stored).toHaveLength(ICAL_MAX_OCCURRENCES)
		// Another read of the same feed removes none of the rest, whatever was cut.
		const again = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(...many(total))), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(again).toMatchObject({ ok: true, report: { removed: 0 } })
		expect(await eventsOf(result.sourceId)).toHaveLength(ICAL_MAX_OCCURRENCES)
	})

	it('an event pushed past the cap by earlier ones keeps its row and what the operator added', async () => {
		const ctx = await setup()
		const at = (i: number, day: number) =>
			vevent([
				`UID:push${i}@x`,
				`SUMMARY:Push ${i}`,
				`DTSTART:202603${String(day).padStart(2, '0')}T${String(10 + (i % 10)).padStart(2, '0')}${String(i % 60).padStart(2, '0')}00Z`,
				`DTEND:202603${String(day).padStart(2, '0')}T${String(10 + (i % 10)).padStart(2, '0')}${String(i % 60).padStart(2, '0')}00Z`.replace(
					/T(\d\d)/u,
					(_, h: string) => `T${String(Number(h) + 1).padStart(2, '0')}`,
				),
			])
		const later = Array.from({ length: ICAL_MAX_OCCURRENCES }, (_, i) =>
			at(i, 20),
		)
		const { result } = await connect(ctx, feed(...later))
		if (!result.ok) throw new Error(result.error)
		const stored = await eventsOf(result.sourceId)
		expect(stored).toHaveLength(ICAL_MAX_OCCURRENCES)
		const last = [...stored].sort(
			(a, b) =>
				b.startLocal.localeCompare(a.startLocal) ||
				(b.sourceKey ?? '').localeCompare(a.sourceKey ?? ''),
		)[0]!
		await db
			.update(SiteEvent)
			.set({ status: 'draft', linkUrl: 'https://tickets.example/x' })
			.where(eq(SiteEvent.id, last.id))
		// Ten earlier events push the latest stored ones past the cap.
		const earlier = Array.from({ length: 10 }, (_, i) => at(1000 + i, 10))
		const again = await syncCalendarSource(
			result.sourceId,
			deps(serve(feed(...earlier, ...later)), NOW + CALENDAR_SYNC_INTERVAL_MS),
		)
		expect(again).toMatchObject({ ok: true, report: { removed: 0 } })
		const [kept] = await db
			.select()
			.from(SiteEvent)
			.where(eq(SiteEvent.id, last.id))
		expect(kept).toMatchObject({
			status: 'draft',
			linkUrl: 'https://tickets.example/x',
		})
	})

	it('never touches events made in the App or imported by another calendar', async () => {
		const ctx = await setup()
		const [own] = await db
			.insert(SiteEvent)
			.values({
				organizationId: ctx.organization.id,
				slug: 'own',
				status: 'published',
				title: JSON.stringify({ en: 'Made here' }),
				startLocal: '2026-03-14T19:00',
				endLocal: '2026-03-14T21:00',
				timezone: 'America/New_York',
			})
			.returning({ id: SiteEvent.id })
		const first = await connect(ctx, feed(quiz()), calendarUrl(1))
		const second = await connect(ctx, feed(band), calendarUrl(2))
		if (!first.result.ok || !second.result.ok) throw new Error('connect')
		// An emptied calendar needs two empty reads in a row to clear its events.
		for (const step of [1, 2]) {
			await syncCalendarSource(
				first.result.sourceId,
				deps(serve(feed()), NOW + step * CALENDAR_SYNC_INTERVAL_MS),
			)
		}
		expect(await eventsOf(first.result.sourceId)).toHaveLength(0)
		expect(await eventsOf(second.result.sourceId)).toHaveLength(1)
		const [kept] = await db
			.select()
			.from(SiteEvent)
			.where(eq(SiteEvent.id, own!.id))
		expect(kept).toBeDefined()
	})

	it('keeps every event and retries in an hour when the calendar cannot be read', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const later = NOW + CALENDAR_SYNC_INTERVAL_MS
		for (const response of [
			() => new Response('nope', { status: 503 }),
			() =>
				new Response('<html><script>alert(1)</script></html>', {
					headers: { 'content-type': 'text/html' },
				}),
			// A feed cut off before its end must not look like an empty calendar.
			() =>
				new Response('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:cut@x', {
					headers: { 'content-type': 'text/calendar' },
				}),
		]) {
			const d = {
				...deps(serve(''), later),
				fetch: vi.fn(async () => response()) as never,
			}
			const outcome = await syncCalendarSource(result.sourceId, d)
			// A bad answer is a refusal to remove anything.
			expect(outcome.ok).toBe(false)
			expect(await eventsOf(result.sourceId)).toHaveLength(2)
		}
		const failing = await syncCalendarSource(result.sourceId, {
			...deps(serve(''), later),
			fetch: vi.fn(async () => new Response('x', { status: 500 })) as never,
		})
		expect(failing).toEqual({ ok: false, error: 'fetch_failed' })
		const [source] = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.id, result.sourceId))
		expect(source).toMatchObject({ status: 'error', lastError: 'fetch_failed' })
		expect(source!.nextSyncAt!.getTime()).toBe(
			later + CALENDAR_FAILURE_RETRY_MS,
		)
		// The error is a code: never the address.
		expect(JSON.stringify(source)).not.toContain('SECRETTOKEN123')
	})

	it('does nothing while website events are off, and a paused source is skipped', async () => {
		const ctx = await setup({ events: false })
		const connected = await connect(ctx, feed(quiz()))
		expect(connected.result.ok).toBe(true)
		if (!connected.result.ok) return
		const fetchMock = serve(feed(quiz(), band))
		expect(
			await syncCalendarSource(
				connected.result.sourceId,
				deps(fetchMock, NOW + 1),
			),
		).toEqual({ ok: false, error: 'events_disabled' })
		expect(fetchMock).not.toHaveBeenCalled()
		await db
			.update(SiteEventCalendarSource)
			.set({ status: 'paused' })
			.where(eq(SiteEventCalendarSource.id, connected.result.sourceId))
		expect(
			await syncCalendarSource(connected.result.sourceId, deps(fetchMock)),
		).toEqual({
			ok: false,
			error: 'paused',
		})
	})

	it('a wake-up for a source that was already synced does nothing, so wake-ups never multiply', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz()))
		if (!result.ok) throw new Error(result.error)
		const d = deps(serve(feed(quiz())), NOW + 60_000)
		expect(
			await syncCalendarSource(result.sourceId, d, { onlyIfDue: true }),
		).toEqual({
			ok: false,
			error: 'not_due',
		})
		expect(d.fetch).not.toHaveBeenCalled()
		expect(d.wake).not.toHaveBeenCalled()
	})
})

describe('the hourly sweep', () => {
	it('syncs only the sources that are due and lets one failure pass', async () => {
		const ctx = await setup()
		const a = await connect(ctx, feed(quiz()), calendarUrl(1))
		const b = await connect(ctx, feed(band), calendarUrl(2))
		const c = await connect(ctx, feed(quiz()), calendarUrl(3))
		if (!a.result.ok || !b.result.ok || !c.result.ok) throw new Error('connect')
		expect(
			new Set([a, b, c].map((x) => x.result.ok && x.result.sourceId)).size,
		).toBe(3)
		const later = NOW + CALENDAR_SYNC_INTERVAL_MS + 1
		// `c` is not due yet.
		await db
			.update(SiteEventCalendarSource)
			.set({ nextSyncAt: new Date(later + 3_600_000) })
			.where(eq(SiteEventCalendarSource.id, c.result.sourceId))
		const seen: string[] = []
		const d = {
			...deps(serve(''), later),
			fetch: vi.fn(async () => {
				seen.push('call')
				if (seen.length === 1) throw new Error('network down')
				return new Response(feed(quiz(), band), {
					headers: { 'content-type': 'text/calendar' },
				})
			}) as never,
		}
		const sweep = await syncDueCalendars(d)
		expect(sweep.synced + sweep.failed).toBeGreaterThanOrEqual(2)
		expect(sweep.failed).toBeGreaterThanOrEqual(1)
		expect(sweep.synced).toBeGreaterThanOrEqual(1)
		expect(seen.length).toBeLessThanOrEqual(sweep.due)
		// `c` was left alone.
		const [source] = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.id, c.result.sourceId))
		expect(source!.lastSyncedAt!.getTime()).toBe(NOW)
	})
})

describe('the sweep stays within one invocation', () => {
	it('stops after its write budget and leaves the rest due', async () => {
		const ctx = await setup()
		const a = await connect(ctx, feed(quiz()), calendarUrl(1))
		const b = await connect(ctx, feed(quiz()), calendarUrl(2))
		if (!a.result.ok || !b.result.ok) throw new Error('connect')
		// Other tests' sources share this database: make these two the only due ones.
		const at = NOW - 60 * 60_000
		await db
			.update(SiteEventCalendarSource)
			.set({ nextSyncAt: new Date(at - 1) })
			.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		const renamed = deps(serve(feed(quiz('Trivia night'))), at)
		const sweep = await syncDueCalendars(renamed, { writeBudget: 1 })
		expect(sweep).toMatchObject({ due: 2, synced: 1, failed: 0 })
		const sources = await db
			.select()
			.from(SiteEventCalendarSource)
			.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id))
		// One was read; the other is still due for the next run.
		expect(sources.filter((s) => s.nextSyncAt!.getTime() <= at)).toHaveLength(1)
	})
})

describe('disconnecting', () => {
	it('removes the connection and its imported events, nothing else', async () => {
		const ctx = await setup()
		const { result } = await connect(ctx, feed(quiz(), band))
		if (!result.ok) throw new Error(result.error)
		const other = await setup()
		expect(
			await disconnectCalendar({
				organizationId: other.organization.id,
				sourceId: result.sourceId,
				purge: vi.fn(),
			}),
		).toEqual({ ok: false })
		expect(await eventsOf(result.sourceId)).toHaveLength(2)
		expect(
			await disconnectCalendar({
				organizationId: ctx.organization.id,
				sourceId: result.sourceId,
				purge: vi.fn(),
			}),
		).toEqual({ ok: true })
		expect(await eventsOf(result.sourceId)).toHaveLength(0)
		expect(
			await db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.id, result.sourceId)),
		).toHaveLength(0)
	})
})

describe('the address is guarded against server-side request forgery', () => {
	const calendar = feed(quiz())
	const ok = (body = calendar) =>
		vi.fn(
			async () =>
				new Response(body, { headers: { 'content-type': 'text/calendar' } }),
		)

	it('refuses http, private hosts, internal names and private DNS answers', async () => {
		for (const [url, resolve] of [
			['http://calendar.example/x.ics', publicResolve],
			['https://localhost/x.ics', publicResolve],
			['https://127.0.0.1/x.ics', publicResolve],
			['https://169.254.169.254/latest/meta-data', publicResolve],
			['https://[::1]/x.ics', publicResolve],
			['https://internal.service.internal/x.ics', publicResolve],
			['https://calendar.example/x.ics', async () => ['10.0.0.5']],
			['https://calendar.example/x.ics', async () => ['192.168.1.9']],
			['https://calendar.example/x.ics', async () => []],
		] as const) {
			const fetchMock = ok()
			const result = await fetchCalendarFeed(url, {
				fetch: fetchMock as unknown as typeof fetch,
				resolve,
			})
			expect({ url, ok: result.ok }).toEqual({ url, ok: false })
			expect({ url, calls: fetchMock.mock.calls.length }).toEqual({
				url,
				calls: 0,
			})
		}
	})

	it('a name lookup that hangs ends at the deadline, like a slow download', async () => {
		const fetchMock = vi.fn()
		const result = await fetchCalendarFeed('https://calendar.example/a.ics', {
			fetch: fetchMock as unknown as typeof fetch,
			resolve: () => new Promise<string[]>(() => {}),
			timeoutMs: 50,
		})
		expect(result).toEqual({ ok: false, error: 'fetch_failed' })
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('checks every redirect hop again', async () => {
		let hop = 0
		const fetchMock = vi.fn(async () => {
			hop++
			return hop === 1
				? new Response(null, {
						status: 302,
						headers: { location: 'https://169.254.169.254/latest/meta-data' },
					})
				: new Response(calendar, {
						headers: { 'content-type': 'text/calendar' },
					})
		})
		const result = await fetchCalendarFeed('https://calendar.example/a.ics', {
			fetch: fetchMock as unknown as typeof fetch,
			resolve: publicResolve,
		})
		expect(result).toEqual({ ok: false, error: 'url_not_allowed' })
		expect(fetchMock).toHaveBeenCalledTimes(1)
		// A redirect to a public https host is followed.
		hop = 1
		const followed = await fetchCalendarFeed('https://calendar.example/a.ics', {
			fetch: vi.fn(async (url: string) =>
				new URL(url).hostname === 'calendar.example'
					? new Response(null, {
							status: 301,
							headers: { location: 'https://cdn.calendar.example/b.ics' },
						})
					: new Response(calendar, {
							headers: { 'content-type': 'text/calendar' },
						}),
			) as never,
			resolve: publicResolve,
		})
		expect(followed.ok).toBe(true)
		// A redirect loop ends.
		const loop = await fetchCalendarFeed('https://calendar.example/a.ics', {
			fetch: vi.fn(
				async () =>
					new Response(null, {
						status: 302,
						headers: { location: 'https://calendar.example/a.ics' },
					}),
			) as never,
			resolve: publicResolve,
		})
		expect(loop).toEqual({ ok: false, error: 'fetch_failed' })
	})

	it('a body that stalls after the headers is a failed read', async () => {
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('BEGIN:VCALENDAR\r\n'))
			},
		})
		const result = await fetchCalendarFeed('https://calendar.example/a.ics', {
			fetch: vi.fn(
				async () =>
					new Response(stalled, {
						headers: { 'content-type': 'text/calendar' },
					}),
			) as never,
			resolve: publicResolve,
			timeoutMs: 50,
		})
		expect(result).toEqual({ ok: false, error: 'fetch_failed' })
	})

	it('refuses anything that is not a calendar, and anything too large', async () => {
		const html = await fetchCalendarFeed('https://calendar.example/x', {
			fetch: ok('<html></html>') as never,
			resolve: publicResolve,
		})
		expect(html).toEqual({ ok: false, error: 'invalid_calendar' })
		const json = await fetchCalendarFeed('https://calendar.example/x', {
			fetch: vi.fn(
				async () =>
					new Response('{"a":1}', {
						headers: { 'content-type': 'application/json' },
					}),
			) as never,
			resolve: publicResolve,
		})
		expect(json).toEqual({ ok: false, error: 'invalid_calendar' })
		const huge = await fetchCalendarFeed('https://calendar.example/x', {
			fetch: vi.fn(
				async () =>
					new Response(`BEGIN:VCALENDAR\n${'X'.repeat(3 * 1024 * 1024)}`, {
						headers: { 'content-type': 'text/calendar' },
					}),
			) as never,
			resolve: publicResolve,
		})
		expect(huge).toEqual({ ok: false, error: 'too_large' })
	})

	it('connect stores nothing for an address it refuses', async () => {
		const ctx = await setup()
		for (const address of [
			'http://calendar.example/x.ics',
			'https://169.254.169.254/x',
			'javascript:alert(1)',
			'not an address',
			'',
		]) {
			const { result } = await connect(ctx, feed(quiz()), address)
			expect({ address, ok: result.ok }).toEqual({ address, ok: false })
		}
		expect(
			await db
				.select()
				.from(SiteEventCalendarSource)
				.where(eq(SiteEventCalendarSource.organizationId, ctx.organization.id)),
		).toHaveLength(0)
	})
})
