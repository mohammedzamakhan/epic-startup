import { describe, expect, it } from 'vitest'
import {
	toPublicSitePayload,
	type PublicSiteOrganization,
} from './public-org.server.ts'

/** The public payload tells Sites whether the primary domain is live (#139). */
const base: PublicSiteOrganization = {
	id: 'o1',
	name: 'Al Bait',
	slug: 'al-bait',
	customDomain: 'www.albait.com',
	customDomainStatus: 'active',
	dataRegion: 'us',
	siteTheme: null,
	siteLocales: null,
	siteDefaultLocale: null,
	siteIconKey: null,
	facebookPixelId: null,
	googleTagManagerId: null,
	googleAnalyticsId: null,
	tiktokPixelId: null,
	announcements: [],
	redirects: [],
}

describe('toPublicSitePayload and the primary domain', () => {
	it('says the primary is active only when it is connected and active', () => {
		expect(toPublicSitePayload(base)).toMatchObject({
			customDomain: 'www.albait.com',
			customDomainActive: true,
		})
		expect(
			toPublicSitePayload({ ...base, customDomainStatus: 'pending' })
				.customDomainActive,
		).toBe(false)
		expect(
			toPublicSitePayload({ ...base, customDomainStatus: 'expired' })
				.customDomainActive,
		).toBe(false)
		expect(
			toPublicSitePayload({
				...base,
				customDomain: null,
				customDomainStatus: null,
			}).customDomainActive,
		).toBe(false)
		expect(
			toPublicSitePayload({ ...base, customDomainStatus: undefined })
				.customDomainActive,
		).toBe(false)
	})
})

describe('toPublicSitePayload and the customer app', () => {
	const fingerprint = Array.from({ length: 32 }, () => 'AB').join(':')
	const binding = {
		appleTeamId: 'ABCDE12345',
		iosBundleId: 'com.albait.app',
		androidPackage: 'com.albait.app',
		androidSha256: [fingerprint],
	}

	it('passes the app identity to Sites for the association files', () => {
		expect(
			toPublicSitePayload({ ...base, customerApp: JSON.stringify(binding) })
				.customerApp,
		).toEqual(binding)
	})

	it('sends nothing when none is set or it cannot be read', () => {
		expect(toPublicSitePayload(base).customerApp).toBeNull()
		expect(
			toPublicSitePayload({ ...base, customerApp: '{"appleTeamId":1}' })
				.customerApp,
		).toBeNull()
	})
})
