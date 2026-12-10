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
- `/events/<slug>.ics` has one `VEVENT` per upcoming occurrence, in UTC.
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
- Parsing (`ical.ts`) treats every field as untrusted plain text, cut to a
  length. Only the title, description and times are kept. Attendees, organizers
  and the calendar's location text are never stored, so no personal data is
  copied.
- Imported events are published as they arrive. The calendar owns the title,
  description and time; the operator can hide an event and add a photo and a
  link, which survive later syncs. An event removed or cancelled in the calendar
  disappears at the next sync.
- Each calendar is synced every 6 hours (1 hour after a failure). A
  compare-and-set lease on `nextSyncAt` keeps two runs from syncing the same
  calendar.

Scheduling: connecting a calendar starts a `CalendarSyncWorkflow` on
`apps/jobs-cron` (`POST /workflows/calendar-sync/start`), which sleeps until the
calendar is due and calls `POST /resources/jobs/calendar-sync` on the App. The
hourly cron also sweeps due calendars, so a lost workflow only delays a sync.
See [Scheduled jobs](./scheduled-jobs.md#website-calendar-sync).

## Not included

Events are organization-wide: no per-place pages, bookings or ticket sales. A
vertical that needs them adds its own fields and links an event to them.
