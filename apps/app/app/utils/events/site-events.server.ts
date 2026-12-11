/**
 * Website events (flag `website.events`): announcements with a time and an
 * optional link, one-off or repeating. Expanded with
 * `@repo/common/site-events` (DST-safe). Public marketing content only: an
 * event links to a page or an outside address, it never takes bookings.
 */
import {
	eventPhase,
	expandOccurrences,
	lastOccurrenceEndMs,
	MAX_LISTED_OCCURRENCES,
	parseExceptions,
	parseRecurrence,
	siteEventExceptionsSchema,
	siteEventRecurrenceSchema,
	slugifyTitle,
	validateEventTimes,
	type SiteEventSchedule,
} from '@repo/common/site-events'
import { parseLocalizedString, pickLocalized } from '@repo/common/site-locales'
import { addDays, isValidLocalDate } from '@repo/common/zoned-time'
import { and, db, eq, ne, SiteEvent } from '@repo/database'
import { z } from 'zod'
import { isValidRedirectDestination } from '#app/utils/website/redirect-destination.ts'
import { isWebsiteFlagOn } from '#app/utils/website/website-flags.ts'

/** Website, Events and the Upcoming events section (default off). */
export const WEBSITE_EVENTS_FLAG = 'website.events'

export function eventsEnabled(organizationId: string) {
	return isWebsiteFlagOn(organizationId, WEBSITE_EVENTS_FLAG)
}

/** Days of occurrences the public list carries. */
export const PUBLIC_EVENT_DAYS = 90

const localDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/

/** The editor's form, already parsed from JSON fields. */
export const siteEventInputSchema = z.object({
	title: z.record(z.string(), z.string().max(200)),
	description: z.record(z.string(), z.string().max(5000)).default({}),
	slug: z
		.string()
		.max(80)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional(),
	imageUrl: z.string().max(2000).nullish(),
	linkUrl: z.string().max(2000).nullish(),
	linkLabel: z.record(z.string(), z.string().max(80)).nullish(),
	startLocal: z.string().regex(localDateTime),
	endLocal: z.string().regex(localDateTime),
	timezone: z.string().max(64).optional(),
	recurrence: siteEventRecurrenceSchema,
	exceptions: siteEventExceptionsSchema.default({ skipped: [], moved: [] }),
})

export type SiteEventInput = z.infer<typeof siteEventInputSchema>

export type SiteEventError =
	| 'invalid_event'
	| 'invalid_event_time'
	| 'title_required'
	| 'slug_taken'
	| 'invalid_link'

function cleanLocalized(map: Record<string, string>) {
	const out: Record<string, string> = {}
	for (const [key, value] of Object.entries(map)) {
		if (/^[a-z]{2}(-[A-Z]{2})?$/.test(key) && value.trim())
			out[key] = value.trim()
	}
	return out
}

/** A stored localized JSON value as a plain `{ locale: text }` record. */
export function localizedRecord(
	value: string | null | undefined,
	defaultLocale: string,
): Record<string, string> {
	const out: Record<string, string> = {}
	for (const [locale, text] of Object.entries(
		parseLocalizedString(value, defaultLocale),
	)) {
		if (typeof text === 'string') out[locale] = text
	}
	return out
}

/**
 * Validates an event and returns the row to write. The time zone is the one
 * given, else the event's current one (`fallbackTimezone`).
 */
export async function prepareSiteEvent(
	organizationId: string,
	input: SiteEventInput,
	options: { eventId?: string; fallbackTimezone: string },
): Promise<
	| { ok: true; values: Omit<typeof SiteEvent.$inferInsert, 'organizationId'> }
	| { ok: false; error: SiteEventError }
> {
	const title = cleanLocalized(input.title)
	if (!Object.keys(title).length) return { ok: false, error: 'title_required' }
	const timezone = input.timezone || options.fallbackTimezone
	const times = validateEventTimes({
		startLocal: input.startLocal,
		endLocal: input.endLocal,
		timezone,
	})
	if (!times.ok) return { ok: false, error: 'invalid_event_time' }
	// Every date and time the schedule names must be a real one: expansion
	// would drop a 25:00 move or a 31 February date without a word.
	for (const moved of input.exceptions.moved) {
		if (
			moved.end === moved.start ||
			!isValidLocalDate(moved.date) ||
			!isValidWallTime(moved.start) ||
			!isValidWallTime(moved.end)
		)
			return { ok: false, error: 'invalid_event_time' }
		// The instants too, as the public page reads them: an end before the
		// start is on the next day, and a time in a spring-forward gap moves.
		const movedTimes = validateEventTimes({
			startLocal: `${moved.date}T${moved.start}`,
			endLocal: `${moved.end > moved.start ? moved.date : addDays(moved.date, 1)}T${moved.end}`,
			timezone,
		})
		if (!movedTimes.ok) return { ok: false, error: 'invalid_event_time' }
	}
	const recurrence = input.recurrence
	const namedDates = [
		...input.exceptions.skipped,
		...(recurrence.frequency === 'dates' ? recurrence.dates : []),
		...((recurrence.frequency === 'weekly' ||
			recurrence.frequency === 'monthly') &&
		recurrence.until
			? [recurrence.until]
			: []),
	]
	if (namedDates.some((date) => !isValidLocalDate(date))) {
		return { ok: false, error: 'invalid_event_time' }
	}
	const linkUrl = input.linkUrl?.trim() || null
	if (linkUrl && !isValidRedirectDestination(linkUrl)) {
		return { ok: false, error: 'invalid_link' }
	}
	const imageUrl = input.imageUrl?.trim() || null
	if (imageUrl && !isValidImageAddress(imageUrl)) {
		return { ok: false, error: 'invalid_link' }
	}
	const slug =
		input.slug ||
		slugifyTitle(
			Object.values(title)[0] ?? '',
			`event-${Date.now().toString(36)}`,
		)
	const [taken] = await db
		.select({ id: SiteEvent.id })
		.from(SiteEvent)
		.where(
			and(
				eq(SiteEvent.organizationId, organizationId),
				eq(SiteEvent.slug, slug),
				options.eventId ? ne(SiteEvent.id, options.eventId) : undefined,
			),
		)
		.limit(1)
	if (taken) return { ok: false, error: 'slug_taken' }
	const linkLabel = input.linkLabel ? cleanLocalized(input.linkLabel) : {}
	return {
		ok: true,
		values: {
			slug,
			title: JSON.stringify(title),
			description: JSON.stringify(cleanLocalized(input.description)),
			imageUrl,
			linkUrl,
			linkLabel: Object.keys(linkLabel).length
				? JSON.stringify(linkLabel)
				: null,
			startLocal: input.startLocal,
			endLocal: input.endLocal,
			timezone,
			recurrence: JSON.stringify(input.recurrence),
			exceptions: JSON.stringify({
				skipped: [...new Set(input.exceptions.skipped)].sort(),
				moved: input.exceptions.moved,
			}),
		},
	}
}

/** `HH:mm` on a 24-hour clock. */
function isValidWallTime(value: string) {
	return /^([01]\d|2[0-3]):[0-5]\d$/u.test(value)
}

/**
 * True for the unique-index failure on an event's address: two saves raced
 * for the same slug and the database kept the first.
 */
export function isSlugConflict(error: unknown): boolean {
	const text = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`
	return /UNIQUE constraint failed:[^\n]*SiteEvent\.slug/u.test(text)
}

/** A photo is a full https address or a path on the App (`/resources/...`). */
export function isValidImageAddress(value: string) {
	return /^(https:\/\/|\/(?!\/))/u.test(value)
}

export function scheduleOf(row: {
	startLocal: string
	endLocal: string
	timezone: string
	recurrence: string
	exceptions: string
}): SiteEventSchedule {
	return {
		startLocal: row.startLocal,
		endLocal: row.endLocal,
		timezone: row.timezone,
		recurrence: parseRecurrence(row.recurrence),
		exceptions: parseExceptions(row.exceptions),
	}
}

export type PublicSiteEvent = {
	slug: string
	title: string
	description: string
	imageUrl: string | null
	link: { url: string; label: string | null } | null
	timezone: string
	phase: 'upcoming' | 'ended' | 'gone'
	/** When the last occurrence ended, or null for an endless series. */
	lastEndsAt: string | null
	occurrences: Array<{
		date: string
		start: string
		end: string
		startMs: number
		endMs: number
	}>
	updatedAt: string
}

/**
 * Published events with their next occurrences (at most 12 each, within 90
 * days for the list). `eventSlug` picks one event, ended ones included (its
 * page says it ended, then answers 410).
 */
export async function buildPublicEventsPayload(
	organization: { id: string; siteDefaultLocale: string | null },
	options: {
		locale?: string | null
		eventSlug?: string | null
		now?: Date
	} = {},
): Promise<{ events: PublicSiteEvent[] }> {
	const now = (options.now ?? new Date()).getTime()
	const defaultLocale = organization.siteDefaultLocale || 'en'
	const locale = options.locale || defaultLocale
	const rows = await db
		.select({
			slug: SiteEvent.slug,
			title: SiteEvent.title,
			description: SiteEvent.description,
			imageUrl: SiteEvent.imageUrl,
			linkUrl: SiteEvent.linkUrl,
			linkLabel: SiteEvent.linkLabel,
			startLocal: SiteEvent.startLocal,
			endLocal: SiteEvent.endLocal,
			timezone: SiteEvent.timezone,
			recurrence: SiteEvent.recurrence,
			exceptions: SiteEvent.exceptions,
			updatedAt: SiteEvent.updatedAt,
		})
		.from(SiteEvent)
		.where(
			and(
				eq(SiteEvent.organizationId, organization.id),
				eq(SiteEvent.status, 'published'),
				options.eventSlug ? eq(SiteEvent.slug, options.eventSlug) : undefined,
			),
		)
	const events: PublicSiteEvent[] = []
	for (const row of rows) {
		const schedule = scheduleOf(row)
		const phase = eventPhase(schedule, now)
		if (!options.eventSlug && phase !== 'upcoming') continue
		const occurrences = expandOccurrences(schedule, {
			fromMs: now,
			limit: MAX_LISTED_OCCURRENCES,
			untilMs: options.eventSlug
				? undefined
				: now + PUBLIC_EVENT_DAYS * 86_400_000,
		}).map(({ date, start, end, startMs, endMs }) => ({
			date,
			start,
			end,
			startMs,
			endMs,
		}))
		if (!options.eventSlug && !occurrences.length) continue
		const lastEnd = lastOccurrenceEndMs(schedule)
		const linkLabel = row.linkLabel
			? pickLocalized(
					parseLocalizedString(row.linkLabel, defaultLocale),
					locale,
					defaultLocale,
				)
			: ''
		events.push({
			slug: row.slug,
			title: pickLocalized(row.title, locale, defaultLocale),
			description: row.description
				? pickLocalized(row.description, locale, defaultLocale)
				: '',
			imageUrl: row.imageUrl,
			link: row.linkUrl ? { url: row.linkUrl, label: linkLabel || null } : null,
			timezone: row.timezone,
			phase,
			lastEndsAt: lastEnd === null ? null : new Date(lastEnd).toISOString(),
			occurrences,
			updatedAt: row.updatedAt.toISOString(),
		})
	}
	events.sort(
		(a, b) =>
			(a.occurrences[0]?.startMs ?? Infinity) -
			(b.occurrences[0]?.startMs ?? Infinity),
	)
	return { events }
}
