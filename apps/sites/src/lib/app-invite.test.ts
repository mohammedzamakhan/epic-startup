import { describe, expect, it } from 'vitest'
import {
	bannerDecision,
	type BannerInput,
	INVITE_STORAGE,
	placementStores,
	platformFromUserAgent,
	readPlacement,
	shouldCountTap,
	requestedStore,
	storeTapPath,
} from './app-invite'
import { runAppInviteBanner } from './app-invite-client'

const DAY = 86_400_000
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8)'
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'

const base: BannerInput = {
	now: 1_800_000_000_000,
	platform: 'ios',
	stores: {
		ios: '/get-app?store=app_store&p=banner',
		android: '/get-app?store=play_store&p=banner',
	},
	inApp: false,
	dismissedAt: null,
	visits: 2,
}

describe('the phone banner', () => {
	it('shows on a phone from the second visit', () => {
		expect(bannerDecision(base)).toEqual({ show: true, platform: 'ios' })
		expect(bannerDecision({ ...base, platform: 'android' })).toEqual({
			show: true,
			platform: 'android',
		})
	})

	it('waits on a first visit', () => {
		expect(bannerDecision({ ...base, visits: 1 })).toEqual({
			show: false,
			reason: 'too_early',
		})
	})

	it('can be dismissed for 30 days on that device, then returns', () => {
		expect(
			bannerDecision({ ...base, dismissedAt: base.now - 29 * DAY }),
		).toEqual({ show: false, reason: 'dismissed' })
		expect(
			bannerDecision({ ...base, dismissedAt: base.now - 31 * DAY }),
		).toEqual({ show: true, platform: 'ios' })
	})

	it('never shows on a desktop or without a live store for that phone', () => {
		expect(bannerDecision({ ...base, platform: 'other' })).toEqual({
			show: false,
			reason: 'not_a_phone',
		})
		expect(bannerDecision({ ...base, stores: { android: 'x' } })).toEqual({
			show: false,
			reason: 'no_live_store',
		})
	})

	it('never shows inside the app', () => {
		expect(bannerDecision({ ...base, inApp: true })).toEqual({
			show: false,
			reason: 'in_app',
		})
	})
})

describe('placements and taps', () => {
	const app = {
		displayName: 'Acme',
		stores: {
			app_store: 'https://apps.apple.com/app/id1',
			play_store: 'https://play.google.com/store/apps/details?id=com.acme',
		},
		invite: { banner: true, footer: true, bannerText: '' },
	}

	it('reads the platform from the user agent', () => {
		expect(platformFromUserAgent(IPHONE)).toBe('ios')
		expect(platformFromUserAgent(ANDROID)).toBe('android')
		expect(platformFromUserAgent(DESKTOP)).toBe('other')
	})

	it('sends a tap through the site’s own redirect, never a store link', () => {
		expect(storeTapPath('app_store', 'banner')).toBe(
			'/get-app?store=app_store&p=banner',
		)
		expect(storeTapPath('play_store', 'footer', '/ar')).toBe(
			'/ar/get-app?store=play_store&p=footer',
		)
		for (const entry of placementStores(app, 'block')) {
			expect(entry.href).not.toContain('apple.com')
			expect(entry.href).not.toContain('google.com')
		}
	})

	it('shows only live stores, and nothing for a placement that is off', () => {
		expect(placementStores(app, 'footer').map((s) => s.store)).toEqual([
			'app_store',
			'play_store',
		])
		expect(
			placementStores(
				{ ...app, stores: { play_store: app.stores.play_store } },
				'block',
			).map((s) => s.store),
		).toEqual(['play_store'])
		expect(
			placementStores(
				{ ...app, invite: { ...app.invite, footer: false } },
				'footer',
			),
		).toEqual([])
		expect(
			placementStores(
				{ ...app, invite: { ...app.invite, banner: false } },
				'banner',
			),
		).toEqual([])
		// A page section follows its page.
		expect(
			placementStores(
				{ ...app, invite: { banner: false, footer: false, bannerText: '' } },
				'block',
			),
		).toHaveLength(2)
		expect(placementStores(null, 'block')).toEqual([])
	})

	it('reads the redirect’s query', () => {
		expect(readPlacement('print')).toBe('print')
		expect(readPlacement('receipt')).toBe('block')
		expect(readPlacement(null)).toBe('block')
		expect(requestedStore('play_store', IPHONE)).toBe('play_store')
		expect(requestedStore('https://evil.example', IPHONE)).toBe('app_store')
		expect(requestedStore(null, ANDROID)).toBe('play_store')
		expect(requestedStore(null, DESKTOP)).toBeNull()
	})
})

describe('which /get-app requests count as a tap', () => {
	const phone =
		'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'
	const request = (init: {
		method?: string
		headers?: Record<string, string>
	}) => new Request('https://acme.example.test/get-app?p=print', init)

	it('counts a person following the link', () => {
		expect(shouldCountTap(request({ headers: { 'user-agent': phone } }))).toBe(
			true,
		)
	})

	it('does not count prefetches, HEAD requests, bots or link previews', () => {
		const cases: Array<{ method?: string; headers: Record<string, string> }> = [
			{ method: 'HEAD', headers: { 'user-agent': phone } },
			{ headers: { 'user-agent': phone, 'sec-purpose': 'prefetch' } },
			{ headers: { 'user-agent': phone, purpose: 'prefetch' } },
			{
				headers: {
					'user-agent': phone,
					'sec-purpose': '',
					purpose: 'prefetch',
				},
			},
			{ headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' } },
			{ headers: { 'user-agent': 'Googlebot/2.1' } },
			{ headers: { 'user-agent': 'facebookexternalhit/1.1' } },
			{ headers: { 'user-agent': 'WhatsApp/2.23' } },
			{ headers: {} },
		]
		for (const init of cases) {
			expect(shouldCountTap(request(init))).toBe(false)
		}
	})
})

describe('the browser side', () => {
	function setup(options: {
		ua: string
		url?: string
		local?: Record<string, string>
		session?: Record<string, string>
	}) {
		const makeStorage = (initial: Record<string, string>) => {
			const map = new Map(Object.entries(initial))
			return {
				getItem: (key: string) => map.get(key) ?? null,
				setItem: (key: string, value: string) => void map.set(key, value),
				map,
			}
		}
		const local = makeStorage(options.local ?? {})
		const session = makeStorage(options.session ?? {})
		const handlers: Array<() => void> = []
		const link = { href: '' }
		const root = {
			hidden: true,
			dataset: {
				iosHref: '/get-app?store=app_store&p=banner',
				androidHref: '/get-app?store=play_store&p=banner',
			},
			querySelector: (selector: string) =>
				selector === '[data-app-invite-link]'
					? link
					: {
							addEventListener: (_: string, handler: () => void) =>
								handlers.push(handler),
						},
		} as unknown as HTMLElement
		const win = {
			location: { href: options.url ?? 'https://acme.example.test/' },
			navigator: { userAgent: options.ua },
			localStorage: local,
			sessionStorage: session,
		} as unknown as Window
		return { root, win, local, session, handlers, link }
	}

	it('counts one visit per session and shows on the second', () => {
		const first = setup({ ua: IPHONE })
		runAppInviteBanner(first.root, first.win)
		expect(first.root.hidden).toBe(true)
		expect(first.local.map.get(INVITE_STORAGE.visits)).toBe('1')
		// A reload in the same session is not another visit.
		runAppInviteBanner(first.root, first.win)
		expect(first.local.map.get(INVITE_STORAGE.visits)).toBe('1')
		const second = setup({
			ua: IPHONE,
			local: { [INVITE_STORAGE.visits]: '1' },
		})
		runAppInviteBanner(second.root, second.win)
		expect(second.root.hidden).toBe(false)
		expect(second.link.href).toBe('/get-app?store=app_store&p=banner')
	})

	it('never shows inside the app when session storage refuses writes', () => {
		const page = setup({
			ua: IPHONE,
			url: 'https://acme.example.test/?inapp=1',
			local: { [INVITE_STORAGE.visits]: '5' },
		})
		page.session.setItem = () => {
			throw new Error('QuotaExceededError')
		}
		runAppInviteBanner(page.root, page.win)
		expect(page.root.hidden).toBe(true)
	})

	it('counts no visit when the session marker cannot be stored', () => {
		const page = setup({ ua: IPHONE })
		page.session.setItem = () => {
			throw new Error('QuotaExceededError')
		}
		runAppInviteBanner(page.root, page.win)
		runAppInviteBanner(page.root, page.win)
		expect(page.local.map.get(INVITE_STORAGE.visits)).toBeUndefined()
		expect(page.root.hidden).toBe(true)
	})

	it('dismisses for 30 days', () => {
		const page = setup({ ua: IPHONE, local: { [INVITE_STORAGE.visits]: '2' } })
		runAppInviteBanner(page.root, page.win)
		expect(page.root.hidden).toBe(false)
		page.handlers[0]!()
		expect(page.root.hidden).toBe(true)
		const again = setup({
			ua: IPHONE,
			local: {
				[INVITE_STORAGE.visits]: '3',
				[INVITE_STORAGE.dismissedAt]: page.local.map.get(
					INVITE_STORAGE.dismissedAt,
				)!,
			},
		})
		runAppInviteBanner(again.root, again.win)
		expect(again.root.hidden).toBe(true)
	})

	it('stays hidden inside the app, even on a return visit', () => {
		const opened = setup({
			ua: IPHONE,
			url: 'https://acme.example.test/?inapp=1',
			local: { [INVITE_STORAGE.visits]: '5' },
		})
		runAppInviteBanner(opened.root, opened.win)
		expect(opened.root.hidden).toBe(true)
		expect(opened.session.map.get(INVITE_STORAGE.inApp)).toBe('1')
		const marked = setup({
			ua: `${IPHONE} BrandedCustomerApp/1.0`,
			local: { [INVITE_STORAGE.visits]: '5' },
		})
		runAppInviteBanner(marked.root, marked.win)
		expect(marked.root.hidden).toBe(true)
	})

	it('stays hidden on a desktop and when storage is blocked', () => {
		const desktop = setup({
			ua: DESKTOP,
			local: { [INVITE_STORAGE.visits]: '9' },
		})
		runAppInviteBanner(desktop.root, desktop.win)
		expect(desktop.root.hidden).toBe(true)
		const blocked = setup({ ua: IPHONE })
		for (const key of ['localStorage', 'sessionStorage']) {
			Object.defineProperty(blocked.win, key, {
				get() {
					throw new Error('blocked')
				},
			})
		}
		expect(() => runAppInviteBanner(blocked.root, blocked.win)).not.toThrow()
		expect(blocked.root.hidden).toBe(true)
	})
})
