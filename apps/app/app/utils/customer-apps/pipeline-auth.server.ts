import crypto from 'node:crypto'
import { CUSTOMER_APP_PIPELINE_TOKEN_MIN_LENGTH } from '@repo/common/customer-app'
import { getInstanceInfo } from '@repo/common/litefs'
import { isInsecureSecret, isProductionLike } from '@repo/security'
import { readLiveEnv } from '#app/utils/env.server.ts'

/**
 * Authentication of the customer-app build pipeline. It has its own secret,
 * `CUSTOMER_APP_PIPELINE_TOKEN`, so a leaked CI credential cannot reach cron,
 * provisioning or Admin commands (`INTERNAL_COMMAND_TOKEN`).
 *
 * - Config reads: `Authorization: Bearer <pipeline token>`.
 * - Status callbacks: `Authorization: Bearer <HMAC of the build id>` plus the
 *   same id in `X-Customer-App-Build-Id`, so a callback token is good for one
 *   build only.
 */

let warnedInsecureToken = false

function safeCompare(presented: string, expected: string) {
	const left = crypto.createHash('sha256').update(presented).digest()
	const right = crypto.createHash('sha256').update(expected).digest()
	return crypto.timingSafeEqual(left, right)
}

function unauthorized(): never {
	throw Response.json(
		{ error: 'Unauthorized' },
		{
			status: 401,
			headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' },
		},
	)
}

async function assertPrimary() {
	const { currentIsPrimary } = await getInstanceInfo()
	if (!currentIsPrimary) {
		throw Response.json(
			{ error: 'not_primary' },
			{
				status: 503,
				headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' },
			},
		)
	}
}

/** Bearer value for one build's status callback. */
export function customerAppBuildCallbackToken(
	buildId: string,
	pipelineSecret: string,
): string {
	return crypto
		.createHmac('sha256', pipelineSecret)
		.update(`customer-app-build:v1:${buildId}`)
		.digest('hex')
}

/**
 * The configured pipeline token, or null when it must not be accepted: too
 * short, equal to INTERNAL_COMMAND_TOKEN or the GitHub dispatch token, or a
 * documented placeholder on a real production deploy.
 */
export function getUsableCustomerAppPipelineToken(): string | null {
	const token = readLiveEnv('CUSTOMER_APP_PIPELINE_TOKEN')
	if (token.length < CUSTOMER_APP_PIPELINE_TOKEN_MIN_LENGTH) return null
	for (const other of [
		readLiveEnv('INTERNAL_COMMAND_TOKEN'),
		readLiveEnv('CUSTOMER_APP_BUILD_TOKEN'),
	]) {
		if (other && safeCompare(token, other)) return null
	}
	if (isProductionLike() && isInsecureSecret(token)) {
		if (!warnedInsecureToken) {
			warnedInsecureToken = true
			console.error(
				'CUSTOMER_APP_PIPELINE_TOKEN is a placeholder; refusing pipeline requests until a real secret is set.',
			)
		}
		return null
	}
	return token
}

export function readCustomerAppBuildIdHeader(request: Request): string {
	return request.headers.get('X-Customer-App-Build-Id')?.trim() ?? ''
}

function bearer(request: Request): string {
	const header = request.headers.get('Authorization') ?? ''
	return header.startsWith('Bearer ') ? header.slice(7) : ''
}

/** Build config reads: the pipeline token itself. */
export async function requireCustomerAppPipelineAuth(request: Request) {
	await assertPrimary()
	const expected = getUsableCustomerAppPipelineToken()
	const presented = bearer(request)
	if (!expected || !presented || !safeCompare(presented, expected)) {
		unauthorized()
	}
}

/** Status callback for one build: an HMAC of the id in `X-Customer-App-Build-Id`. */
export async function requireCustomerAppBuildCallbackAuth(request: Request) {
	await assertPrimary()
	const buildId = readCustomerAppBuildIdHeader(request)
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(buildId)) unauthorized()
	const expected = getUsableCustomerAppPipelineToken()
	const presented = bearer(request)
	if (!expected || !presented) unauthorized()
	if (!safeCompare(presented, customerAppBuildCallbackToken(buildId, expected)))
		unauthorized()
}
