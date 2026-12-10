import { type APIContext } from 'astro'
import { describe, expect, it } from 'vitest'
import { appAssociationResponse } from './app-association'

const FP = Array.from({ length: 32 }, () => 'AB').join(':')
const BINDING = {
	appleTeamId: 'ABCDE12345',
	iosBundleId: 'com.acme.app',
	androidPackage: 'com.acme.app',
	androidSha256: [FP],
}

function context(
	locals: Partial<{
		organization: { customerApp?: unknown } | null
		organizationUnavailable: boolean
		requestedLocale: string
	}>,
) {
	return {
		locals: {
			organization: null,
			organizationUnavailable: false,
			requestedLocale: 'en',
			defaultLocale: 'en',
			...locals,
		},
	} as unknown as APIContext
}

describe('appAssociationResponse', () => {
	it('serves the iOS file as JSON, claiming only the app screens', async () => {
		const response = appAssociationResponse(
			context({ organization: { customerApp: BINDING } }),
			'apple',
		)
		expect(response.status).toBe(200)
		expect(response.headers.get('Content-Type')).toBe('application/json')
		const body = (await response.json()) as {
			applinks: { details: Array<{ appIDs: string[]; components: unknown[] }> }
		}
		expect(body.applinks.details[0]!.appIDs).toEqual([
			'ABCDE12345.com.acme.app',
		])
		expect(body.applinks.details[0]!.components).toContainEqual({
			'/': '/profile',
		})
	})

	it('serves the Android file', async () => {
		const response = appAssociationResponse(
			context({ organization: { customerApp: BINDING } }),
			'android',
		)
		expect(response.status).toBe(200)
		const body = (await response.json()) as Array<{
			target: { package_name: string }
		}>
		expect(body[0]!.target.package_name).toBe('com.acme.app')
	})

	it('answers 404 without a site, an app, or that platform identity', () => {
		expect(appAssociationResponse(context({}), 'apple').status).toBe(404)
		expect(
			appAssociationResponse(
				context({ organization: { customerApp: null } }),
				'android',
			).status,
		).toBe(404)
		expect(
			appAssociationResponse(
				context({
					organization: { customerApp: { ...BINDING, appleTeamId: null } },
				}),
				'apple',
			).status,
		).toBe(404)
		expect(
			appAssociationResponse(
				context({
					organization: { customerApp: { ...BINDING, androidSha256: [] } },
				}),
				'android',
			).status,
		).toBe(404)
	})

	it('answers 503 when the site lookup failed, and 404 under a language prefix', () => {
		expect(
			appAssociationResponse(
				context({ organizationUnavailable: true }),
				'apple',
			).status,
		).toBe(503)
		expect(
			appAssociationResponse(
				context({
					organization: { customerApp: BINDING },
					requestedLocale: 'ar',
				}),
				'apple',
			).status,
		).toBe(404)
	})
})
