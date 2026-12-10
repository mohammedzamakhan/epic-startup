import { requireUserId } from '@repo/auth'
import {
	getCatalog,
	getSubject,
	isReportRunError,
	reportDefinitionSchema,
	reportListPageSchema,
	reportTimeZoneForRequest,
	runReport,
} from '@repo/reports'
import { fetchControlPlaneRecords } from '@repo/reports/server'
import { isPermissionGatedReportSubject } from '@repo/reports/token'
import { data } from 'react-router'
import { z } from 'zod'
import { requireUserOrganization } from '#app/utils/organization/loader.server.ts'
import { permissionGatedReportSubjects } from '#app/utils/staffing/report-grants.server.ts'
import { type Route } from './+types/run.ts'

const exportRequestSchema = z.object({
	page: reportListPageSchema.optional(),
	/** Never in the future; a later instant falls back to now. */
	asOf: z.iso.datetime().optional(),
})

export async function action({ request, params }: Route.ActionArgs) {
	const userId = await requireUserId(request)
	const organization = await requireUserOrganization(request, params.orgSlug, {
		id: true,
	})

	const body = await request.json().catch(() => null)
	const parsed = reportDefinitionSchema.safeParse(
		body && typeof body === 'object' && 'definition' in body
			? body.definition
			: body,
	)
	if (!parsed.success) {
		return data(
			{
				error: 'invalid_definition' as const,
				message: parsed.error.issues[0]?.message || 'Invalid report definition',
			},
			{ status: 400 },
		)
	}

	const catalog = getCatalog('organization')
	const subject = getSubject(catalog, parsed.data.subject)
	if (!subject) {
		return data(
			{ error: 'unknown_subject' as const, message: 'Unknown report subject.' },
			{ status: 400 },
		)
	}
	if (subject.source === 'tenant-api') {
		return data(
			{
				error: 'invalid_definition' as const,
				message:
					'Customer analytics must be queried from the regional tenant API in the browser.',
			},
			{ status: 400 },
		)
	}

	// Members and notes need the permission their app page needs.
	if (
		isPermissionGatedReportSubject(subject.id) &&
		!(await permissionGatedReportSubjects(userId, organization.id)).includes(
			subject.id,
		)
	) {
		return data(
			{
				error: 'forbidden' as const,
				message: 'You do not have access to this report subject.',
			},
			{ status: 403 },
		)
	}

	const records = await fetchControlPlaneRecords({
		subject: parsed.data.subject,
		scope: 'organization',
		organizationId: organization.id,
		viewerUserId: userId,
	})
	// A list report's page and the instant the export is cut at, for an export
	// read page by page. Both are refused when malformed, as the region does:
	// a page ignored here would hand back the first rows again.
	const extras = exportRequestSchema.safeParse(
		body && typeof body === 'object' ? body : {},
	)
	if (!extras.success) {
		return data(
			{
				error: 'invalid_definition' as const,
				message: extras.error.issues[0]?.message || 'Invalid export page',
			},
			{ status: 400 },
		)
	}
	const requestedAsOf = extras.data.asOf ? new Date(extras.data.asOf) : null
	const now =
		requestedAsOf && requestedAsOf.getTime() <= Date.now()
			? requestedAsOf
			: new Date()
	const result = runReport(catalog, parsed.data, records, now, {
		timeZone: reportTimeZoneForRequest(parsed.data, body),
		listPage: extras.data.page,
	})
	if (isReportRunError(result)) {
		return data(result, {
			status: result.error === 'missing_group_by' ? 422 : 400,
		})
	}
	return data(result)
}
