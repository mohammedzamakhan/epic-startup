import { tapSchema } from '@repo/common/customer-app'
import { and, db, eq, Organization } from '@repo/database'
import { getClientIp } from '@repo/security'
import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import {
	loadLiveCustomerApp,
	recordTap,
} from '#app/utils/customer-apps/invites.server.ts'
import {
	checkRateLimit,
	createRateLimitResponse,
	PUBLIC_SITE_RATE_LIMIT,
} from '#app/utils/rate-limit.server.ts'
import { siteHostCondition } from '#app/utils/sites/site-host.server.ts'

/**
 * Only these keys are read: anything else (a visitor id, an address, a user
 * agent) is dropped by the parse and never stored.
 */
const TapPayloadSchema = tapSchema.extend({
	slug: z.string().trim().toLowerCase().min(1).max(100).optional(),
	host: z.string().trim().toLowerCase().min(1).max(253).optional(),
})

/**
 * `POST /resources/sites/app-tap`: a tap on a "Get the app" placement, sent
 * by the site's own `/get-app` redirect before it sends the visitor to the
 * store. Counted per app, placement, store and day, with nothing about the
 * visitor. Rate limited like the other public site writes. Only a store that
 * is live and a placement the organization has on is counted.
 */
export async function action({ request }: ActionFunctionArgs) {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	const rate = await checkRateLimit(
		{ type: 'ip', value: getClientIp(request) },
		PUBLIC_SITE_RATE_LIMIT,
	)
	if (!rate.allowed) return createRateLimitResponse(rate.resetAt)

	const parsed = TapPayloadSchema.safeParse(
		await request.json().catch(() => null),
	)
	if (!parsed.success || (!parsed.data.slug && !parsed.data.host)) {
		return Response.json({ error: 'Invalid payload' }, { status: 400 })
	}
	const { slug, host, placement, store } = parsed.data
	const [organization] = await db
		.select({ id: Organization.id })
		.from(Organization)
		.where(
			and(
				slug ? eq(Organization.slug, slug) : siteHostCondition(host!),
				eq(Organization.active, true),
				eq(Organization.sitePublished, true),
			),
		)
		.limit(1)
	if (!organization) {
		return Response.json({ error: 'Not Found' }, { status: 404 })
	}
	const app = await loadLiveCustomerApp(organization.id)
	const switchedOff =
		(placement === 'banner' && !app?.invite.banner) ||
		(placement === 'footer' && !app?.invite.footer)
	if (!app || !app.stores[store] || switchedOff) {
		return Response.json({ ok: true, counted: false })
	}
	await recordTap({ appId: app.appId, placement, store })
	return Response.json({ ok: true, counted: true })
}
