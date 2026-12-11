import {
	CUSTOMER_APP_FLAGS,
	pushCredentialsReady,
	readCustomerAppBinding,
} from '@repo/common/customer-app'
import { getFeatureFlag } from '@repo/common/feature-flags'
import { and, CustomerApp, db, eq, Organization } from '@repo/database'
import { listCredentialStatuses } from './credentials.server.ts'

export type CustomerAppSummary = {
	/** `customer_app.enabled` is on for this organization. */
	enabled: boolean
	app: null | {
		displayName: string
		status: 'draft' | 'published'
		/** The organization has an app identity (bundle id and package). */
		identity: boolean
		/** The push credential each platform needs is set (never the value). */
		push: { ios: boolean; android: boolean }
	}
}

const EMPTY: CustomerAppSummary = { enabled: false, app: null }

/**
 * What a regional node may learn about an organization's branded app: the
 * flag and readiness booleans. No credential, no build detail, nothing about
 * the store account. An archived app reads as no app.
 */
export async function loadCustomerAppSummary(
	organizationId: string,
): Promise<CustomerAppSummary> {
	const [organization] = await db
		.select({ id: Organization.id, customerApp: Organization.customerApp })
		.from(Organization)
		.where(
			and(eq(Organization.id, organizationId), eq(Organization.active, true)),
		)
		.limit(1)
	if (!organization) return EMPTY
	const [flag, app] = await Promise.all([
		getFeatureFlag(CUSTOMER_APP_FLAGS.enabled, { organizationId }),
		db
			.select({
				id: CustomerApp.id,
				displayName: CustomerApp.displayName,
				status: CustomerApp.status,
			})
			.from(CustomerApp)
			.where(eq(CustomerApp.organizationId, organizationId))
			.limit(1)
			.then((rows) => rows[0] ?? null),
	])
	const enabled = flag === true
	if (!app || app.status === 'archived') return { enabled, app: null }
	return {
		enabled,
		app: {
			displayName: app.displayName,
			status: app.status,
			identity: readCustomerAppBinding(organization.customerApp) !== null,
			push: pushCredentialsReady(await listCredentialStatuses(app.id)),
		},
	}
}
