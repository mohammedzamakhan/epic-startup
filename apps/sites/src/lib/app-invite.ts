import {
	IN_APP_QUERY_PARAM,
	IN_APP_USER_AGENT_TOKEN,
	INVITE_BANNER_DISMISS_DAYS,
	type InvitePlacement,
	type PublicCustomerAppInvite,
} from '@repo/common/customer-app'
import { buildLinkPath } from '@repo/common/links'

/**
 * "Get the app" on the public site. Pure, so the rules are tested without a
 * browser. The banner is decided in the visitor's browser (the page itself is
 * cached) from state that never leaves it: how many times they visited and
 * when they dismissed it. Nothing about it is sent anywhere and there is no
 * visitor id.
 */

export const INVITE_STORAGE = {
	dismissedAt: 'site:app-invite:dismissed-at',
	visits: 'site:app-invite:visits',
	/** Set for the session when the site is open inside the app. */
	inApp: 'site:app-invite:in-app',
	/** This session's visit was already counted. */
	sessionCounted: 'site:app-invite:session-counted',
} as const

export { IN_APP_QUERY_PARAM, IN_APP_USER_AGENT_TOKEN }

const DAY_MS = 24 * 60 * 60 * 1000

export type InvitePlatform = 'ios' | 'android' | 'other'

export function platformFromUserAgent(userAgent: string): InvitePlatform {
	if (/iPhone|iPod|iPad/i.test(userAgent)) return 'ios'
	if (/Android/i.test(userAgent)) return 'android'
	return 'other'
}

export function isInAppUserAgent(userAgent: string): boolean {
	return userAgent.includes(IN_APP_USER_AGENT_TOKEN)
}

export type BannerInput = {
	now: number
	platform: InvitePlatform
	/** Tap addresses of the stores that are live (empty when none). */
	stores: { ios?: string; android?: string }
	/** Open inside the app's own web view. */
	inApp: boolean
	/** `Date.now()` of the dismissal on this device, or null. */
	dismissedAt: number | null
	/** Visits counted on this device, this one included. */
	visits: number
}

export type BannerDecision =
	| { show: true; platform: 'ios' | 'android' }
	| {
			show: false
			reason:
				'not_a_phone' | 'no_live_store' | 'in_app' | 'dismissed' | 'too_early'
	  }

/**
 * Shown on a phone from the second visit; dismissed for 30 days on that
 * device; never inside the app; only for a store that is live for that phone.
 */
export function bannerDecision(input: BannerInput): BannerDecision {
	if (input.platform === 'other') return { show: false, reason: 'not_a_phone' }
	if (!input.stores[input.platform]) {
		return { show: false, reason: 'no_live_store' }
	}
	if (input.inApp) return { show: false, reason: 'in_app' }
	if (
		input.dismissedAt !== null &&
		input.now - input.dismissedAt < INVITE_BANNER_DISMISS_DAYS * DAY_MS
	) {
		return { show: false, reason: 'dismissed' }
	}
	if (input.visits < 2) return { show: false, reason: 'too_early' }
	return { show: true, platform: input.platform }
}

export type StoreKey = 'app_store' | 'play_store'

export function storeForPlatform(platform: 'ios' | 'android'): StoreKey {
	return platform === 'ios' ? 'app_store' : 'play_store'
}

/**
 * The address of a tap: the site's own `/get-app` redirect counts it per
 * placement and sends the visitor on to the live store link. The store link
 * itself is never put in a query, so the redirect cannot be bent into an open
 * redirect.
 */
export function storeTapPath(
	store: StoreKey,
	placement: InvitePlacement,
	localePrefix = '',
): string {
	return `${localePrefix}${buildLinkPath('get_app', { store, p: placement })}`
}

export type PlacementStore = {
	store: StoreKey
	/** The site's own tap-counting redirect, never the store link itself. */
	href: string
}

/**
 * What a placement shows: only stores that are live, each with its tap
 * address. Empty means nothing renders: no live store, or the organization
 * switched the placement off. A page section and a printed code follow the
 * page or print that holds them.
 */
export function placementStores(
	app: PublicCustomerAppInvite | null | undefined,
	placement: InvitePlacement,
	localePrefix = '',
	/**
	 * `/get-app` itself always shows the live stores: a switched-off banner
	 * or footer only stops its own placement (and its taps still count as
	 * that placement, which the App then refuses to count).
	 */
	options: { ignoreSwitch?: boolean } = {},
): PlacementStore[] {
	if (!app) return []
	if (!options.ignoreSwitch) {
		if (placement === 'banner' && !app.invite.banner) return []
		if (placement === 'footer' && !app.invite.footer) return []
	}
	const out: PlacementStore[] = []
	for (const store of ['app_store', 'play_store'] as const) {
		if (app.stores[store]) {
			out.push({ store, href: storeTapPath(store, placement, localePrefix) })
		}
	}
	return out
}

/** `?p=` on `/get-app`: a known placement, else `block` (the page itself). */
export function readPlacement(raw: string | null): InvitePlacement {
	return raw === 'banner' ||
		raw === 'footer' ||
		raw === 'block' ||
		raw === 'print'
		? raw
		: 'block'
}

/** `?store=` on `/get-app`, or the store for the visitor's phone, or null. */
export function requestedStore(
	asked: string | null,
	userAgent: string,
): StoreKey | null {
	if (asked === 'app_store' || asked === 'play_store') return asked
	const platform = platformFromUserAgent(userAgent)
	return platform === 'other' ? null : storeForPlatform(platform)
}

/** User agent fragments of crawlers, link previews and headless fetchers. */
const NOT_A_PERSON = [
	'bot',
	'crawl',
	'spider',
	'slurp',
	'preview',
	'facebookexternalhit',
	'whatsapp',
	'headless',
]

/**
 * Whether a `/get-app` request is a person following the link. Prefetches,
 * HEAD requests, crawlers and link previews (chat apps, QR scanners that
 * preview the URL) still get the redirect but are not counted.
 */
export function shouldCountTap(request: Request): boolean {
	if (request.method !== 'GET') return false
	const purpose = // `||`: an empty Sec-Purpose must not hide a Purpose header.
		(
			request.headers.get('sec-purpose') ||
			request.headers.get('purpose') ||
			''
		).toLowerCase()
	if (purpose.includes('prefetch') || purpose.includes('prerender')) {
		return false
	}
	const userAgent = (request.headers.get('user-agent') ?? '').toLowerCase()
	if (!userAgent) return false
	return !NOT_A_PERSON.some((fragment) => userAgent.includes(fragment))
}
