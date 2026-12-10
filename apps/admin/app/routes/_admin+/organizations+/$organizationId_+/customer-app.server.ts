import { msg } from '@lingui/macro'
import { AuditAction, auditService } from '@repo/audit'
import { requireUserWithRole } from '@repo/auth'
import {
	customerAppBindingSchema,
	readCustomerAppBinding,
	type CustomerAppBinding,
} from '@repo/common/customer-app'
import { redirectWithToast } from '@repo/common/toast'
import { db, eq, Organization } from '@repo/database'
import {
	data,
	type ActionFunctionArgs,
	type LoaderFunctionArgs,
} from 'react-router'
import { getRequestI18n } from '#app/modules/lingui/lingui.server.ts'
import { requestSiteCachePurge } from '#app/utils/sites-cache-purge.server.ts'

export type CustomerAppField =
	'appleTeamId' | 'iosBundleId' | 'androidPackage' | 'androidSha256'

function text(formData: FormData, key: string) {
	const value = formData.get(key)
	return typeof value === 'string' ? value.trim() : ''
}

/**
 * Reads the form. Every field empty clears the binding (the site then serves
 * no association file); otherwise the bundle id and package are required and
 * each part is checked by `customerAppBindingSchema`.
 */
export function readCustomerAppForm(
	formData: FormData,
):
	| { ok: true; binding: CustomerAppBinding | null }
	| { ok: false; field: CustomerAppField } {
	const appleTeamId = text(formData, 'appleTeamId')
	const iosBundleId = text(formData, 'iosBundleId')
	const androidPackage = text(formData, 'androidPackage') || iosBundleId
	const androidSha256 = text(formData, 'androidSha256')
		.split(/[\s,]+/)
		.filter(Boolean)
	if (!appleTeamId && !iosBundleId && !text(formData, 'androidPackage')) {
		if (androidSha256.length === 0) return { ok: true, binding: null }
	}
	const parsed = customerAppBindingSchema.safeParse({
		appleTeamId: appleTeamId || null,
		iosBundleId,
		androidPackage,
		androidSha256,
	})
	if (parsed.success) return { ok: true, binding: parsed.data }
	const field = parsed.error.issues[0]?.path[0]
	return {
		ok: false,
		field:
			field === 'appleTeamId' ||
			field === 'androidPackage' ||
			field === 'androidSha256'
				? field
				: 'iosBundleId',
	}
}

export async function loader({ request, params }: LoaderFunctionArgs) {
	await requireUserWithRole(request, 'admin')
	const organization = params.organizationId
		? await db.query.Organization.findFirst({
				columns: { id: true, name: true, customerApp: true },
				where: eq(Organization.id, params.organizationId),
			})
		: undefined
	if (!organization) {
		throw new Response('Organization not found', { status: 404 })
	}
	return data(
		{
			organization: { id: organization.id, name: organization.name },
			binding: readCustomerAppBinding(organization.customerApp),
			// Something is stored that cannot be read: the site serves no file.
			unreadable:
				Boolean(organization.customerApp) &&
				readCustomerAppBinding(organization.customerApp) === null,
		},
		{ headers: { 'Cache-Control': 'private, no-store' } },
	)
}

export async function action({ request, params }: ActionFunctionArgs) {
	const userId = await requireUserWithRole(request, 'admin')
	if (!params.organizationId) {
		throw new Response('Organization not found', { status: 404 })
	}
	const result = readCustomerAppForm(await request.formData())
	if (!result.ok) {
		return data({ field: result.field }, { status: 400 })
	}
	const [updated] = await db
		.update(Organization)
		.set({
			customerApp: result.binding ? JSON.stringify(result.binding) : null,
			updatedAt: new Date(),
		})
		.where(eq(Organization.id, params.organizationId))
		.returning({ id: Organization.id })
	if (!updated) {
		throw new Response('Organization not found', { status: 404 })
	}
	// The site reads the binding from App's cached public payload: drop it so
	// the next association request is built from the new values.
	await requestSiteCachePurge({ organizationId: updated.id })

	await auditService.log({
		action: AuditAction.ADMIN_CONFIG_CHANGED,
		userId,
		organizationId: updated.id,
		resourceType: 'organization',
		resourceId: updated.id,
		details: result.binding
			? 'Customer app identity for universal links updated by a platform admin.'
			: 'Customer app identity for universal links removed by a platform admin.',
		request,
	})

	const i18n = await getRequestI18n(request)
	return redirectWithToast(`/organizations/${updated.id}/customer-app`, {
		title: i18n._(msg`Customer app saved`),
		description: i18n._(
			msg`The site serves the new app link files within an hour.`,
		),
		type: 'success',
	})
}
