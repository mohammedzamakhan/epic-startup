import { TENANT_ORG_ID_PATTERN } from '@repo/tenant-db'
import { type LoaderFunctionArgs } from 'react-router'
import { z } from 'zod'
import { loadCustomerAppSummary } from '#app/utils/customer-apps/summary.server.ts'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'

const QuerySchema = z.object({
	orgId: z.string().min(1).max(64).regex(TENANT_ORG_ID_PATTERN),
})

/**
 * What a regional node may know about an organization's branded app: the
 * flag and readiness booleans (`loadCustomerAppSummary`). Internal token
 * only. Never a credential.
 *
 * `GET /resources/customer-app/summary?orgId=...`
 */
export async function loader({ request }: LoaderFunctionArgs) {
	await requireInternalCommandAuth(request)
	const parsed = QuerySchema.safeParse(
		Object.fromEntries(new URL(request.url).searchParams),
	)
	if (!parsed.success) {
		return Response.json({ error: 'invalid_organization' }, { status: 400 })
	}
	return Response.json(await loadCustomerAppSummary(parsed.data.orgId), {
		headers: { 'Cache-Control': 'private, no-store' },
	})
}
