/**
 * Which Marketing links a member sees. Links only: every route still checks
 * its own permission. The Overview page needs campaign or automation read,
 * so a member who reaches Marketing only through Print shop or Customer app
 * lands on the first link they can open instead.
 */
export type MarketingNavAccess = {
	canReadCampaigns: boolean
	canReadAutomations: boolean
	printShop: boolean
	customerApp: boolean
}

export function marketingNav<T extends { url: string }>(
	orgSlug: string,
	items: T[],
	access: MarketingNavAccess,
): { url: string; items: T[] } {
	const overview = `/${orgSlug}/marketing`
	const visible = items.filter((item) => {
		if (item.url === overview) {
			return access.canReadCampaigns || access.canReadAutomations
		}
		if (item.url.includes('/marketing/campaigns'))
			return access.canReadCampaigns
		if (item.url.includes('/marketing/automations')) {
			return access.canReadAutomations
		}
		if (item.url.includes('/marketing/templates')) {
			return access.canReadCampaigns || access.canReadAutomations
		}
		if (item.url.includes('/marketing/social')) return access.canReadCampaigns
		if (item.url.includes('/marketing/print')) return access.printShop
		if (item.url.includes('/marketing/customer-app')) return access.customerApp
		return true
	})
	return { url: visible[0]?.url ?? overview, items: visible }
}
