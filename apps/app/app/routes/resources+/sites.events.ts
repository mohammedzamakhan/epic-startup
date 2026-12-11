import { isSiteContentLocale } from '@repo/common/site-locales'
import { type LoaderFunctionArgs } from 'react-router'
import {
	buildPublicEventsPayload,
	eventsEnabled,
} from '#app/utils/events/site-events.server.ts'
import { requirePublishedSiteOrganization } from '#app/utils/sites/published-org.server.ts'

/**
 * Website events: `GET /resources/sites/events?slug=acme&lng=ar` lists
 * published events that have an occurrence in the next 90 days, each with its
 * next occurrences (DST-safe, at most 12). `&event=<slug>` returns one event,
 * ended ones included, so its page can say it ended and answer 410 after 30
 * days. 404 unless the site is published and `website.events` is on. Short
 * cache: occurrences move with the clock. Public marketing text only.
 */
export async function loader({ request }: LoaderFunctionArgs) {
	// The per-IP public site limit is checked (once) by the shared helper.
	const { organization, url } = await requirePublishedSiteOrganization(request)
	if (!(await eventsEnabled(organization.id))) {
		throw new Response('Not Found', { status: 404 })
	}
	const eventSlug = url.searchParams.get('event')?.trim().toLowerCase() || null
	if (eventSlug && !/^[a-z0-9-]{1,80}$/.test(eventSlug)) {
		throw new Response('Not Found', { status: 404 })
	}
	const payload = await buildPublicEventsPayload(organization, {
		// Only a known site language; anything else reads as the default, so
		// a made-up value cannot reach the payload builder.
		locale: isSiteContentLocale(url.searchParams.get('lng') ?? '')
			? url.searchParams.get('lng')
			: null,
		eventSlug,
	})
	if (eventSlug && !payload.events.length) {
		throw new Response('Not Found', { status: 404 })
	}
	return Response.json(payload, {
		headers: { 'Cache-Control': 'public, max-age=60' },
	})
}
