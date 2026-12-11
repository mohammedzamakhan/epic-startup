import { type CustomerAppPlatform } from '@repo/common/customer-app'

/**
 * The partner behind customer app builds, as a small adapter so the product
 * behaves the same with the live pipeline or the local emulator.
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

export type CustomerAppAdapters = {
	build: BuildAdapter
}
