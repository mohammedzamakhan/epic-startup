import {
	bannerDecision,
	IN_APP_QUERY_PARAM,
	INVITE_STORAGE,
	isInAppUserAgent,
	platformFromUserAgent,
} from './app-invite'

/**
 * Runs in the visitor's browser: counts the visit and shows the banner when
 * the rules allow. Storage can be blocked (private windows): every access is
 * guarded, and the banner simply stays hidden then. Nothing is sent anywhere.
 */

function read(storage: Storage | undefined, key: string): string | null {
	try {
		return storage?.getItem(key) ?? null
	} catch {
		return null
	}
}

/** Whether the value was stored (blocked or full storage: false). */
function write(
	storage: Storage | undefined,
	key: string,
	value: string,
): boolean {
	if (!storage) return false
	try {
		storage.setItem(key, value)
		return true
	} catch {
		return false
	}
}

function storageOf(win: Window, kind: 'localStorage' | 'sessionStorage') {
	try {
		return win[kind]
	} catch {
		return undefined
	}
}

export function runAppInviteBanner(root: HTMLElement, win: Window = window) {
	const local = storageOf(win, 'localStorage')
	const session = storageOf(win, 'sessionStorage')

	// The app opens site pages with ?inapp=1. This page knows from its own
	// URL; the session remembers it (best effort) for the next pages.
	const url = new URL(win.location.href)
	const markedInApp = url.searchParams.get(IN_APP_QUERY_PARAM) === '1'
	if (markedInApp) write(session, INVITE_STORAGE.inApp, '1')
	const inApp =
		markedInApp ||
		read(session, INVITE_STORAGE.inApp) === '1' ||
		isInAppUserAgent(win.navigator.userAgent)

	// A visit is a browsing session: a reload or another page is not a new one.
	// Without a stored session marker there is no telling, so nothing is
	// counted (otherwise every page of one session would count as a visit).
	if (
		read(session, INVITE_STORAGE.sessionCounted) !== '1' &&
		write(session, INVITE_STORAGE.sessionCounted, '1')
	) {
		const visits = Number(read(local, INVITE_STORAGE.visits) ?? '0') || 0
		write(local, INVITE_STORAGE.visits, String(visits + 1))
	}

	const decision = bannerDecision({
		now: Date.now(),
		platform: platformFromUserAgent(win.navigator.userAgent),
		stores: {
			ios: root.dataset.iosHref || undefined,
			android: root.dataset.androidHref || undefined,
		},
		inApp,
		dismissedAt: Number(read(local, INVITE_STORAGE.dismissedAt)) || null,
		visits: Number(read(local, INVITE_STORAGE.visits) ?? '0') || 0,
	})
	if (!decision.show) return decision

	const link = root.querySelector<HTMLAnchorElement>('[data-app-invite-link]')
	if (link) {
		link.href =
			(decision.platform === 'ios'
				? root.dataset.iosHref
				: root.dataset.androidHref) ?? '#'
	}
	root.hidden = false
	root
		.querySelector<HTMLButtonElement>('[data-app-invite-dismiss]')
		?.addEventListener('click', () => {
			write(local, INVITE_STORAGE.dismissedAt, String(Date.now()))
			root.hidden = true
		})
	return decision
}
