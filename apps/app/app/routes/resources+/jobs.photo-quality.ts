import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'
import {
	processPhotoQualityForOrganization,
	sweepPhotoQuality,
} from '#app/utils/media/photo-quality.server.ts'

/**
 * An empty body (or `{}`) is the sweep; anything else must name one
 * organization with a well-formed id. A wrong type is refused, never read as
 * "no id" (which would run the global sweep instead).
 */
const BodySchema = z.object({
	organizationId: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9_-]{8,64}$/)
		.optional(),
})

/**
 * Scores media library photos in the background (flag `media.photo_quality`).
 * - `{ organizationId }`: the Workflow's job (`PhotoQualityWorkflow`): analyze
 *   one batch of that organization's waiting images and say how many remain
 *   (`remaining`) and whether the daily limit stopped it (`limited`).
 * - An empty body (the hourly `0 * * * *` sweep): wakes the workflow for every
 *   organization with the flag on and images waiting; this is also how a
 *   backfill of old images is paced and resumed the next day.
 * The payload is an id: no photo, no organization data.
 */
export async function action({ request }: ActionFunctionArgs) {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	await requireInternalCommandAuth(request)
	const text = await request.text().catch(() => '')
	let raw: unknown = {}
	if (text.trim()) {
		try {
			raw = JSON.parse(text)
		} catch {
			return Response.json({ success: false }, { status: 400 })
		}
	}
	const body = BodySchema.safeParse(raw)
	if (!body.success) {
		return Response.json({ success: false }, { status: 400 })
	}
	const { organizationId } = body.data
	if (!organizationId) {
		return Response.json({ success: true, ...(await sweepPhotoQuality()) })
	}
	const batch = await processPhotoQualityForOrganization(organizationId)
	return Response.json({ success: true, organizationId, ...batch })
}
