import {
	type CustomerAppPlatform,
	type CustomerAppStore,
	type CustomerAppStoreStatus,
	type StoreUrls,
} from '@repo/common/customer-app'

/**
 * The partners behind customer apps, as small adapters so the product behaves
 * the same with the live partner or the local emulator: the build pipeline
 * and the stores (status, version, rating, reviews).
 * `getCustomerAppAdapters()` picks the live one, the emulator on a local
 * deployment that asked for it (`CUSTOMER_APP_MOCK` or `MOCKS`), and tests
 * inject their own. Nothing here submits to a store: a build is a recorded job
 * plus status callbacks.
 */

export type BuildRequest = {
	appId: string
	buildId: string
	slug: string
	release: string
	platform: CustomerAppPlatform
	/** Endpoint the pipeline reads the app's build config from (pipeline token). */
	configUrl: string
	/** Endpoint the pipeline posts status to. */
	callbackUrl: string
	/** `Authorization` value for the callback (per-build HMAC), or null when no pipeline token is set. */
	callbackAuthorization: string | null
}

export type BuildStart = {
	/**
	 * False when the job was only recorded (no pipeline configured): it stays
	 * startable, so the next start after setup dispatches it.
	 */
	dispatched: boolean
	externalBuildId: string | null
	logUrl: string | null
}

export interface BuildAdapter {
	readonly name: string
	/** Records or dispatches one build. Throws when the pipeline refuses it. */
	start(request: BuildRequest): Promise<BuildStart>
}

export type StoreReview = {
	externalId: string
	rating: number
	title: string | null
	body: string
	appVersion: string | null
	reviewedAt: number
}

export type StoreSnapshot = {
	store: CustomerAppStore
	status: CustomerAppStoreStatus
	version: string | null
	ratingX100: number | null
	ratingCount: number
	reviews: StoreReview[]
}

/**
 * The store country catalog to read. Apps are often listed only in their home
 * country, so a US-only lookup would miss an app listed only in Saudi Arabia.
 */
export type StoreCountry = 'us' | 'sa'

/** The organization's data region decides the store country. */
export function storeCountryForRegion(dataRegion: string | null): StoreCountry {
	return dataRegion === 'ksa' ? 'sa' : 'us'
}

export type StoreLookup = {
	iosBundleId: string
	androidPackage: string
	storeUrls: StoreUrls
	country: StoreCountry
}

export type StoreErrorCode = 'unreachable' | 'bad_response' | 'not_found'

/**
 * The store could not answer, or did not list the app: the caller keeps the
 * last known state and records the code. A miss (`not_found`) is never turned
 * into "removed": one country catalog, a regional listing or a short outage
 * can all look the same from a public page, and "removed" would hide the
 * store from the website. The platform team sees `not_found` in Admin and
 * clears the store link if the app really left the store.
 */
export class StoreUnreachableError extends Error {
	readonly code: StoreErrorCode
	constructor(code: StoreErrorCode) {
		super(code)
		this.code = code
		this.name = 'StoreUnreachableError'
	}
}

export interface StoreAdapter {
	readonly name: string
	/** Throws `StoreUnreachableError` when the store cannot answer. */
	fetch(app: StoreLookup, store: CustomerAppStore): Promise<StoreSnapshot>
}

export type CustomerAppAdapters = {
	build: BuildAdapter
	store: StoreAdapter
}
