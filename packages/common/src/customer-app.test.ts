import { describe, expect, it } from 'vitest'
import {
	customerAppAppleAssociation,
	customerAppAssetLinks,
	customerAppLinkPaths,
	readCustomerAppBinding,
} from './customer-app.ts'

const FP = Array.from({ length: 32 }, () => 'AB').join(':')
const BINDING = {
	appleTeamId: 'ABCDE12345',
	iosBundleId: 'com.acme.app',
	androidPackage: 'com.acme.app',
	androidSha256: [FP],
}

describe('readCustomerAppBinding', () => {
	it('reads a stored binding, normalising case', () => {
		expect(
			readCustomerAppBinding(
				JSON.stringify({
					...BINDING,
					appleTeamId: 'abcde12345',
					androidSha256: [FP.toLowerCase()],
				}),
			),
		).toEqual(BINDING)
	})

	it('reads nothing, or a damaged value, as no binding', () => {
		for (const stored of [
			null,
			undefined,
			'',
			'not json',
			{ ...BINDING, appleTeamId: 'short' },
			{ ...BINDING, iosBundleId: 'nodots' },
			{ ...BINDING, androidSha256: ['AB:CD'] },
			// Android ids allow no hyphen and no segment starting with a digit.
			{ ...BINDING, androidPackage: 'com.acme.my-app' },
			{ ...BINDING, androidPackage: 'com.1acme.app' },
			{ ...BINDING, extra: true },
		]) {
			expect(readCustomerAppBinding(stored)).toBeNull()
		}
	})
})

describe('association files', () => {
	it('claims only the screens the app has, in every site language', () => {
		const paths = customerAppLinkPaths()
		expect(paths).toContain('/profile')
		expect(paths).toContain('/ar/profile')
		expect(paths.every((path) => path.endsWith('/profile'))).toBe(true)
		expect(customerAppAppleAssociation(BINDING)).toEqual({
			applinks: {
				details: [
					{
						appIDs: ['ABCDE12345.com.acme.app'],
						components: paths.map((path) => ({ '/': path })),
					},
				],
			},
		})
	})

	it('serves nothing for a platform without its identity', () => {
		expect(
			customerAppAppleAssociation({ ...BINDING, appleTeamId: null }),
		).toBeNull()
		expect(customerAppAssetLinks({ ...BINDING, androidSha256: [] })).toBeNull()
		expect(customerAppAssetLinks(BINDING)).toEqual([
			{
				relation: ['delegate_permission/common.handle_all_urls'],
				target: {
					namespace: 'android_app',
					package_name: 'com.acme.app',
					sha256_cert_fingerprints: [FP],
				},
			},
		])
	})
})
