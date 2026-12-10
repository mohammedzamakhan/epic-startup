import { postToApp } from './app-service.server.ts'

/**
 * What App should purge from the public site KV cache: one organization's
 * cached site data. See App's `routes/resources+/sites.cache-purge.ts`.
 */
export type SiteCachePurgeTarget = { organizationId: string }

/**
 * Asks App to purge public site KV cache, over the `APP` service binding when
 * there is one (a public fetch between Workers on the same zone does not reach
 * App). Never rejects: callers must not fail their own work when App is down
 * or misconfigured. Await it: on Workers a fetch left running after the
 * response is sent can be cancelled.
 */
export async function requestSiteCachePurge(
	target: SiteCachePurgeTarget,
): Promise<void> {
	const result = await postToApp('/resources/sites/cache-purge', target, {
		timeoutMs: 10_000,
	})
	const where = `organization ${target.organizationId}`
	if (result.status === 'not_configured') {
		console.error(
			'Skipping site cache purge: APP_URL or INTERNAL_COMMAND_TOKEN is not set.',
		)
	} else if (result.status === 'unreachable') {
		console.error('Site cache purge request failed for', where, 'unreachable')
	} else if (!result.response.ok) {
		console.error(
			'Site cache purge request failed for',
			where,
			result.response.status,
		)
	}
}
