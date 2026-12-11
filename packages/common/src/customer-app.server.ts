import { and, CustomerApp, db, eq, ne, Organization, sql } from '@repo/database'
import {
	type CustomerAppBinding,
	identifiersLocked,
	readCustomerAppBinding,
} from './customer-app.ts'

/**
 * Rules on the organization's app identity (`Organization.customerApp`) that
 * need the database. Both writers of the binding use them: the registry (App,
 * Customer apps command) and Admin's organization Customer app page, so the
 * two screens enforce the same thing.
 */

export type IdentityConflict = 'bundle_id_taken' | 'package_taken'

/**
 * Another organization's binding already uses this iOS bundle id or Android
 * package. The prefilter (`instr`) only narrows the scan; every candidate is
 * parsed and compared exactly.
 */
export async function findIdentityConflict(input: {
	organizationId: string
	iosBundleId: string
	androidPackage: string
}): Promise<IdentityConflict | null> {
	const rows = await db
		.select({ customerApp: Organization.customerApp })
		.from(Organization)
		.where(
			and(
				ne(Organization.id, input.organizationId),
				sql`(instr(${Organization.customerApp}, ${input.iosBundleId}) > 0 OR instr(${Organization.customerApp}, ${input.androidPackage}) > 0)`,
			),
		)
	for (const row of rows) {
		const other = readCustomerAppBinding(row.customerApp)
		if (!other) continue
		if (other.iosBundleId === input.iosBundleId) return 'bundle_id_taken'
		if (other.androidPackage === input.androidPackage) return 'package_taken'
	}
	return null
}

/**
 * Whether the organization's registry app was published, which freezes the
 * bundle id and the package (the stores key the listing on them).
 */
export async function customerAppIdentifiersLocked(
	organizationId: string,
): Promise<boolean> {
	const [app] = await db
		.select({
			status: CustomerApp.status,
			publishedAt: CustomerApp.publishedAt,
		})
		.from(CustomerApp)
		.where(eq(CustomerApp.organizationId, organizationId))
		.limit(1)
	return app ? identifiersLocked(app) : false
}

/** True when `next` changes the bundle id or package of `current`. */
export function changesIdentifiers(
	current: CustomerAppBinding | null,
	next: CustomerAppBinding | null,
): boolean {
	if (!current) return false
	return (
		next === null ||
		next.iosBundleId !== current.iosBundleId ||
		next.androidPackage !== current.androidPackage
	)
}
