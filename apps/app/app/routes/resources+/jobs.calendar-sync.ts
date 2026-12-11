import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import {
	syncCalendarSource,
	syncDueCalendars,
} from '#app/utils/events/calendar-sync.server.ts'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'

const jobBodySchema = z.object({
	sourceId: z
		.string()
		.regex(/^[a-z0-9]{8,64}$/iu)
		.optional(),
})

/**
 * Reads connected calendars into the website's events.
 * - `{ sourceId }`: the Workflow's wake-up (`CalendarSyncWorkflow`, which
 *   sleeps until the source is due). The source is read now only when it is due;
 *   the next wake-up is scheduled by the sync itself.
 * - An empty body (the hourly `0 * * * *` sweep): every source that is due.
 * Never touches the calendar: read-only.
 */
export async function action({ request }: ActionFunctionArgs) {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	await requireInternalCommandAuth(request)
	const text = await request.text().catch(() => '')
	let json: unknown = {}
	if (text.trim()) {
		try {
			json = JSON.parse(text)
		} catch {
			return Response.json({ success: false }, { status: 400 })
		}
	}
	// `{}` (or no body) is the sweep; a `sourceId` that is there must be a real
	// one, never read as "every due calendar".
	const body = jobBodySchema.safeParse(json)
	if (!body.success) return Response.json({ success: false }, { status: 400 })
	const sourceId = body.data.sourceId
	if (sourceId === undefined) {
		return Response.json({ success: true, ...(await syncDueCalendars()) })
	}
	const outcome = await syncCalendarSource(sourceId, {}, { onlyIfDue: true })
	return Response.json({
		success: outcome.ok,
		sourceId,
		...(outcome.ok ? { report: outcome.report } : { error: outcome.error }),
	})
}
