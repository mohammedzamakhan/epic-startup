import { isLocalUrl } from '@repo/security/local-host'
import { readLiveEnv } from '#app/utils/env.server.ts'
import { liveBuildAdapter, PublicStoreAdapter } from './adapters.live.server.ts'
import { createMockCustomerAppAdapters } from './adapters.mock.server.ts'
import { type CustomerAppAdapters } from './adapters.server.ts'

const ON = new Set(['1', 'true', 'yes', 'on'])

/** The emulators run only on a local deployment: a stray flag with a public BASE_URL is ignored. */
export function isCustomerAppMock(): boolean {
	const requested =
		ON.has(readLiveEnv('CUSTOMER_APP_MOCK').toLowerCase()) ||
		ON.has(readLiveEnv('MOCKS').toLowerCase())
	return requested && isLocalUrl(readLiveEnv('BASE_URL'))
}

let override: CustomerAppAdapters | null = null
let mockSet: ReturnType<typeof createMockCustomerAppAdapters> | null = null

/** Tests inject adapters; `null` restores the default choice. */
export function setCustomerAppAdapters(adapters: CustomerAppAdapters | null) {
	override = adapters
}

export function getCustomerAppAdapters(): CustomerAppAdapters {
	if (override) return override
	if (isCustomerAppMock()) {
		mockSet ??= createMockCustomerAppAdapters()
		return mockSet
	}
	// Read per call so a rotated pipeline setting applies without a redeploy.
	return { build: liveBuildAdapter(), store: new PublicStoreAdapter() }
}
