import { CUSTOMER_APP_BUILD_STATUSES } from '@repo/common/customer-app'
import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import {
	readCustomerAppBuildIdHeader,
	requireCustomerAppBuildCallbackAuth,
} from '#app/utils/customer-apps/pipeline-auth.server.ts'
import { applyBuildCallback } from '#app/utils/customer-apps/service.server.ts'

const BodySchema = z.object({
	buildId: z.string().min(1).max(64),
	status: z.enum(CUSTOMER_APP_BUILD_STATUSES),
	externalBuildId: z.string().max(200).nullish(),
	logUrl: z.string().max(500).nullish(),
	error: z.string().max(60).nullish(),
})

/**
 * Build status callbacks from the pipeline. The bearer is an HMAC of the build
 * id with CUSTOMER_APP_PIPELINE_TOKEN (not INTERNAL_COMMAND_TOKEN), so it is
 * good for that one build. A finished build never moves back; the log link
 * must be https on an allowed host.
 */
export async function action({ request }: ActionFunctionArgs) {
	await requireCustomerAppBuildCallbackAuth(request)
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	const parsed = BodySchema.safeParse(await request.json().catch(() => null))
	if (
		!parsed.success ||
		parsed.data.buildId !== readCustomerAppBuildIdHeader(request)
	) {
		return Response.json({ error: 'invalid' }, { status: 400 })
	}
	const result = await applyBuildCallback(parsed.data)
	if (!result.ok) {
		return Response.json(
			{ error: result.code },
			{ status: result.code === 'not_found' ? 404 : 422 },
		)
	}
	return Response.json(
		{ ok: true, status: result.status },
		{ headers: { 'Cache-Control': 'no-store' } },
	)
}
