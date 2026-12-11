import { readLiveEnv } from '#app/utils/env.server.ts'
import {
	type BuildAdapter,
	type BuildRequest,
	type BuildStart,
} from './adapters.server.ts'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

const TIMEOUT_MS = 8_000

export type WorkflowOptions = {
	repo: string
	workflow: string
	ref: string
	token: string
}

/**
 * A started build is a recorded job plus status callbacks. With no pipeline
 * configured the job stays `queued` (recorded) and whatever runner picks it
 * up reports through the build callback. With a GitHub Actions workflow
 * configured (`CUSTOMER_APP_BUILD_REPO`, `_WORKFLOW`, `_TOKEN`) the build is
 * dispatched too. No store submission happens here either way.
 */
export class WorkflowBuildAdapter implements BuildAdapter {
	readonly name: string
	private readonly options: WorkflowOptions | null
	private readonly fetchImpl: FetchLike

	constructor(options: WorkflowOptions | null, fetchImpl: FetchLike = fetch) {
		this.options = options
		this.fetchImpl = fetchImpl
		this.name = options ? 'github-workflow' : 'recorded'
	}

	async start(request: BuildRequest): Promise<BuildStart> {
		if (!this.options) {
			return { dispatched: false, externalBuildId: null, logUrl: null }
		}
		const { repo, workflow, ref, token } = this.options
		let response: Response
		try {
			response = await this.fetchImpl(
				`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: 'application/vnd.github+json',
						'Content-Type': 'application/json',
						'X-GitHub-Api-Version': '2022-11-28',
					},
					body: JSON.stringify({
						ref,
						inputs: {
							tenant: request.slug,
							release: request.release,
							platform: request.platform,
							build_id: request.buildId,
							config_url: request.configUrl,
							callback_url: request.callbackUrl,
							callback_token: request.callbackAuthorization?.replace(
								/^Bearer\s+/i,
								'',
							),
						},
					}),
					redirect: 'manual',
					signal: AbortSignal.timeout(TIMEOUT_MS),
				},
			)
		} catch {
			throw new Error('pipeline_unreachable')
		}
		if (response.status !== 204) {
			throw new Error(`dispatch_${response.status}`)
		}
		return {
			dispatched: true,
			externalBuildId: null,
			logUrl: `https://github.com/${repo}/actions/workflows/${encodeURIComponent(workflow)}`,
		}
	}
}

export function liveBuildAdapter(): BuildAdapter {
	const repo = readLiveEnv('CUSTOMER_APP_BUILD_REPO')
	const workflow = readLiveEnv('CUSTOMER_APP_BUILD_WORKFLOW')
	const token = readLiveEnv('CUSTOMER_APP_BUILD_TOKEN')
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !workflow || !token) {
		return new WorkflowBuildAdapter(null)
	}
	return new WorkflowBuildAdapter({
		repo,
		workflow,
		token,
		ref: readLiveEnv('CUSTOMER_APP_BUILD_REF') || 'main',
	})
}
