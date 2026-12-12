import { tapSchema } from '@repo/common/customer-app'
import { and, db, eq, Organization } from '@repo/database'
import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import {
	loadLiveCustomerApp,
	recordTap,
} from '#app/utils/customer-apps/invites.server.ts'
import {
	checkRateLimit,
	createRateLimitResponse,
	SITES_APP_TAP_RATE_LIMIT,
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

/** A tap is a few short fields; anything bigger is not one. */
const MAX_BODY_BYTES = 2048

/**
 * The body as text, or null once it passes `maxBytes`: the stream is counted
 * in bytes as it arrives and cancelled there, so a body without (or with a
 * false) Content-Length is never buffered past the cap.
 */
async function readTextWithin(
	request: Request,
	maxBytes: number,
): Promise<string | null> {
	if (!request.body) return ''
	const reader = request.body.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			total += value.byteLength
			if (total > maxBytes) {
				await reader.cancel().catch(() => {})
				return null
			}
			chunks.push(value)
		}
	} catch {
		return ''
	}
	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder().decode(bytes)
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

/**
 * `POST /resources/sites/app-tap`: a tap on a "Get the app" placement, sent
 * by the site's own `/get-app` redirect before it sends the visitor to the
 * store. Counted per app, placement, store and day, with nothing about the
 * visitor. Only a store that is live and a placement the organization has
 * on is counted.
 *
 * The caller is the Sites server, so the client address is the same for every
 * visitor of every site: the limit is keyed by the resolved organization, not
 * by address (`SITES_APP_TAP_RATE_LIMIT`). Abuse can only inflate that
 * organization's own aggregate counts. Before that, the body is size-capped
 * and parsed without touching the database.
 */
export async function action({ request }: ActionFunctionArgs) {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	const declared = Number(request.headers.get('content-length') ?? 0)
	if (declared > MAX_BODY_BYTES) {
		return Response.json({ error: 'Payload too large' }, { status: 413 })
	}
	const text = await readTextWithin(request, MAX_BODY_BYTES)
	if (text === null) {
		return Response.json({ error: 'Payload too large' }, { status: 413 })
	}
	const parsed = TapPayloadSchema.safeParse(parseJson(text))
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
	const rate = await checkRateLimit(
		{ type: 'org', value: organization.id },
		SITES_APP_TAP_RATE_LIMIT,
	)
	if (!rate.allowed) return createRateLimitResponse(rate.resetAt)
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
