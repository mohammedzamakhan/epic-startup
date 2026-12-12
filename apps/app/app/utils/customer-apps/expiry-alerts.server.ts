import {
	dueExpiryAlert,
	expiryAlertKey,
	readAccountSnapshot,
	showsAccountChecks,
} from '@repo/common/customer-app'
import {
	and,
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
 * apps shows it). One app's failure never stops the others. At most
 * `MAX_ALERT_CLAIMS_PER_RUN` new claims are made per run (alerts not yet
 * started first; members already told are skipped and do not count); the
 * rest wait for the next daily run (`deferred`). Failed
 * sends are counted (`sendFailed`) and retried on the next run.
 */
export async function notifyDueExpiryAlerts(
	now = Date.now(),
	options: { maxClaims?: number } = {},
) {
	const apps = await db
		.select({
			id: CustomerApp.id,
			organizationId: CustomerApp.organizationId,
			publisher: CustomerApp.publisher,
			accountSnapshot: CustomerApp.accountSnapshot,
		})
		.from(CustomerApp)
		.where(inArray(CustomerApp.status, ['draft', 'published']))
	// What is due, worked out without the database.
	const due: Array<{
		appId: string
		organizationId: string
		entityId: string
		kind: keyof typeof CUSTOMER_APP_ALERT_TYPES
	}> = []
	for (const app of apps) {
		if (!showsAccountChecks(app.publisher)) continue
		const expiresAt = readAccountSnapshot(
			app.accountSnapshot,
		)?.developerAccountExpiresAt
		if (typeof expiresAt !== 'number') continue
		const threshold = dueExpiryAlert(expiresAt, now)
		if (threshold === null) continue
		due.push({
			appId: app.id,
			organizationId: app.organizationId,
			entityId: `${app.id}:${expiryAlertKey(threshold, expiresAt)}`,
			kind: CUSTOMER_APP_ALERT_KIND_FOR_THRESHOLD[threshold],
		})
	}
	// Alerts nobody was told about yet go first: an expired account stays
	// due every day, and its repeat checks must not starve new alerts.
	const started = new Set<string>()
	for (let i = 0; i < due.length; i += CLAIM_LOOKUP_CHUNK) {
		const rows = await db
			.selectDistinct({ entityId: Notification.entityId })
			.from(Notification)
			.where(
				inArray(
					Notification.entityId,
					due.slice(i, i + CLAIM_LOOKUP_CHUNK).map((alert) => alert.entityId),
				),
			)
		for (const row of rows) if (row.entityId) started.add(row.entityId)
	}
	due.sort(
		(a, b) => Number(started.has(a.entityId)) - Number(started.has(b.entityId)),
	)

	// The sends of one run are bounded: each new claim is a write and an
	// email (members already told are skipped and cost none). What is left
	// waits for the next daily run.
	let budget = options.maxClaims ?? MAX_ALERT_CLAIMS_PER_RUN
	let told = 0
	let failed = 0
	let sendFailed = 0
	let deferred = false
	for (const alert of due) {
		if (budget <= 0) {
			deferred = true
			break
		}
		try {
			if (!(await customerAppEnabled(alert.organizationId))) continue
			const outcome = await notify({ ...alert, budget })
			budget -= outcome.claims
			told += outcome.told
			sendFailed += outcome.sendFailed
			if (outcome.cut) deferred = true
		} catch {
			failed += 1
			console.error('customer-app: expiry alert failed', {
				appId: alert.appId,
			})
		}
	}
	return { apps: apps.length, told, failed, sendFailed, deferred }
}

/** Claim attempts (one per recipient) per daily run. */
export const MAX_ALERT_CLAIMS_PER_RUN = 100
/** Entity ids per lookup, under D1's 100 bound parameters. */
const CLAIM_LOOKUP_CHUNK = 90

async function notify(input: {
	organizationId: string
	entityId: string
	kind: keyof typeof CUSTOMER_APP_ALERT_TYPES
	budget: number
}): Promise<{
	told: number
	sendFailed: number
	claims: number
	/** The budget ran out before every recipient was claimed. */
	cut: boolean
}> {
	const [organization] = await db
		.select({ slug: Organization.slug })
		.from(Organization)
		.where(eq(Organization.id, input.organizationId))
		.limit(1)
	if (!organization) return { told: 0, sendFailed: 0, claims: 0, cut: false }
	const email = customerAppAlertEmail(input.kind)
	const url = `${readLiveEnv('BASE_URL').replace(/\/$/u, '')}/${organization.slug}${customerAppAlertPath()}`
	let told = 0
	let sendFailed = 0
	let claims = 0
	const type = CUSTOMER_APP_ALERT_TYPES[input.kind]
	// Members already told about this alert are skipped in one read, so an
	// alert that stays due every day costs no claim per member it reached.
	const already = new Set(
		(
			await db
				.select({ userId: Notification.userId })
				.from(Notification)
				.where(
					and(
						eq(Notification.type, type),
						eq(Notification.entityId, input.entityId),
					),
				)
		).map((row) => row.userId),
	)
	const recipients = (
		await resolveDomainAlertRecipients(input.organizationId)
	).filter((recipient) => !already.has(recipient.userId))
	for (const recipient of recipients) {
		if (claims >= input.budget) {
			return { told, sendFailed, claims, cut: true }
		}
		const inserted = await db
			.insert(Notification)
			.values({
				userId: recipient.userId,
				organizationId: input.organizationId,
				type,
				entityId: input.entityId,
				payload: JSON.stringify({
					orgSlug: organization.slug,
					kind: input.kind,
				}),
			})
			.onConflictDoNothing()
			.returning({ id: Notification.id })
		// Already told about this date (a race with another run): no second
		// email either, and no claim spent.
		const claim = inserted[0]
		if (!claim) continue
		claims += 1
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
			sendFailed += 1
			continue
		}
		told += 1
	}
	return { told, sendFailed, claims, cut: false }
}
