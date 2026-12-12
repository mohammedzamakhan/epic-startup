import { getUserId, userHasOrganizationPermission } from '@repo/auth'
import { requireUserOrganization } from '#app/utils/organization/loader.server.ts'
import { ORG_PERMISSIONS } from '#app/utils/organization/permissions.server.ts'
import { customerAppEnabled } from './invites.server.ts'

/**
 * Marketing, Customer app: behind `customer_app.enabled` (404 when off).
 * Reading needs `read:settings:any`; changing the invitations needs
 * `update:settings:any`, the same people who get the expiry alerts.
 */

export type CustomerAppAccess = {
	userId: string
	organization: { id: string; slug: string; name: string }
	canWrite: boolean
}

export async function requireCustomerAppAccess(
	request: Request,
	orgSlug: string | undefined,
	options: { write?: boolean } = {},
): Promise<CustomerAppAccess> {
	// A signed-out save answers 401 (a fetcher cannot follow a login
	// redirect); a signed-out visit goes to login like every other page.
	if (options.write && !(await getUserId(request))) {
		throw new Response('Unauthorized', { status: 401 })
	}
	const organization = await requireUserOrganization(request, orgSlug, {
		id: true,
		slug: true,
		name: true,
	})
	const userId = await getUserId(request)
	if (!userId) throw new Response('Unauthorized', { status: 401 })
	if (!(await customerAppEnabled(organization.id))) {
		throw new Response('Not Found', { status: 404 })
	}
	const [canRead, canWrite] = await Promise.all([
		userHasOrganizationPermission(
			userId,
			organization.id,
			ORG_PERMISSIONS.READ_SETTINGS_ANY,
		),
		userHasOrganizationPermission(
			userId,
			organization.id,
			ORG_PERMISSIONS.UPDATE_SETTINGS_ANY,
		),
	])
	if (!canRead && !canWrite) throw new Response('Forbidden', { status: 403 })
	if (options.write && !canWrite) {
		throw new Response('Forbidden', { status: 403 })
	}
	return {
		userId,
		organization: organization as CustomerAppAccess['organization'],
		canWrite,
	}
}

/**
 * Whether Marketing shows Customer app: the flag plus the same permissions
 * the page admits (settings read or update). Hides links only.
 */
export async function getCustomerAppNavVisible(
	userId: string,
	organizationId: string,
): Promise<boolean> {
	if (!(await customerAppEnabled(organizationId))) return false
	const [canRead, canWrite] = await Promise.all([
		userHasOrganizationPermission(
			userId,
			organizationId,
			ORG_PERMISSIONS.READ_SETTINGS_ANY,
		),
		userHasOrganizationPermission(
			userId,
			organizationId,
			ORG_PERMISSIONS.UPDATE_SETTINGS_ANY,
		),
	])
	return canRead || canWrite
}
