import { db, eq, Organization } from '@repo/database'
import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'
import { purgeOrganizationSiteCache } from '#app/utils/sites/kv-cache.server.ts'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

const purgeSchema = z
	.object({ organizationId: z.string().min(1).max(64) })
	.strict()

/**
 * `POST /resources/sites/cache-purge`: Admin changed something the public site
 * reads from App's cached payload (a font licence, the customer app binding)
 * and asks App to drop that organization's cached site data
 * (`requestSiteCachePurge` in Admin). Authenticated with
 * `INTERNAL_COMMAND_TOKEN` only. An unknown organization is a no-op.
 */
export async function action({ request }: ActionFunctionArgs) {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	try {
		await requireInternalCommandAuth(request)
	} catch (error) {
		if (error instanceof Response && error.status === 401) return error
		throw error
	}
	const parsed = purgeSchema.safeParse(await request.json().catch(() => null))
	if (!parsed.success) {
		return Response.json(
			{ error: 'invalid_request' },
			{ status: 400, headers: NO_STORE },
		)
	}
	const organization = await db.query.Organization.findFirst({
		where: eq(Organization.id, parsed.data.organizationId),
		columns: { id: true, slug: true },
	})
	if (!organization) {
		return Response.json({ purged: false }, { headers: NO_STORE })
	}
	const purged = await purgeOrganizationSiteCache(
		organization.id,
		organization.slug,
	)
	return Response.json(
		{ purged },
		{ status: purged ? 200 : 503, headers: NO_STORE },
	)
}
