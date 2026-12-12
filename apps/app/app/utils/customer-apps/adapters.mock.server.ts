import { type CustomerAppStore } from '@repo/common/customer-app'
import {
	type BuildAdapter,
	type BuildRequest,
	type BuildStart,
	type CustomerAppAdapters,
	type StoreAdapter,
	type StoreErrorCode,
	type StoreLookup,
	type StoreSnapshot,
	StoreUnreachableError,
} from './adapters.server.ts'

/**
 * In-memory build pipeline and stores for local development
 * (`CUSTOMER_APP_MOCK=true` or `MOCKS=true` with a local `BASE_URL`) and
 * tests, which script them: `failFor`, `stores.set`, `stores.unreachable`.
 * No network, no secrets.
 */
export class MockBuildAdapter implements BuildAdapter {
	readonly name = 'mock'
	readonly started: BuildRequest[] = []
	/** App ids whose builds the pipeline refuses to start. */
	readonly failFor = new Set<string>()
	/** Platforms the pipeline refuses, for every app. */
	readonly failPlatforms = new Set<string>()
	/** Behave like a deployment with no pipeline: record without dispatching. */
	recordOnly = false

	async start(request: BuildRequest): Promise<BuildStart> {
		if (
			this.failFor.has(request.appId) ||
			this.failPlatforms.has(request.platform)
		) {
			throw new Error('pipeline_refused')
		}
		if (this.recordOnly) {
			return { dispatched: false, externalBuildId: null, logUrl: null }
		}
		this.started.push(request)
		return {
			dispatched: true,
			externalBuildId: `mock-${request.buildId}`,
			logUrl: `https://builds.mock.test/log/${request.buildId}`,
		}
	}
}

export class MockStoreAdapter implements StoreAdapter {
	readonly name = 'mock'
	private readonly snapshots = new Map<string, StoreSnapshot>()
	private readonly down = new Map<CustomerAppStore, StoreErrorCode>()
	fetches = 0
	readonly lookups: StoreLookup[] = []
	readonly fetchedStores: CustomerAppStore[] = []

	private key(app: StoreLookup, store: CustomerAppStore) {
		return `${store}:${store === 'app_store' ? app.iosBundleId : app.androidPackage}`
	}

	set(
		app: Pick<StoreLookup, 'iosBundleId' | 'androidPackage'>,
		store: CustomerAppStore,
		snapshot: Partial<Omit<StoreSnapshot, 'store'>> = {},
	) {
		this.snapshots.set(
			this.key({ ...app, storeUrls: {}, country: 'us' }, store),
			{
				store,
				status: 'live',
				version: '1.0.0',
				ratingX100: 450,
				ratingCount: 12,
				reviews: [],
				...snapshot,
			},
		)
	}

	/** Every read of this store throws until `reachable` is called. */
	unreachable(store: CustomerAppStore, code: StoreErrorCode = 'unreachable') {
		this.down.set(store, code)
	}

	reachable(store: CustomerAppStore) {
		this.down.delete(store)
	}

	async fetch(
		app: StoreLookup,
		store: CustomerAppStore,
	): Promise<StoreSnapshot> {
		this.fetches += 1
		this.lookups.push(app)
		this.fetchedStores.push(store)
		const code = this.down.get(store)
		if (code) throw new StoreUnreachableError(code)
		return (
			this.snapshots.get(this.key(app, store)) ?? {
				store,
				status: 'unknown',
				version: null,
				ratingX100: null,
				ratingCount: 0,
				reviews: [],
			}
		)
	}
}

export function createMockCustomerAppAdapters() {
	return {
		build: new MockBuildAdapter(),
		store: new MockStoreAdapter(),
	} satisfies CustomerAppAdapters
}
