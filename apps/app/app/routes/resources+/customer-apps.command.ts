import {
	accountSnapshotSchema,
	CUSTOMER_APP_CREDENTIAL_KINDS,
	CUSTOMER_APP_CREDENTIAL_UPLOAD_MAX_BYTES,
	CUSTOMER_APP_PLATFORMS,
	CUSTOMER_APP_PUBLISHERS,
	releaseSchema,
} from '@repo/common/customer-app'
import { type ActionFunctionArgs } from 'react-router'
import { z } from 'zod'
import {
	checkStoredCredential,
	CredentialKeyUnavailableError,
	removeCredential,
	storeCredential,
} from '#app/utils/customer-apps/credentials.server.ts'
import {
	archiveCustomerApp,
	cancelBuild,
	createCustomerApp,
	deleteCustomerApp,
	markCustomerAppPublished,
	retryFailedBuilds,
	saveAccountSnapshot,
	startAppBuild,
	startRelease,
	updateCustomerApp,
} from '#app/utils/customer-apps/service.server.ts'
import { refreshStoreHealth } from '#app/utils/customer-apps/store-health.server.ts'
import { requireInternalCommandAuth } from '#app/utils/internal-command-auth.server.ts'

const id = z.string().min(1).max(64)
const listing = z
	.object({
		subtitle: z.string().max(80).optional(),
		description: z.string().max(4000).optional(),
	})
	.optional()

const CommandSchema = z.discriminatedUnion('intent', [
	z.object({
		intent: z.literal('create'),
		actorId: id.nullable(),
		organizationId: id,
		displayName: z.string().max(100).optional(),
		iosBundleId: z.string().max(155).optional(),
		androidPackage: z.string().max(155).optional(),
		slug: z.string().max(63).optional(),
		iconBackground: z.string().max(7).optional(),
		publisher: z.enum(CUSTOMER_APP_PUBLISHERS).optional(),
		listingText: listing,
	}),
	z.object({
		intent: z.literal('update'),
		appId: id,
		displayName: z.string().max(100).optional(),
		iosBundleId: z.string().max(155).optional(),
		androidPackage: z.string().max(155).optional(),
		marketingVersion: z.string().max(20).optional(),
		iconBackground: z.string().max(7).optional(),
		publisher: z.enum(CUSTOMER_APP_PUBLISHERS).optional(),
		appleTeamId: z.string().max(10).nullable().optional(),
		androidSha256: z.array(z.string().max(100)).max(5).optional(),
		listingText: listing,
		storeUrls: z
			.object({
				app_store: z.string().max(500).nullable().optional(),
				play_store: z.string().max(500).nullable().optional(),
			})
			.optional(),
	}),
	z.object({ intent: z.literal('publish'), appId: id }),
	z.object({ intent: z.literal('delete'), appId: id }),
	z.object({ intent: z.literal('archive'), appId: id, archived: z.boolean() }),
	z.object({
		intent: z.literal('credential'),
		appId: id,
		kind: z.enum(CUSTOMER_APP_CREDENTIAL_KINDS),
		actorId: id.nullable(),
		payload: z.unknown().optional(),
	}),
	z.object({
		intent: z.literal('credential-remove'),
		appId: id,
		kind: z.enum(CUSTOMER_APP_CREDENTIAL_KINDS),
	}),
	z.object({
		intent: z.literal('credential-check'),
		appId: id,
		kind: z.enum(CUSTOMER_APP_CREDENTIAL_KINDS),
	}),
	z.object({
		intent: z.literal('cancel'),
		appId: id,
		buildId: id,
	}),
	z.object({
		intent: z.literal('build'),
		appId: id,
		release: releaseSchema,
		platforms: z.array(z.enum(CUSTOMER_APP_PLATFORMS)).max(2).optional(),
		actorId: id.nullable(),
	}),
	z.object({
		intent: z.literal('release'),
		appIds: z.array(id).min(1).max(200),
		release: releaseSchema,
		actorId: id.nullable(),
	}),
	z.object({
		intent: z.literal('retry'),
		release: releaseSchema,
		appIds: z.array(id).max(200).optional(),
		actorId: id.nullable(),
	}),
	z.object({
		intent: z.literal('account'),
		appId: id,
		snapshot: accountSnapshotSchema,
	}),
	z.object({ intent: z.literal('store-health'), appId: id }),
])

/**
 * Admin's commands on the customer app registry. Admin owns the screens and
 * the permission check (`update:customer_app:any`); the App owns the
 * credential encryption key and the build adapter, so Admin reaches it here
 * with the internal command token, like the print shop. `actorId` is the
 * control-plane user id from Admin's session; only a holder of
 * INTERNAL_COMMAND_TOKEN may set it. Answers never carry a credential value:
 * only whether one is set.
 */
export async function action({ request }: ActionFunctionArgs) {
	await requireInternalCommandAuth(request)
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 })
	}
	const answer = (result: object, status = 200) =>
		Response.json(result, { status, headers: { 'Cache-Control': 'no-store' } })
	const respond = (result: { ok: boolean; code?: string }) =>
		answer(result, result.ok ? 200 : result.code === 'not_found' ? 404 : 422)

	const parsed = CommandSchema.safeParse(await request.json().catch(() => null))
	if (!parsed.success) {
		return answer(
			{ ok: false, code: 'invalid', message: 'Invalid command.' },
			400,
		)
	}
	const command = parsed.data
	try {
		return await run(command, answer, respond)
	} catch (error) {
		if (error instanceof CredentialKeyUnavailableError) {
			return answer(
				{
					ok: false,
					code: 'encryption_unavailable',
					message: 'INTEGRATION_ENCRYPTION_KEY is missing or not valid.',
				},
				503,
			)
		}
		throw error
	}
}

async function run(
	command: z.infer<typeof CommandSchema>,
	answer: (result: object, status?: number) => Response,
	respond: (result: { ok: boolean; code?: string }) => Response,
): Promise<Response> {
	switch (command.intent) {
		case 'create': {
			const { intent: _intent, ...input } = command
			return respond(await createCustomerApp(input))
		}
		case 'update': {
			const { intent: _intent, ...input } = command
			return respond(await updateCustomerApp(input))
		}
		case 'publish':
			return respond(await markCustomerAppPublished(command.appId))
		case 'delete':
			return respond(await deleteCustomerApp(command.appId))
		case 'archive':
			return respond(await archiveCustomerApp(command.appId, command.archived))
		case 'credential': {
			// UTF-8 bytes of what was sent, before anything is parsed or dropped.
			const size = new TextEncoder().encode(
				typeof command.payload === 'string'
					? command.payload
					: (JSON.stringify(command.payload ?? null) ?? ''),
			).byteLength
			if (size > CUSTOMER_APP_CREDENTIAL_UPLOAD_MAX_BYTES) {
				return answer(
					{ ok: false, code: 'too_large', message: 'The upload is too large.' },
					422,
				)
			}
			return respond(
				await storeCredential({
					appId: command.appId,
					kind: command.kind,
					payload: command.payload,
					uploadedById: command.actorId,
				}),
			)
		}
		case 'credential-remove':
			await removeCredential(command.appId, command.kind)
			return answer({ ok: true })
		case 'credential-check':
			return answer({
				ok: true,
				valid: await checkStoredCredential(command.appId, command.kind),
			})
		case 'cancel':
			return respond(
				await cancelBuild({ appId: command.appId, buildId: command.buildId }),
			)
		case 'build':
			return respond(
				await startAppBuild({
					appId: command.appId,
					release: command.release,
					platforms: command.platforms,
					actorId: command.actorId,
				}),
			)
		case 'release':
			return answer({
				ok: true,
				...(await startRelease({
					appIds: command.appIds,
					release: command.release,
					actorId: command.actorId,
				})),
			})
		case 'retry':
			return answer({
				ok: true,
				...(await retryFailedBuilds({
					release: command.release,
					appIds: command.appIds,
					actorId: command.actorId,
				})),
			})
		case 'account':
			return respond(await saveAccountSnapshot(command.appId, command.snapshot))
		case 'store-health': {
			// Admin's "Check the stores now": reads the stores even when the
			// daily job already did today.
			const result = await refreshStoreHealth(command.appId, { force: true })
			return result.ok
				? answer({
						ok: true,
						checked: result.checked,
						unreachable: result.unreachable,
						skipped: result.skipped,
						published: result.published,
					})
				: respond(result)
		}
	}
}
