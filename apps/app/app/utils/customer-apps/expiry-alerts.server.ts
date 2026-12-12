import {
	dueExpiryAlert,
	expiryAlertKey,
	readAccountSnapshot,
	showsAccountChecks,
} from '@repo/common/customer-app'
import {
	CustomerApp,
	db,
	eq,
	inArray,
	Notification,
	Organization,
} from '@repo/database'
import { sendEmail, StaffingAlertEmail } from '@repo/email'
import { createElement } from 'react'
import { resolveDomainAlertRecipients } from '#app/utils/domains/notify.server.ts'
import { readLiveEnv } from '#app/utils/env.server.ts'
import {
	CUSTOMER_APP_ALERT_KIND_FOR_THRESHOLD,
	CUSTOMER_APP_ALERT_TYPES,
	customerAppAlertEmail,
	customerAppAlertPath,
} from './alerts.ts'
import { customerAppEnabled } from './invites.server.ts'

/**
 * Developer account expiry alerts: 30 days before, 7 days before and on
 * expiry, to the members who can change settings (`update:settings:any`), as
 * an App bell notification and an email. Each is sent once per expiry date:
 * the notification row is the claim (unique per member, type and
 * `entityId`), so a retried job never tells anyone twice and a renewal (a new
 * date) re-arms the alerts. When the email fails the claim is released, so
 * the next run sends both again rather than losing the email.
 *
 * Only apps the organization publishes under its own developer account
 * (`publisher = 'organization'`) and only while `customer_app.enabled` is on:
 * the platform's own account is the platform's to watch (Admin, Customer
 * apps shows it). One app's failure never stops the others.
 */
export async function notifyDueExpiryAlerts(now = Date.now()) {
	const apps = await db
		.select({
			id: CustomerApp.id,
			organizationId: CustomerApp.organizationId,
			publisher: CustomerApp.publisher,
			accountSnapshot: CustomerApp.accountSnapshot,
		})
		.from(CustomerApp)
		.where(inArray(CustomerApp.status, ['draft', 'published']))
	let told = 0
	let failed = 0
	for (const app of apps) {
		try {
			if (!showsAccountChecks(app.publisher)) continue
			const expiresAt = readAccountSnapshot(
				app.accountSnapshot,
			)?.developerAccountExpiresAt
			if (typeof expiresAt !== 'number') continue
			const threshold = dueExpiryAlert(expiresAt, now)
			if (threshold === null) continue
			if (!(await customerAppEnabled(app.organizationId))) continue
			told += await notify({
				organizationId: app.organizationId,
				entityId: `${app.id}:${expiryAlertKey(threshold, expiresAt)}`,
				kind: CUSTOMER_APP_ALERT_KIND_FOR_THRESHOLD[threshold],
			})
		} catch {
			failed += 1
			console.error('customer-app: expiry alert failed', { appId: app.id })
		}
	}
	return { apps: apps.length, told, failed }
}

async function notify(input: {
	organizationId: string
	entityId: string
	kind: keyof typeof CUSTOMER_APP_ALERT_TYPES
}): Promise<number> {
	const [organization] = await db
		.select({ slug: Organization.slug })
		.from(Organization)
		.where(eq(Organization.id, input.organizationId))
		.limit(1)
	if (!organization) return 0
	const email = customerAppAlertEmail(input.kind)
	const url = `${readLiveEnv('BASE_URL').replace(/\/$/u, '')}/${organization.slug}${customerAppAlertPath()}`
	let told = 0
	for (const recipient of await resolveDomainAlertRecipients(
		input.organizationId,
	)) {
		const inserted = await db
			.insert(Notification)
			.values({
				userId: recipient.userId,
				organizationId: input.organizationId,
				type: CUSTOMER_APP_ALERT_TYPES[input.kind],
				entityId: input.entityId,
				payload: JSON.stringify({
					orgSlug: organization.slug,
					kind: input.kind,
				}),
			})
			.onConflictDoNothing()
			.returning({ id: Notification.id })
		// Already told about this date: no second email either.
		const claim = inserted[0]
		if (!claim) continue
		let sent = false
		try {
			const result = await sendEmail({
				to: recipient.email,
				subject: email.subject,
				react: createElement(StaffingAlertEmail, {
					eyebrow: 'Customer app',
					headline: email.headline,
					detail: email.detail,
					actionLabel: 'Open the Customer app page',
					actionUrl: url,
				}),
			})
			sent = result.status === 'success'
		} catch {
			sent = false
		}
		if (!sent) {
			// Release the claim: the next run tells this member again.
			await db.delete(Notification).where(eq(Notification.id, claim.id))
			console.error('customer-app: expiry email failed, will retry', {
				entityId: input.entityId,
				userId: recipient.userId,
			})
			continue
		}
		told += 1
	}
	return told
}
