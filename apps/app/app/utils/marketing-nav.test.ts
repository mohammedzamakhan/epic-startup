import { describe, expect, it } from 'vitest'
import { marketingNav } from './marketing-nav.ts'

const items = [
	'/acme/marketing',
	'/acme/marketing/campaigns',
	'/acme/marketing/automations',
	'/acme/marketing/templates',
	'/acme/marketing/social',
	'/acme/marketing/print',
	'/acme/marketing/customer-app',
].map((url) => ({ url }))

const none = {
	canReadCampaigns: false,
	canReadAutomations: false,
	printShop: false,
	customerApp: false,
}

describe('marketingNav', () => {
	it('a settings-only member sees Customer app and lands on it, not on Overview', () => {
		const nav = marketingNav('acme', items, { ...none, customerApp: true })
		expect(nav.items.map((item) => item.url)).toEqual([
			'/acme/marketing/customer-app',
		])
		expect(nav.url).toBe('/acme/marketing/customer-app')
	})

	it('keeps Overview for members who can read campaigns or automations', () => {
		const nav = marketingNav('acme', items, {
			...none,
			canReadAutomations: true,
			customerApp: true,
		})
		expect(nav.url).toBe('/acme/marketing')
		expect(nav.items.map((item) => item.url)).toEqual([
			'/acme/marketing',
			'/acme/marketing/automations',
			'/acme/marketing/templates',
			'/acme/marketing/customer-app',
		])
	})
})
