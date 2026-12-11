import {
	type BuildAdapter,
	type BuildRequest,
	type BuildStart,
	type CustomerAppAdapters,
} from './adapters.server.ts'

/**
 * In-memory build pipeline for local development (`CUSTOMER_APP_MOCK=true` or
 * `MOCKS=true` with a local `BASE_URL`) and tests, which script it with
 * `failFor`. No network, no secrets.
 */
export class MockBuildAdapter implements BuildAdapter {
	readonly name = 'mock'
	readonly started: BuildRequest[] = []
	/** App ids whose builds the pipeline refuses to start. */
	readonly failFor = new Set<string>()

	async start(request: BuildRequest): Promise<BuildStart> {
		if (this.failFor.has(request.appId)) {
			throw new Error('pipeline_refused')
		}
		this.started.push(request)
		return {
			externalBuildId: `mock-${request.buildId}`,
			logUrl: `https://builds.mock.test/log/${request.buildId}`,
		}
	}
}

export function createMockCustomerAppAdapters() {
	return {
		build: new MockBuildAdapter(),
	} satisfies CustomerAppAdapters
}
