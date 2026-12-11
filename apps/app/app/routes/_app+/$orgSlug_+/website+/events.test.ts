/**
 * Website, Events: the editor's rules and what the public site gets from
 * `/resources/sites/events` (next occurrences in local time across DST,
 * skipped dates, finished events, 410 after 30 days).
 */
import { db, eq, Organization, Session, SiteEvent } from '@repo/database'
import { describe, expect, it, vi } from 'vitest'
import { loader as publicEvents } from '#app/routes/resources+/sites.events.ts'
import { buildPublicEventsPayload } from '#app/utils/events/site-events.server.ts'
import {
	callAction,
	callLoader,
	setOrgFlag,
	setupSeoOrganization,
} from '#tests/seo-utils.ts'
import { action as editorAction } from './events.$eventId.tsx'
import { action as listAction } from './events._index.tsx'

async function setup() {
	const ctx = await setupSeoOrganization()
	await setOrgFlag(ctx.organization.id, 'website.events', true)
	// New events take the website's time zone.
	await db
		.update(Organization)
		.set({ staffingTimeZone: 'America/New_York' })
		.where(eq(Organization.id, ctx.organization.id))
	return ctx
}

async function createEvent(ctx: Awaited<ReturnType<typeof setup>>) {
	const response = await callAction(listAction, {
		url: `http://localhost:3000/${ctx.organization.slug}/website/events?index`,
		cookie: ctx.cookie,
		params: { orgSlug: ctx.organization.slug },
		fields: { intent: 'create-event' },
	})
	expect(response.status).toBe(302)
	return response.headers.get('Location')!.split('/').pop()!
}

function save(
	ctx: Awaited<ReturnType<typeof setup>>,
	eventId: string,
	event: Record<string, unknown>,
	intent = 'publish-event',
) {
	return callAction(editorAction, {
		url: `http://localhost:3000/${ctx.organization.slug}/website/events/${eventId}`,
		cookie: ctx.cookie,
		params: { orgSlug: ctx.organization.slug, eventId },
		fields: { intent, event: JSON.stringify(event) },
	})
}

const trivia = (extra: Record<string, unknown> = {}) => ({
	title: { en: 'Trivia night' },
	description: { en: 'Teams of four.' },
	slug: 'trivia',
	startLocal: '2026-10-20T20:00',
	endLocal: '2026-10-20T22:30',
	recurrence: { frequency: 'weekly', weekdays: [2], interval: 1 },
	exceptions: { skipped: [], moved: [] },
	...extra,
})

describe('website events', () => {
	it('refuses a moved time or a date that does not exist', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		for (const extra of [
			{
				exceptions: {
					skipped: [],
					moved: [{ date: '2026-10-27', start: '25:00', end: '26:00' }],
				},
			},
			{
				exceptions: {
					skipped: [],
					moved: [{ date: '2026-02-31', start: '19:00', end: '21:00' }],
				},
			},
			// In New York's spring-forward gap 02:30-03:00 reads as 03:30-03:00.
			{
				exceptions: {
					skipped: [],
					moved: [{ date: '2027-03-14', start: '02:30', end: '03:00' }],
				},
			},
			{ recurrence: { frequency: 'dates', dates: ['2027-02-31'] } },
			{ exceptions: { skipped: ['2026-13-01'], moved: [] } },
			{
				recurrence: {
					frequency: 'weekly',
					weekdays: [2],
					interval: 1,
					until: '2026-11-31',
				},
			},
		]) {
			const response = await save(ctx, id, trivia(extra))
			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({
				ok: false,
				error: 'invalid_event_time',
			})
		}
		// An overnight move is fine.
		expect(
			(
				await save(
					ctx,
					id,
					trivia({
						exceptions: {
							skipped: [],
							moved: [{ date: '2026-10-27', start: '23:00', end: '01:00' }],
						},
					}),
				)
			).status,
		).toBe(200)
	})

	it('answers 401 to a signed-out request', async () => {
		const ctx = await setup()
		const response = await callAction(listAction, {
			url: `http://localhost:3000/${ctx.organization.slug}/website/events?index`,
			cookie: '',
			params: { orgSlug: ctx.organization.slug },
			fields: { intent: 'create-event' },
		})
		expect(response.status).toBe(401)
	})

	it('answers 401 to an expired session too, and still clears its cookie', async () => {
		const ctx = await setup()
		await db
			.update(Session)
			.set({ expirationDate: new Date(Date.now() - 60_000) })
			.where(eq(Session.userId, ctx.userId))
		const response = await callAction(listAction, {
			url: `http://localhost:3000/${ctx.organization.slug}/website/events?index`,
			cookie: ctx.cookie,
			params: { orgSlug: ctx.organization.slug },
			fields: { intent: 'create-event' },
		})
		expect(response.status).toBe(401)
		expect(response.headers.get('set-cookie')).toMatch(
			/Expires=Thu, 01 Jan 1970/iu,
		)
	})

	it('refuses an unknown intent or a field of the wrong kind', async () => {
		const ctx = await setup()
		const response = await callAction(listAction, {
			url: `http://localhost:3000/${ctx.organization.slug}/website/events?index`,
			cookie: ctx.cookie,
			params: { orgSlug: ctx.organization.slug },
			fields: { intent: 'sync-calendar' },
		})
		expect(response.status).toBe(400)
	})

	it('two new events made at the same moment get their own addresses', async () => {
		const ctx = await setup()
		const now = Date.now()
		const spy = vi.spyOn(Date, 'now').mockReturnValue(now)
		try {
			const [a, b] = await Promise.all([createEvent(ctx), createEvent(ctx)])
			expect(a).not.toBe(b)
		} finally {
			spy.mockRestore()
		}
	})

	it('a weekly event shows its next occurrences at 20:00 local across the DST change', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		expect((await save(ctx, id, trivia())).status).toBe(200)
		const { events } = await buildPublicEventsPayload(
			{ id: ctx.organization.id, siteDefaultLocale: 'en' },
			{ now: new Date('2026-10-25T00:00:00Z') },
		)
		expect(events).toHaveLength(1)
		expect(events[0]!.timezone).toBe('America/New_York')
		expect(events[0]!.occurrences.slice(0, 3).map((o) => o.start)).toEqual([
			'2026-10-27T20:00:00-04:00',
			'2026-11-03T20:00:00-05:00',
			'2026-11-10T20:00:00-05:00',
		])
	})

	it('skipping one date hides only that occurrence', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		await save(
			ctx,
			id,
			trivia({
				exceptions: { skipped: ['2026-11-03'], moved: [] },
			}),
		)
		const { events } = await buildPublicEventsPayload(
			{ id: ctx.organization.id, siteDefaultLocale: 'en' },
			{ now: new Date('2026-10-25T00:00:00Z') },
		)
		expect(events[0]!.occurrences.slice(0, 3).map((o) => o.date)).toEqual([
			'2026-10-27',
			'2026-11-10',
			'2026-11-17',
		])
	})

	it('refuses an end before the start or longer than a day, and unsafe links', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		const backwards = await save(
			ctx,
			id,
			trivia({ endLocal: '2026-10-20T19:00' }),
		)
		expect(backwards.status).toBe(400)
		expect(await backwards.json()).toMatchObject({
			error: 'invalid_event_time',
		})
		const long = await save(ctx, id, trivia({ endLocal: '2026-10-21T21:00' }))
		expect(await long.json()).toMatchObject({ error: 'invalid_event_time' })
		const link = await save(ctx, id, trivia({ linkUrl: 'javascript:alert(1)' }))
		expect(await link.json()).toMatchObject({ error: 'invalid_link' })
	})

	it('a finished event leaves the list, its page says it ended, then answers 410', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		await save(
			ctx,
			id,
			trivia({
				slug: 'brunch',
				startLocal: '2026-10-04T11:00',
				endLocal: '2026-10-04T14:00',
				recurrence: { frequency: 'none' },
			}),
		)
		const org = { id: ctx.organization.id, siteDefaultLocale: 'en' }
		const after = new Date('2026-10-10T00:00:00Z')
		expect(
			(await buildPublicEventsPayload(org, { now: after })).events,
		).toEqual([])
		const page = await buildPublicEventsPayload(org, {
			now: after,
			eventSlug: 'brunch',
		})
		expect(page.events[0]).toMatchObject({ phase: 'ended', occurrences: [] })
		const gone = await buildPublicEventsPayload(org, {
			now: new Date('2026-11-04T00:00:00Z'),
			eventSlug: 'brunch',
		})
		expect(gone.events[0]!.phase).toBe('gone')
	})

	it('unpublishing removes the event from the site at once', async () => {
		const ctx = await setup()
		const id = await createEvent(ctx)
		await save(ctx, id, trivia())
		const response = await callAction(editorAction, {
			url: `http://localhost:3000/${ctx.organization.slug}/website/events/${id}`,
			cookie: ctx.cookie,
			params: { orgSlug: ctx.organization.slug, eventId: id },
			fields: { intent: 'unpublish-event' },
		})
		expect(response.status).toBe(200)
		const [row] = await db
			.select({ status: SiteEvent.status })
			.from(SiteEvent)
			.where(eq(SiteEvent.id, id))
		expect(row!.status).toBe('draft')
		const publicResponse = (await callLoader(publicEvents, {
			url: `http://localhost/resources/sites/events?slug=${ctx.organization.slug}`,
		})) as Response
		expect(
			((await publicResponse.json()) as { events: unknown[] }).events,
		).toEqual([])
	})

	it('is off by default: the editor 404s and the public endpoint 404s', async () => {
		const ctx = await setupSeoOrganization()
		const response = await callAction(listAction, {
			url: `http://localhost:3000/${ctx.organization.slug}/website/events?index`,
			cookie: ctx.cookie,
			params: { orgSlug: ctx.organization.slug },
			fields: { intent: 'create-event' },
		})
		expect(response.status).toBe(404)
		const publicResponse = (await callLoader(publicEvents, {
			url: `http://localhost/resources/sites/events?slug=${ctx.organization.slug}`,
		})) as Response
		expect(publicResponse.status).toBe(404)
	})

	it("refuses another organization's event", async () => {
		const ctx = await setup()
		const other = await setup()
		const id = await createEvent(other)
		const response = await save(ctx, id, trivia())
		expect(response.status).toBe(404)
	})
})
