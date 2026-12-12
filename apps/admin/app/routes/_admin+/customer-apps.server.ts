import { AuditAction, auditService } from '@repo/audit'
import { requireUserWithPermission } from '@repo/auth'
import {
	type AccountCheckResult,
	type BuildOutcome,
	CUSTOMER_APP_CREDENTIAL_KINDS,
	CUSTOMER_APP_PERMISSION,
	CUSTOMER_APP_PLATFORMS,
	CUSTOMER_APP_PUBLISHERS,
	CUSTOMER_APP_STORES,
	credentialStatuses,
	evaluateAccountChecks,
	identifiersLocked,
	readAccountSnapshot,
	readCustomerAppBinding,
	readStoreUrls,
	rebuildRequiredForBuilds,
	showsAccountChecks,
	summarizeRelease,
} from '@repo/common/customer-app'
import { healthInCurrentCountry } from '@repo/common/customer-app-server'
import {
	and,
	asc,
	CustomerApp,
	CustomerAppBuild,
	CustomerAppCredential,
	CustomerAppStoreHealth,
	CustomerAppStoreReview,
	db,
	desc,
	eq,
	inArray,
	Organization,
	sql,
} from '@repo/database'
import {
	redirect,
	type ActionFunctionArgs,
	type LoaderFunctionArgs,
} from 'react-router'
import { z } from 'zod'
import { postToApp } from '#app/utils/app-service.server.ts'

/**
 * Admin, Customer apps. Admin reads the registry straight from the control
 * plane and never selects a credential's ciphertext (every query names its
 * columns). Every change goes through the App, which owns the credential
 * encryption key and the build adapter. Permission: `update:customer_app:any`.
 *
 * The app's identity (bundle id, package, team id, fingerprints) is the
 * organization's binding (`Organization.customerApp`), the same value the
 * organization's Customer app page edits.
 */

export type CustomerAppAdminResult =
	| {
			ok: true
			/** Per-app outcomes of a release or retry. */
			outcomes?: BuildOutcome[]
			summary?: ReturnType<typeof summarizeRelease>
			valid?: boolean
			created?: string
			/** The release a release or retry ran for. */
			release?: string
			/** A single-app build where some platforms did not start. */
			failedPlatforms?: string[]
			/** "Check the stores now": stores read, and stores that did not answer. */
			storesChecked?: number
			storesUnreachable?: number
	  }
	| {
			ok: false
			code: string
			message: string
			/** A batched release or retry that stopped: what the batches before it started. */
			outcomes?: BuildOutcome[]
			summary?: ReturnType<typeof summarizeRelease>
			release?: string
	  }

const BUILD_RANK: Record<string, number> = {
	failed: 0,
	running: 1,
	queued: 2,
	cancelled: 3,
	succeeded: 4,
}

/** Organizations offered in the Create picker, A to Z. */
export const CANDIDATE_LIMIT = 500

/** The App's command accepts at most this many apps per release or retry. */
export const RELEASE_BATCH = 200

/** D1 binds at most 100 values per statement: ask in chunks. */
const CHUNK = 90

export async function listLoader({ request }: LoaderFunctionArgs) {
	await requireUserWithPermission(request, CUSTOMER_APP_PERMISSION)
	const apps = await db
		.select({
			id: CustomerApp.id,
			organizationId: CustomerApp.organizationId,
			organization: Organization.name,
			organizationRegion: Organization.dataRegion,
			binding: Organization.customerApp,
			displayName: CustomerApp.displayName,
			slug: CustomerApp.slug,
			marketingVersion: CustomerApp.marketingVersion,
			status: CustomerApp.status,
			publisher: CustomerApp.publisher,
			accountSnapshot: CustomerApp.accountSnapshot,
		})
		.from(CustomerApp)
		.innerJoin(Organization, eq(Organization.id, CustomerApp.organizationId))
		.orderBy(asc(Organization.name))
	const ids = apps.map((app) => app.id)
	const builds: Array<{
		appId: string
		release: string
		platform: string
		status: string
		dataRegion: string
		createdAt: Date
	}> = []
	for (let start = 0; start < ids.length; start += CHUNK) {
		builds.push(
			...(await db
				.select({
					appId: CustomerAppBuild.appId,
					release: CustomerAppBuild.release,
					platform: CustomerAppBuild.platform,
					status: CustomerAppBuild.status,
					dataRegion: CustomerAppBuild.dataRegion,
					createdAt: CustomerAppBuild.createdAt,
				})
				.from(CustomerAppBuild)
				.where(inArray(CustomerAppBuild.appId, ids.slice(start, start + CHUNK)))
				.orderBy(desc(CustomerAppBuild.createdAt))),
		)
	}
	const health: Array<typeof CustomerAppStoreHealth.$inferSelect> = []
	for (let start = 0; start < ids.length; start += CHUNK) {
		health.push(
			...(await db
				.select()
				.from(CustomerAppStoreHealth)
				.where(
					and(
						inArray(
							CustomerAppStoreHealth.appId,
							ids.slice(start, start + CHUNK),
						),
						// A row from the old store country is not this app now.
						healthInCurrentCountry,
					),
				)),
		)
	}
	// Organizations that could get an app: site published, active, none yet.
	// The exclusion is in SQL, before the limit, so organizations that already
	// have an app never crowd the eligible ones out of the list.
	const candidates = await db
		.select({
			id: Organization.id,
			name: Organization.name,
			slug: Organization.slug,
		})
		.from(Organization)
		.where(
			and(
				eq(Organization.sitePublished, true),
				eq(Organization.active, true),
				sql`NOT EXISTS (SELECT 1 FROM "CustomerApp" WHERE "CustomerApp"."organizationId" = ${Organization.id})`,
			),
		)
		.orderBy(asc(Organization.name))
		.limit(CANDIDATE_LIMIT)
	const now = Date.now()
	return {
		candidates,
		apps: apps.map((app) => {
			const own = builds.filter((build) => build.appId === app.id)
			const latestRelease = own[0]?.release ?? null
			const binding = readCustomerAppBinding(app.binding)
			const snapshot = readAccountSnapshot(app.accountSnapshot)
			return {
				id: app.id,
				organization: app.organization,
				displayName: app.displayName,
				slug: app.slug,
				iosBundleId: binding?.iosBundleId ?? null,
				androidPackage: binding?.androidPackage ?? null,
				marketingVersion: app.marketingVersion,
				status: app.status,
				publisher: app.publisher,
				latestRelease,
				latestBuilds: own
					.filter((build) => build.release === latestRelease)
					.map((build) => ({ platform: build.platform, status: build.status }))
					.sort(
						(a, b) => (BUILD_RANK[a.status] ?? 9) - (BUILD_RANK[b.status] ?? 9),
					),
				rebuildRequired: rebuildRequiredForBuilds(app.organizationRegion, own),
				accountProblems: snapshot
					? evaluateAccountChecks(snapshot, now).filter(
							(check) => check.status !== 'pass',
						).length
					: 0,
				stores: storeHealthView(health.filter((row) => row.appId === app.id)),
			}
		}),
	}
}

/** Per store: last known status, version and rating, and whether the last read failed. */
function storeHealthView(
	rows: Array<typeof CustomerAppStoreHealth.$inferSelect>,
) {
	return CUSTOMER_APP_STORES.map((store) => {
		const row = rows.find((entry) => entry.store === store)
		return {
			store,
			status: row?.status ?? 'unknown',
			version: row?.version ?? null,
			ratingX100: row?.ratingX100 ?? null,
			ratingCount: row?.ratingCount ?? 0,
			lastCheckedAt: row?.lastCheckedAt?.toISOString() ?? null,
			lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
			lastError: row?.lastError ?? null,
		}
	})
}

/** Reviews shown on an app's page, newest first. */
export const REVIEWS_SHOWN = 20

export async function detailLoader({ request, params }: LoaderFunctionArgs) {
	await requireUserWithPermission(request, CUSTOMER_APP_PERMISSION)
	const [app] = await db
		.select({
			id: CustomerApp.id,
			organizationId: CustomerApp.organizationId,
			slug: CustomerApp.slug,
			displayName: CustomerApp.displayName,
			marketingVersion: CustomerApp.marketingVersion,
			iconBackground: CustomerApp.iconBackground,
			status: CustomerApp.status,
			publisher: CustomerApp.publisher,
			listingText: CustomerApp.listingText,
			storeUrls: CustomerApp.storeUrls,
			accountSnapshot: CustomerApp.accountSnapshot,
			publishedAt: CustomerApp.publishedAt,
		})
		.from(CustomerApp)
		.where(eq(CustomerApp.id, params.appId ?? ''))
		.limit(1)
	if (!app) throw new Response('Not Found', { status: 404 })
	const [organization] = await db
		.select({
			id: Organization.id,
			name: Organization.name,
			slug: Organization.slug,
			dataRegion: Organization.dataRegion,
			binding: Organization.customerApp,
		})
		.from(Organization)
		.where(eq(Organization.id, app.organizationId))
		.limit(1)
	const [credentialRows, builds, healthRows, reviews] = await Promise.all([
		// Names its columns: the ciphertext is never selected.
		db
			.select({
				kind: CustomerAppCredential.kind,
				uploadedAt: CustomerAppCredential.uploadedAt,
			})
			.from(CustomerAppCredential)
			.where(eq(CustomerAppCredential.appId, app.id)),
		db
			.select({
				id: CustomerAppBuild.id,
				release: CustomerAppBuild.release,
				platform: CustomerAppBuild.platform,
				status: CustomerAppBuild.status,
				attempts: CustomerAppBuild.attempts,
				logUrl: CustomerAppBuild.logUrl,
				error: CustomerAppBuild.error,
				dataRegion: CustomerAppBuild.dataRegion,
				createdAt: CustomerAppBuild.createdAt,
				finishedAt: CustomerAppBuild.finishedAt,
			})
			.from(CustomerAppBuild)
			.where(eq(CustomerAppBuild.appId, app.id))
			.orderBy(desc(CustomerAppBuild.createdAt))
			.limit(60),
		db
			.select()
			.from(CustomerAppStoreHealth)
			.where(
				and(eq(CustomerAppStoreHealth.appId, app.id), healthInCurrentCountry),
			),
		db
			.select({
				id: CustomerAppStoreReview.id,
				store: CustomerAppStoreReview.store,
				rating: CustomerAppStoreReview.rating,
				title: CustomerAppStoreReview.title,
				body: CustomerAppStoreReview.body,
				appVersion: CustomerAppStoreReview.appVersion,
				reviewedAt: CustomerAppStoreReview.reviewedAt,
			})
			.from(CustomerAppStoreReview)
			.where(eq(CustomerAppStoreReview.appId, app.id))
			.orderBy(desc(CustomerAppStoreReview.reviewedAt))
			.limit(REVIEWS_SHOWN),
	])
	// The rebuild warning needs each platform's latest successful build,
	// however old: the history above is only the most recent 60.
	const lastGoodPerPlatform = (
		await Promise.all(
			CUSTOMER_APP_PLATFORMS.map((platform) =>
				db
					.select({
						platform: CustomerAppBuild.platform,
						status: CustomerAppBuild.status,
						dataRegion: CustomerAppBuild.dataRegion,
						createdAt: CustomerAppBuild.createdAt,
					})
					.from(CustomerAppBuild)
					.where(
						and(
							eq(CustomerAppBuild.appId, app.id),
							eq(CustomerAppBuild.platform, platform),
							eq(CustomerAppBuild.status, 'succeeded'),
						),
					)
					.orderBy(desc(CustomerAppBuild.createdAt))
					.limit(1),
			),
		)
	).flat()
	const binding = readCustomerAppBinding(organization?.binding)
	const snapshot = readAccountSnapshot(app.accountSnapshot)
	const checks: AccountCheckResult[] = snapshot
		? evaluateAccountChecks(snapshot, Date.now())
		: []
	const listing = (() => {
		try {
			const parsed = JSON.parse(app.listingText ?? '{}') as {
				subtitle?: unknown
				description?: unknown
			}
			return {
				subtitle: typeof parsed.subtitle === 'string' ? parsed.subtitle : '',
				description:
					typeof parsed.description === 'string' ? parsed.description : '',
			}
		} catch {
			return { subtitle: '', description: '' }
		}
	})()
	return {
		organization: organization
			? {
					id: organization.id,
					name: organization.name,
					slug: organization.slug,
				}
			: null,
		app: {
			id: app.id,
			slug: app.slug,
			displayName: app.displayName,
			iosBundleId: binding?.iosBundleId ?? '',
			androidPackage: binding?.androidPackage ?? '',
			appleTeamId: binding?.appleTeamId ?? '',
			androidSha256: binding?.androidSha256 ?? [],
			hasIdentity: binding !== null,
			marketingVersion: app.marketingVersion,
			iconBackground: app.iconBackground,
			status: app.status,
			publisher: app.publisher,
			storeUrls: readStoreUrls(app.storeUrls),
			listing,
			locked: identifiersLocked(app),
			// Frozen only once there are ids to freeze: a published app without a
			// readable identity can still be given one.
			idsFrozen: identifiersLocked(app) && binding !== null,
			publishedAt: app.publishedAt?.toISOString() ?? null,
		},
		credentials: credentialStatuses(credentialRows),
		builds: builds.map((build) => ({
			...build,
			createdAt: build.createdAt.toISOString(),
			finishedAt: build.finishedAt?.toISOString() ?? null,
		})),
		rebuildRequired: rebuildRequiredForBuilds(
			organization?.dataRegion ?? 'us',
			lastGoodPerPlatform,
		),
		snapshot,
		checks,
		accountChecksVisibleToOrganization: showsAccountChecks(app.publisher),
		stores: storeHealthView(healthRows),
		reviews: reviews.map((review) => ({
			...review,
			reviewedAt: review.reviewedAt.toISOString(),
		})),
	}
}

const appId = z.string().min(1).max(64)
const optionalText = z
	.string()
	.trim()
	.transform((value) => (value === '' ? undefined : value))
	.optional()
const triState = z
	.enum(['yes', 'no', 'unknown'])
	.transform((value) => (value === 'unknown' ? null : value === 'yes'))

const ActionSchema = z.discriminatedUnion('_action', [
	z.object({
		_action: z.literal('create'),
		organizationId: z.string().min(1).max(64),
	}),
	z.object({
		_action: z.literal('update'),
		appId,
		displayName: optionalText,
		iosBundleId: optionalText,
		androidPackage: optionalText,
		marketingVersion: optionalText,
		iconBackground: optionalText,
		publisher: z.enum(CUSTOMER_APP_PUBLISHERS),
		appleTeamId: z.string().trim().max(10).optional(),
		androidSha256: z.string().max(1000).optional(),
		subtitle: z.string().max(80).optional(),
		description: z.string().max(4000).optional(),
		appStoreUrl: z.string().trim().max(500).optional(),
		playStoreUrl: z.string().trim().max(500).optional(),
	}),
	z.object({ _action: z.literal('publish'), appId }),
	z.object({ _action: z.literal('store-health'), appId }),
	z.object({ _action: z.literal('delete'), appId }),
	z.object({
		_action: z.literal('archive'),
		appId,
		archived: z.enum(['true', 'false']),
	}),
	z.object({
		_action: z.literal('credential-apns'),
		appId,
		key: z.string().max(4000),
		keyId: z.string().trim().max(20),
		teamId: z.string().trim().max(20),
	}),
	z.object({
		_action: z.literal('credential-fcm'),
		appId,
		serviceAccount: z.string().max(8000),
	}),
	z.object({
		_action: z.literal('credential-remove'),
		appId,
		kind: z.enum(CUSTOMER_APP_CREDENTIAL_KINDS),
	}),
	z.object({
		_action: z.literal('credential-check'),
		appId,
		kind: z.enum(CUSTOMER_APP_CREDENTIAL_KINDS),
	}),
	z.object({
		_action: z.literal('cancel'),
		appId,
		buildId: appId,
	}),
	z.object({
		_action: z.literal('build'),
		appId,
		release: z.string().trim().max(40),
		platform: z.enum([...CUSTOMER_APP_PLATFORMS, 'both']).default('both'),
	}),
	z.object({
		_action: z.literal('release'),
		release: z.string().trim().max(40),
	}),
	z.object({
		_action: z.literal('retry'),
		release: z.string().trim().max(40),
		appId: appId.optional(),
		/**
		 * Comma-separated: the apps a release reported as failed. Room for
		 * every app of a large release (about 25 characters per id).
		 */
		appIds: z
			.string()
			.max(500_000)
			.optional()
			.transform((value) =>
				value
					? [...new Set(value.split(',').map((id) => id.trim()))].filter(
							(id) => appId.safeParse(id).success,
						)
					: undefined,
			),
	}),
	z.object({
		_action: z.literal('account'),
		appId,
		expiresOn: z
			.string()
			.trim()
			.regex(/^(\d{4}-\d{2}-\d{2})?$/)
			.optional(),
		termsAccepted: triState,
		paymentTermsAccepted: triState,
		accessOk: triState,
	}),
])

type AppAnswer =
	| { ok: true; body: Record<string, unknown> }
	| { ok: false; code: string; message: string }

async function command(body: Record<string, unknown>): Promise<AppAnswer> {
	const result = await postToApp('/resources/customer-apps/command', body, {
		timeoutMs: 60_000,
	})
	if (result.status === 'not_configured') {
		return {
			ok: false,
			code: 'app_not_configured',
			message: 'APP_URL or INTERNAL_COMMAND_TOKEN is not set.',
		}
	}
	if (result.status === 'unreachable') {
		return {
			ok: false,
			code: 'app_unreachable',
			message: 'The App did not answer.',
		}
	}
	const json = (await result.response.json().catch(() => null)) as Record<
		string,
		unknown
	> | null
	if (result.response.ok && json) return { ok: true, body: json }
	return {
		ok: false,
		code: typeof json?.code === 'string' ? json.code : 'app_error',
		message:
			typeof json?.message === 'string'
				? json.message
				: `The App answered ${result.response.status}.`,
	}
}

async function organizationOf(id: string): Promise<string | undefined> {
	const [row] = await db
		.select({ organizationId: CustomerApp.organizationId })
		.from(CustomerApp)
		.where(eq(CustomerApp.id, id))
		.limit(1)
	return row?.organizationId
}

export async function action({
	request,
}: ActionFunctionArgs): Promise<CustomerAppAdminResult> {
	const adminId = await requireUserWithPermission(
		request,
		CUSTOMER_APP_PERMISSION,
	)
	const parsed = ActionSchema.safeParse(
		Object.fromEntries(await request.formData()),
	)
	if (!parsed.success) {
		return {
			ok: false,
			code: 'invalid_form',
			message: 'Check the form values.',
		}
	}
	const input = parsed.data

	/** Audits a change that succeeded. The details never hold a credential. */
	async function audit(
		details: string,
		options: { appId?: string; organizationId?: string },
	) {
		const organizationId =
			options.organizationId ??
			(options.appId ? await organizationOf(options.appId) : undefined)
		await auditService.log({
			action: AuditAction.ADMIN_CONFIG_CHANGED,
			userId: adminId,
			organizationId,
			resourceType: 'customer_app',
			resourceId: options.appId ?? options.organizationId,
			details,
			request,
		})
	}

	async function run(
		body: Record<string, unknown>,
		details: string,
		target: { appId?: string; organizationId?: string },
	): Promise<CustomerAppAdminResult> {
		// Look the organization up first: after a delete the row is gone.
		const organizationId =
			target.organizationId ??
			(target.appId ? await organizationOf(target.appId) : undefined)
		const result = await command(body)
		if (!result.ok) return result
		await audit(details, { ...target, organizationId })
		return { ok: true }
	}

	switch (input._action) {
		case 'create': {
			const result = await command({
				intent: 'create',
				actorId: adminId,
				organizationId: input.organizationId,
			})
			if (!result.ok) return result
			const created = String(result.body.appId ?? '')
			await audit('Customer app created by a platform admin.', {
				appId: created,
				organizationId: input.organizationId,
			})
			return { ok: true, created }
		}
		case 'update': {
			const sha = (input.androidSha256 ?? '')
				.split(/[\s,]+/)
				.map((value) => value.trim())
				.filter(Boolean)
			return run(
				{
					intent: 'update',
					appId: input.appId,
					displayName: input.displayName,
					iosBundleId: input.iosBundleId,
					androidPackage: input.androidPackage,
					marketingVersion: input.marketingVersion,
					iconBackground: input.iconBackground,
					publisher: input.publisher,
					appleTeamId: input.appleTeamId ? input.appleTeamId : null,
					androidSha256: sha,
					listingText: {
						subtitle: input.subtitle ?? '',
						description: input.description ?? '',
					},
					storeUrls: {
						app_store: input.appStoreUrl ? input.appStoreUrl : null,
						play_store: input.playStoreUrl ? input.playStoreUrl : null,
					},
				},
				'Customer app details updated by a platform admin.',
				{ appId: input.appId },
			)
		}
		case 'publish':
			return run(
				{ intent: 'publish', appId: input.appId },
				'Customer app marked as published by a platform admin.',
				{ appId: input.appId },
			)
		case 'store-health': {
			// A read of public store pages: nothing changes but the health
			// rows (and the app may be published), so it is audited too.
			const result = await command({
				intent: 'store-health',
				appId: input.appId,
			})
			if (!result.ok) return result
			await audit('Customer app stores checked by a platform admin.', {
				appId: input.appId,
			})
			return {
				ok: true,
				storesChecked: Number(result.body.checked ?? 0),
				storesUnreachable: Number(result.body.unreachable ?? 0),
			}
		}
		case 'delete': {
			const result = await run(
				{ intent: 'delete', appId: input.appId },
				'Customer app deleted by a platform admin.',
				{ appId: input.appId },
			)
			// The detail page no longer exists: back to the list.
			if (result.ok) throw redirect('/customer-apps')
			return result
		}
		case 'archive':
			return run(
				{
					intent: 'archive',
					appId: input.appId,
					archived: input.archived === 'true',
				},
				input.archived === 'true'
					? 'Customer app archived by a platform admin.'
					: 'Customer app restored by a platform admin.',
				{ appId: input.appId },
			)
		case 'credential-apns':
			return run(
				{
					intent: 'credential',
					appId: input.appId,
					kind: 'apns',
					actorId: adminId,
					payload: { key: input.key, keyId: input.keyId, teamId: input.teamId },
				},
				'Customer app APNs key uploaded by a platform admin.',
				{ appId: input.appId },
			)
		case 'credential-fcm':
			return run(
				{
					intent: 'credential',
					appId: input.appId,
					kind: 'fcm',
					actorId: adminId,
					payload: input.serviceAccount,
				},
				'Customer app Firebase service account uploaded by a platform admin.',
				{ appId: input.appId },
			)
		case 'credential-remove':
			return run(
				{ intent: 'credential-remove', appId: input.appId, kind: input.kind },
				`Customer app ${input.kind} credential removed by a platform admin.`,
				{ appId: input.appId },
			)
		case 'credential-check': {
			const result = await command({
				intent: 'credential-check',
				appId: input.appId,
				kind: input.kind,
			})
			if (!result.ok) return result
			return { ok: true, valid: result.body.valid === true }
		}
		case 'cancel':
			return run(
				{ intent: 'cancel', appId: input.appId, buildId: input.buildId },
				`Customer app build ${input.buildId} cancelled by a platform admin.`,
				{ appId: input.appId },
			)
		case 'build': {
			const organizationId = await organizationOf(input.appId)
			const result = await command({
				intent: 'build',
				appId: input.appId,
				release: input.release,
				platforms: input.platform === 'both' ? undefined : [input.platform],
				actorId: adminId,
			})
			if (!result.ok) return result
			await audit(
				`Customer app build ${input.release} started by a platform admin.`,
				{ appId: input.appId, organizationId },
			)
			const failedPlatforms = Array.isArray(result.body.failedPlatforms)
				? result.body.failedPlatforms.map(String)
				: []
			return failedPlatforms.length > 0
				? { ok: true, failedPlatforms }
				: { ok: true }
		}
		case 'release':
		case 'retry': {
			let appIds: string[] | undefined
			if (input._action === 'release') {
				const apps = await db
					.select({ id: CustomerApp.id })
					.from(CustomerApp)
					.where(inArray(CustomerApp.status, ['draft', 'published']))
				if (apps.length === 0) {
					return {
						ok: false,
						code: 'no_apps',
						message: 'There are no apps to build.',
					}
				}
				appIds = apps.map((row) => row.id)
			} else if (input.appId) {
				appIds = [input.appId]
			} else if (input.appIds?.length) {
				appIds = input.appIds
			}
			// The App takes at most RELEASE_BATCH apps per command: send them in
			// batches and report every app. A command-level failure (the App is
			// unreachable, the release name is refused, ...) stops the remaining
			// batches and is the action's answer; the audit records only the
			// batches that the App accepted.
			const batches: Array<string[] | undefined> = appIds
				? Array.from(
						{ length: Math.ceil(appIds.length / RELEASE_BATCH) },
						(_, index) =>
							appIds.slice(index * RELEASE_BATCH, (index + 1) * RELEASE_BATCH),
					)
				: [undefined]
			const outcomes: BuildOutcome[] = []
			let failure: Extract<CustomerAppAdminResult, { ok: false }> | null = null
			let unsent: string[] = []
			for (const [index, batch] of batches.entries()) {
				const result = await command({
					intent: input._action,
					release: input.release,
					...(batch ? { appIds: batch } : {}),
					actorId: adminId,
				})
				if (!result.ok) {
					failure = result
					// This batch and the ones after it never reached the App.
					unsent = batches.slice(index).flatMap((ids) => ids ?? [])
					break
				}
				outcomes.push(...((result.body.outcomes as BuildOutcome[]) ?? []))
			}
			if (outcomes.length > 0 || !failure) {
				const what =
					input._action === 'release'
						? `Customer app release ${input.release} started by a platform admin`
						: `Failed customer app builds of ${input.release} retried by a platform admin`
				await audit(
					failure
						? `${what} for ${outcomes.length} of ${outcomes.length + unsent.length} apps; the App refused the rest (${failure.code}).`
						: `${what}.`,
					{ appId: input._action === 'retry' ? input.appId : undefined },
				)
			}
			if (failure) {
				// Keep what the batches before the failure started, and count the
				// apps never sent as not started, so the report does not claim
				// every app started and Retry includes them.
				if (outcomes.length === 0) return failure
				const reported: BuildOutcome[] = [
					...outcomes,
					...unsent.map((appId) => ({
						appId,
						ok: false as const,
						code: 'not_sent',
						message: `Not sent: the App refused the batch (${failure.code}).`,
					})),
				]
				return {
					...failure,
					release: input.release,
					outcomes: reported,
					summary: summarizeRelease(reported),
				}
			}
			return {
				ok: true,
				// The retry button retries this release, not whatever the release
				// field says by then.
				release: input.release,
				outcomes,
				summary: summarizeRelease(outcomes),
			}
		}
		case 'account': {
			const expiresAt = input.expiresOn
				? Date.parse(`${input.expiresOn}T00:00:00Z`)
				: Number.NaN
			return run(
				{
					intent: 'account',
					appId: input.appId,
					snapshot: {
						developerAccountExpiresAt: Number.isFinite(expiresAt)
							? expiresAt
							: null,
						termsAccepted: input.termsAccepted,
						paymentTermsAccepted: input.paymentTermsAccepted,
						accessOk: input.accessOk,
					},
				},
				'Customer app store account facts recorded by a platform admin.',
				{ appId: input.appId },
			)
		}
	}
}
