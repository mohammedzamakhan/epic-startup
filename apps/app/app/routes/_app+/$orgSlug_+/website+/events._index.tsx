/**
 * Website, Events (flag `website.events`): the list, connected calendars, and
 * "New event" (a draft opened in the editor). 404 while the flag is off. Read
 * with `read:website:any`, change with `update:website:any`.
 */
import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { createId } from '@paralleldrive/cuid2'
import { requireUserId } from '@repo/auth'
import { eventPhase, nextOccurrence } from '@repo/common/site-events'
import { pickLocalized } from '@repo/common/site-locales'
import { addDays, formatDate, localParts } from '@repo/common/zoned-time'
import {
	and,
	asc,
	db,
	desc,
	eq,
	SiteEvent,
	SiteEventCalendarSource,
} from '@repo/database'
import { Badge } from '@repo/ui/badge'
import { Button } from '@repo/ui/button'
import { Frame } from '@repo/ui/frame'
import { Input } from '@repo/ui/input'
import { PageHeader } from '@repo/ui/page-header'
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@repo/ui/table'
import { useEffect, useRef, useState } from 'react'
import {
	type ActionFunctionArgs,
	Link,
	type LoaderFunctionArgs,
	redirect,
	useFetcher,
	useLoaderData,
} from 'react-router'
import { z } from 'zod'
import { EmptyState } from '#app/components/empty-state.tsx'
import { requireEventsAccess } from '#app/utils/events/access.server.ts'
import {
	connectCalendar,
	disconnectCalendar,
	syncCalendarSource,
} from '#app/utils/events/calendar-sync.server.ts'
import { scheduleOf } from '#app/utils/events/site-events.server.ts'
import { getSiteTimeZone } from '#app/utils/website/site-time-zone.server.ts'

export async function loader({ request, params }: LoaderFunctionArgs) {
	const organization = await requireEventsAccess(
		request,
		params.orgSlug,
		'read',
	)
	const defaultLocale = organization.siteDefaultLocale || 'en'
	const rows = await db
		.select()
		.from(SiteEvent)
		.where(eq(SiteEvent.organizationId, organization.id))
		.orderBy(desc(SiteEvent.updatedAt))
	const now = Date.now()
	// Connected calendars: the host only, never the address.
	const sources = await db
		.select({
			id: SiteEventCalendarSource.id,
			label: SiteEventCalendarSource.label,
			urlHint: SiteEventCalendarSource.urlHint,
			status: SiteEventCalendarSource.status,
			lastError: SiteEventCalendarSource.lastError,
			lastSyncedAt: SiteEventCalendarSource.lastSyncedAt,
		})
		.from(SiteEventCalendarSource)
		.where(eq(SiteEventCalendarSource.organizationId, organization.id))
		.orderBy(asc(SiteEventCalendarSource.createdAt))
	return {
		calendars: sources.map((source) => ({
			...source,
			lastSyncedAt: source.lastSyncedAt?.toISOString() ?? null,
		})),
		events: rows.map((row) => {
			const schedule = scheduleOf(row)
			const next = nextOccurrence(schedule, now)
			return {
				id: row.id,
				title: pickLocalized(row.title, defaultLocale, defaultLocale),
				slug: row.slug,
				status: row.status,
				phase: eventPhase(schedule, now),
				next: next.ok ? next.occurrence.start : null,
				timezone: row.timezone,
				repeats: schedule.recurrence.frequency !== 'none',
				fromCalendar: row.sourceId !== null,
			}
		}),
	}
}

const sourceIdField = z.string().min(1).max(64)

/** Each intent and only its own fields; a file in a text field is refused. */
const listActionSchema = z.discriminatedUnion('intent', [
	z.object({
		intent: z.literal('connect-calendar'),
		address: z.string().max(2000),
		label: z.string().max(200).optional(),
	}),
	z.object({ intent: z.literal('sync-calendar'), sourceId: sourceIdField }),
	z.object({
		intent: z.literal('disconnect-calendar'),
		sourceId: sourceIdField,
	}),
	z.object({ intent: z.literal('create-event') }),
])

export async function action({ request, params }: ActionFunctionArgs) {
	const organization = await requireEventsAccess(
		request,
		params.orgSlug,
		'update',
	)
	const userId = await requireUserId(request)
	const parsed = listActionSchema.safeParse(
		Object.fromEntries(await request.formData()),
	)
	if (!parsed.success) {
		return Response.json(
			{ ok: false, error: 'invalid_intent' },
			{ status: 400 },
		)
	}
	const input = parsed.data
	if (input.intent === 'connect-calendar') {
		const result = await connectCalendar({
			organizationId: organization.id,
			userId,
			address: input.address,
			label: input.label ?? '',
		})
		if (!result.ok) {
			return Response.json(
				{ ok: false, error: result.error },
				{ status: result.error === 'too_many_calendars' ? 409 : 400 },
			)
		}
		return Response.json({ ok: true, report: result.report })
	}
	if (input.intent === 'sync-calendar') {
		const sourceId = input.sourceId
		const [owned] = await db
			.select({ id: SiteEventCalendarSource.id })
			.from(SiteEventCalendarSource)
			.where(
				and(
					eq(SiteEventCalendarSource.id, sourceId),
					eq(SiteEventCalendarSource.organizationId, organization.id),
				),
			)
			.limit(1)
		if (!owned) {
			return Response.json({ ok: false, error: 'not_found' }, { status: 404 })
		}
		const outcome = await syncCalendarSource(owned.id)
		return outcome.ok
			? Response.json({ ok: true, report: outcome.report })
			: Response.json(
					{ ok: false, error: outcome.error },
					{ status: outcome.error === 'busy' ? 409 : 502 },
				)
	}
	if (input.intent === 'disconnect-calendar') {
		const result = await disconnectCalendar({
			organizationId: organization.id,
			sourceId: input.sourceId,
		})
		return result.ok
			? Response.json({ ok: true })
			: Response.json({ ok: false, error: 'not_found' }, { status: 404 })
	}
	// Tomorrow in the website's time zone, which the event's times use.
	const timezone = await getSiteTimeZone(organization.id)
	const today = localParts(Date.now(), timezone)
	const tomorrow = addDays(formatDate(today.year, today.month, today.day), 1)
	const defaultLocale = organization.siteDefaultLocale || 'en'
	// The draft's address carries its own id, so two drafts made at the same
	// moment never collide.
	const id = createId()
	const [created] = await db
		.insert(SiteEvent)
		.values({
			id,
			organizationId: organization.id,
			slug: `event-${id}`,
			status: 'draft',
			title: JSON.stringify({ [defaultLocale]: 'New event' }),
			startLocal: `${tomorrow}T19:00`,
			endLocal: `${tomorrow}T21:00`,
			timezone,
		})
		.returning({ id: SiteEvent.id })
	return redirect(`/${organization.slug}/website/events/${created!.id}`)
}

export default function WebsiteEventsRoute() {
	const { events, calendars } = useLoaderData<typeof loader>()
	const { _, i18n } = useLingui()
	const createFetcher = useFetcher()
	const phaseLabel = {
		upcoming: msg`Upcoming`,
		ended: msg`Ended`,
		gone: msg`Ended`,
	} as const
	return (
		<div className="space-y-6">
			<PageHeader
				title={<Trans>Events</Trans>}
				description={
					<Trans>
						Announce workshops, meetups or an open day. Each event gets its own
						page with an Add to calendar file.
					</Trans>
				}
				headingLevel="h2"
				size="section"
				actions={
					<createFetcher.Form method="POST">
						<input type="hidden" name="intent" value="create-event" />
						<Button type="submit" disabled={createFetcher.state !== 'idle'}>
							<Trans>New event</Trans>
						</Button>
					</createFetcher.Form>
				}
			/>
			<CalendarSources calendars={calendars} />
			{events.length === 0 ? (
				<EmptyState
					title={_(msg`No events yet`)}
					description={_(
						msg`Add an event, then put the Upcoming events section on any page.`,
					)}
					icons={['calendar']}
				/>
			) : (
				<Frame className="w-full">
					<Table variant="card">
						<TableHeader>
							<TableRow>
								<TableHead>
									<Trans>Event</Trans>
								</TableHead>
								<TableHead>
									<Trans>Status</Trans>
								</TableHead>
								<TableHead>
									<Trans>Next</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{events.map((event) => (
								<TableRow key={event.id}>
									<TableCell>
										<Link
											to={event.id}
											className="hover:text-primary font-medium wrap-anywhere"
										>
											{event.title || event.slug}
										</Link>
										{event.repeats ? (
											<Badge variant="outline" className="ms-2">
												<Trans>Repeats</Trans>
											</Badge>
										) : null}
										{event.fromCalendar ? (
											<Badge
												variant="outline"
												className="ms-2"
												data-testid="from-calendar"
											>
												<Trans>From calendar</Trans>
											</Badge>
										) : null}
									</TableCell>
									<TableCell>
										<Badge
											variant={
												event.status === 'published' ? 'secondary' : 'outline'
											}
										>
											{event.status === 'published' ? (
												<Trans>Published</Trans>
											) : event.fromCalendar ? (
												<Trans>Hidden</Trans>
											) : (
												<Trans>Draft</Trans>
											)}
										</Badge>{' '}
										<span className="text-muted-foreground text-xs">
											{_(phaseLabel[event.phase])}
										</span>
									</TableCell>
									<TableCell className="text-muted-foreground text-sm">
										{event.next
											? i18n.date(new Date(event.next), {
													dateStyle: 'medium',
													timeStyle: 'short',
													timeZone: event.timezone,
												})
											: '—'}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</Frame>
			)}
		</div>
	)
}

const CALENDAR_ERRORS = {
	invalid_calendar_address: msg`Paste the calendar's public address, a webcal:// link or its calendar ID.`,
	url_not_allowed: msg`That address cannot be used. It must be a public https:// address.`,
	fetch_failed: msg`We could not read that calendar. Check that it is public, or paste its secret address.`,
	invalid_calendar: msg`That address does not lead to a calendar.`,
	too_large: msg`That calendar is too large to import.`,
	too_many_events: msg`That calendar has too many events to import. Use a calendar with fewer, or remove repeating events that have ended (finished one-off events do not count).`,
	too_many_calendars: msg`You have connected the most calendars you can.`,
	busy: msg`This calendar is being updated right now. Try again in a few minutes.`,
	not_found: msg`That calendar is no longer connected.`,
} as const

/**
 * Connect a Google Calendar (or any public iCalendar feed): paste the public
 * (or secret) address. It is read a few times a day and never written to.
 */
function CalendarSources({
	calendars,
}: {
	calendars: Array<{
		id: string
		label: string
		urlHint: string
		status: string
		lastError: string | null
		lastSyncedAt: string | null
	}>
}) {
	const { _ } = useLingui()
	const fetcher = useFetcher<{ ok: boolean; error?: string }>()
	const [address, setAddress] = useState('')
	// The address waiting for the server: cleared only once it is connected,
	// and only if it was not changed in the meantime.
	const [submitted, setSubmitted] = useState<string | null>(null)
	const busy = fetcher.state !== 'idle'
	// Only the answer to this submit counts: `fetcher.data` still holds the
	// previous one until the new request has gone out and come back.
	const sawRequest = useRef(false)
	useEffect(() => {
		if (submitted === null) return
		if (fetcher.state !== 'idle') {
			sawRequest.current = true
			return
		}
		if (!sawRequest.current || !fetcher.data) return
		sawRequest.current = false
		if (fetcher.data.ok) {
			setAddress((current) => (current === submitted ? '' : current))
		}
		setSubmitted(null)
	}, [submitted, fetcher.state, fetcher.data])
	const error =
		fetcher.data && !fetcher.data.ok && fetcher.data.error
			? _(
					CALENDAR_ERRORS[
						(fetcher.data.error in CALENDAR_ERRORS
							? fetcher.data.error
							: 'fetch_failed') as keyof typeof CALENDAR_ERRORS
					],
				)
			: null
	return (
		<section aria-labelledby="calendar-title" className="space-y-3">
			<div>
				<h3 id="calendar-title" className="text-base font-medium">
					<Trans>Google Calendar</Trans>
				</h3>
				<p className="text-muted-foreground mt-1 text-sm">
					<Trans>
						Show a calendar's upcoming events here too. We read it a few times a
						day and never change it. You can hide an event, add a photo and a
						ticket or sign-up link; those stay when the calendar updates.
					</Trans>
				</p>
			</div>
			<form
				className="flex flex-col gap-2 sm:flex-row"
				onSubmit={(event) => {
					event.preventDefault()
					sawRequest.current = false
					setSubmitted(address)
					void fetcher.submit(
						{ intent: 'connect-calendar', address },
						{ method: 'POST' },
					)
				}}
			>
				<Input
					value={address}
					onChange={(event) => setAddress(event.target.value)}
					placeholder={_(msg`Calendar address (public or secret)`)}
					aria-label={_(msg`Calendar address`)}
					autoComplete="off"
					spellCheck={false}
					className="sm:flex-1"
				/>
				<Button type="submit" disabled={busy || !address.trim()}>
					<Trans>Connect calendar</Trans>
				</Button>
			</form>
			{error ? (
				<p role="alert" className="text-destructive text-sm">
					{error}
				</p>
			) : null}
			{calendars.length ? (
				<ul
					className="divide-border divide-y rounded-lg border"
					data-testid="calendars"
				>
					{calendars.map((calendar) => (
						<li
							key={calendar.id}
							className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
						>
							<div className="min-w-0">
								<p className="font-medium wrap-anywhere">{calendar.label}</p>
								<p className="text-muted-foreground text-xs">
									{calendar.urlHint}
									{calendar.lastSyncedAt ? (
										<>
											{' · '}
											<UpdatedAt iso={calendar.lastSyncedAt} />
										</>
									) : null}
									{calendar.status === 'error' ? (
										<span className="text-destructive">
											{' · '}
											<Trans>Could not be read, trying again soon</Trans>
										</span>
									) : null}
								</p>
							</div>
							<div className="flex gap-2">
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={busy}
									onClick={() =>
										void fetcher.submit(
											{ intent: 'sync-calendar', sourceId: calendar.id },
											{ method: 'POST' },
										)
									}
								>
									<Trans>Update now</Trans>
								</Button>
								<Button
									type="button"
									variant="destructive"
									size="sm"
									disabled={busy}
									onClick={() => {
										if (
											window.confirm(
												_(
													msg`Disconnect this calendar? Its events are removed from your website.`,
												),
											)
										) {
											void fetcher.submit(
												{
													intent: 'disconnect-calendar',
													sourceId: calendar.id,
												},
												{ method: 'POST' },
											)
										}
									}}
								>
									<Trans>Disconnect</Trans>
								</Button>
							</div>
						</li>
					))}
				</ul>
			) : null}
		</section>
	)
}

function UpdatedAt({ iso }: { iso: string }) {
	const { i18n } = useLingui()
	const when = i18n.date(new Date(iso), {
		dateStyle: 'medium',
		timeStyle: 'short',
	})
	return <Trans>Updated {when}</Trans>
}
