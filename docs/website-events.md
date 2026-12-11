# Website events

Operators announce dated events (workshops, meetups, an open day) on their
website. Each published event gets its own page, an Add to calendar file and
Event structured data. Events can be written by hand or read from a calendar
feed.

Everything is behind the organization feature flag `website.events` (seeded off
in migration `0049_site_events`). While it is off the editor routes answer 404,
the Website **Events** tab and the **Upcoming events** block are hidden, the
public feed answers 404 and calendars are not synced.

## Data

Control plane only. Events are public website content, so they live next to the
other website tables and never in the regional tenant database.

| Table                     | Holds                                                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SiteEvent`               | Slug, status (`draft` / `published`), localized title and description, photo, link, local start and end, IANA time zone, recurrence and exceptions |
| `SiteEventCalendarSource` | A connected calendar: label, encrypted feed address, host hint, time zone, sync status and the next sync time                                      |

Times are stored as wall-clock local times plus a time zone. Recurrence (weekly
on chosen days, monthly, with an `until` or `count`) is expanded by
`@repo/common/site-events` on that wall clock, so a weekly 20:00 event stays at
20:00 across a daylight-saving change. `@repo/common/zoned-time` holds the time
zone arithmetic.

## Operator editor

App, Website, Events (`website+/events._index.tsx`, `events.$eventId.tsx`):

- `read:website:any` to view, `update:website:any` to create, edit, publish,
  unpublish, delete and connect calendars (`requireEventsAccess`).
- A new event takes the website's time zone (`getSiteTimeZone`).
- The page editor offers the **Upcoming events** block (next 3 or 6 upcoming
  events) only while the flag is on; adding it with the flag off answers 403.

## Public site (`apps/sites`)

- `GET /resources/sites/events` (App, public, rate limited) returns published
  events with their next occurrences in a 90-day window. `?event=<slug>` asks
  for one, finished ones included. 404 unless the site is published and the flag
  is on. Not cached by Sites: occurrences move with the clock.
- `/events` lists upcoming events. A page the operator built at `/events` wins.
- `/events/<slug>` shows the dates in the event's time zone, a share button and
  an `.ics` download. A finished event says so and is `noindex`. Thirty days
  after its last date the page answers **410 Gone**.
- `/events/<slug>.ics` has one `VEVENT` per upcoming occurrence, in UTC, at most
  12 (the same dates the page lists). It is a snapshot: it carries no repeat
  rule and is not refreshed, so a visitor who wants later dates of a long series
  downloads it again.
- Published pages are cached like every other site page (`max-age=60` with
  `stale-while-revalidate=300`): a cache may keep showing an unpublished or
  changed event for up to a minute, and up to five minutes more while it
  revalidates, so about six minutes at most after the App saves it.
- `sitemap.xml` and `llms.txt` list upcoming events only.

## Calendar sync

An operator pastes a calendar's iCalendar address (for Google Calendar, the
public or secret address). Up to five calendars per organization.

- The address is stored encrypted with `INTEGRATION_ENCRYPTION_KEY`; the editor
  only ever shows its host.
- Fetching is SSRF-safe (`calendar-fetch.server.ts`): HTTPS only, no credentials
  in the URL, every host (and every redirect hop, at most 3) resolved and
  refused when it points at a private, loopback or link-local address, a 15
  second deadline, a 2 MB cap on the body, and a calendar content type.
- Residual risk (DNS rebinding): the address check resolves the host, and the
  `fetch` resolves it again, so a host that answers differently between the two
  is not caught by the check itself. The App runs on Cloudflare Workers, whose
  `fetch` cannot be pinned to the checked address (no custom `lookup` or
  dispatcher). What limits the damage is the platform's outbound proxy, which
  sends a Worker's subrequests to public services only (see Cloudflare's
  [Workers security model](https://developers.cloudflare.com/workers/reference/security-model/)),
  and Cloudflare does not document how that holds against rebinding at connect
  time. On top of that, a response must be a calendar within 2 MB and 15
  seconds, and only its parsed title, description and times are stored. Moving
  calendar fetches behind an egress proxy that refuses private ranges would
  close this; it is accepted for now.
- Parsing (`ical.ts`) treats every field as untrusted plain text, cut to a
  length. Only the title, description and times are kept; attendees, organizers
  and the calendar's location text are never stored. The title and description
  are published as they are, so whatever the calendar's owner typed there (a
  name, an email address, a phone number) becomes public on the website: connect
  a calendar whose event text is meant for the public, or hide the events that
  are not.
- Imported events are published as they arrive. The calendar owns the title,
  description and time; the operator can hide an event and add a photo and a
  link, which survive later syncs. An event removed or cancelled in the calendar
  disappears at the next sync, with two exceptions: when the calendar becomes
  empty, the first empty read keeps every event and tries again in an hour (a
  calendar made private or emptied by mistake must not wipe the site), so the
  last event goes one read later; and a read that a limit cut short removes
  nothing. To take an event down at once, hide it.
- An event that moves more than 90 days ahead leaves the window and is removed
  like a deleted one; when it comes back it is a new event (published, without
  the photo or link added before).
- Each calendar is synced every 6 hours (1 hour after a failure). A
  compare-and-set lease on `nextSyncAt` (with `status` `syncing` while it is
  held) keeps two runs from syncing the same calendar: a wake-up or the sweep
  skips a source that is not due, and **Update now** skips the schedule but not
  a read in progress. A new calendar is held this way until its first import
  ends; a first import that fails removes the connection again.
- One hourly sweep stops after about 400 written rows (D1 caps the queries of
  one invocation); the calendars it did not reach stay due.

Scheduling: connecting a calendar starts a `CalendarSyncWorkflow` on
`apps/jobs-cron` (`POST /workflows/calendar-sync/start`), which sleeps until the
calendar is due and calls `POST /resources/jobs/calendar-sync` on the App. The
hourly cron also sweeps due calendars, so a lost workflow only delays a sync.
See [Scheduled jobs](./scheduled-jobs.md#website-calendar-sync).

## Not included

Events are organization-wide: no per-place pages, bookings or ticket sales. A
vertical that needs them adds its own fields and links an event to them.
