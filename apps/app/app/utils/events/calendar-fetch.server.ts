import dns from 'node:dns'
import { isIP } from 'node:net'
import { isPrivateIp, validateInstanceUrl } from '@repo/security'
import { ICAL_MAX_BYTES } from './ical.ts'

/**
 * Fetches a calendar feed for the website's events, read-only, with SSRF
 * guards: https only, public hosts only (DNS is checked before every hop, and
 * again before the body is read), redirects are followed by hand and each hop
 * is re-checked, a size cap, a time limit and a content check. The address
 * (which may be a secret one) is never logged and never part of an error.
 */

export type DnsResolver = (hostname: string) => Promise<string[]>

export type CalendarFetchError =
	'url_not_allowed' | 'fetch_failed' | 'invalid_calendar' | 'too_large'

export type CalendarFetchResult =
	{ ok: true; text: string } | { ok: false; error: CalendarFetchError }

export type CalendarFetchDeps = {
	fetch?: typeof fetch
	resolve?: DnsResolver
	timeoutMs?: number
	maxRedirects?: number
}

type UrlCheck =
	| { ok: true; url: string }
	| { ok: false; error: 'url_not_allowed' | 'fetch_failed' }

const ALLOWED_TYPES = new Set([
	'text/calendar',
	'text/plain',
	'application/octet-stream',
	'application/ics',
])

export async function defaultResolveHost(hostname: string): Promise<string[]> {
	const [ipv4, ipv6] = await Promise.allSettled([
		dns.promises.resolve4(hostname),
		dns.promises.resolve6(hostname),
	])
	const ips = new Set<string>()
	if (ipv4.status === 'fulfilled') for (const ip of ipv4.value) ips.add(ip)
	if (ipv6.status === 'fulfilled') for (const ip of ipv6.value) ips.add(ip)
	return [...ips]
}

/**
 * A public https address: no credentials, no internal names, and every
 * address the host resolves to is public (an IP literal is checked as is).
 */
export async function validatePublicHttpsUrl(
	rawUrl: string,
	resolve: DnsResolver = defaultResolveHost,
): Promise<UrlCheck> {
	const trimmed = rawUrl.trim()
	if (!validateInstanceUrl(trimmed).valid) {
		return { ok: false, error: 'url_not_allowed' }
	}
	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch {
		return { ok: false, error: 'url_not_allowed' }
	}
	if (parsed.protocol !== 'https:') {
		return { ok: false, error: 'url_not_allowed' }
	}
	const bareHost = parsed.hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '')
	if (
		!bareHost ||
		bareHost === 'localhost' ||
		bareHost.endsWith('.localhost') ||
		bareHost.endsWith('.local') ||
		bareHost.endsWith('.internal') ||
		bareHost.endsWith('.localdomain')
	) {
		return { ok: false, error: 'url_not_allowed' }
	}
	if (isIP(bareHost) !== 0) {
		return isPrivateIp(bareHost)
			? { ok: false, error: 'url_not_allowed' }
			: { ok: true, url: parsed.toString() }
	}
	let resolved: string[]
	try {
		resolved = await resolve(bareHost)
	} catch {
		return { ok: false, error: 'fetch_failed' }
	}
	if (resolved.length === 0) return { ok: false, error: 'fetch_failed' }
	if (resolved.some((ip) => isPrivateIp(ip))) {
		return { ok: false, error: 'url_not_allowed' }
	}
	return { ok: true, url: parsed.toString() }
}

function isRedirect(status: number) {
	return [301, 302, 303, 307, 308].includes(status)
}

export async function fetchCalendarFeed(
	rawUrl: string,
	deps: CalendarFetchDeps = {},
): Promise<CalendarFetchResult> {
	const fetchFn = deps.fetch ?? fetch
	const resolve = deps.resolve ?? defaultResolveHost
	const maxRedirects = deps.maxRedirects ?? 3
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 15_000)
	// The deadline covers the name lookups too, not only the download.
	const withinDeadline = <T>(work: Promise<T>): Promise<T> =>
		Promise.race([
			work,
			new Promise<never>((_, reject) => {
				const stop = () => reject(new Error('deadline'))
				if (controller.signal.aborted) stop()
				else controller.signal.addEventListener('abort', stop, { once: true })
			}),
		])
	try {
		let current = rawUrl
		for (let hop = 0; hop <= maxRedirects; hop++) {
			const checked = await withinDeadline(
				validatePublicHttpsUrl(current, resolve),
			).catch(() => null)
			if (!checked) return { ok: false, error: 'fetch_failed' }
			if (!checked.ok) return { ok: false, error: checked.error }
			let response: Response
			try {
				response = await fetchFn(checked.url, {
					method: 'GET',
					redirect: 'manual',
					signal: controller.signal,
					headers: { Accept: 'text/calendar, text/plain;q=0.8' },
				})
			} catch {
				return { ok: false, error: 'fetch_failed' }
			}
			if (isRedirect(response.status)) {
				await response.body?.cancel().catch(() => {})
				const location = response.headers.get('location')
				if (!location || hop >= maxRedirects) {
					return { ok: false, error: 'fetch_failed' }
				}
				try {
					current = new URL(location, checked.url).toString()
				} catch {
					return { ok: false, error: 'url_not_allowed' }
				}
				continue
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {})
				return { ok: false, error: 'fetch_failed' }
			}
			// Narrow the DNS rebinding window before reading anything.
			const again = await withinDeadline(
				validatePublicHttpsUrl(checked.url, resolve),
			).catch(() => null)
			if (!again?.ok) {
				await response.body?.cancel().catch(() => {})
				return { ok: false, error: 'url_not_allowed' }
			}
			const type = (response.headers.get('content-type') ?? '')
				.split(';')[0]!
				.trim()
				.toLowerCase()
			if (type && !ALLOWED_TYPES.has(type)) {
				await response.body?.cancel().catch(() => {})
				return { ok: false, error: 'invalid_calendar' }
			}
			const declared = Number(response.headers.get('content-length'))
			if (Number.isFinite(declared) && declared > ICAL_MAX_BYTES) {
				await response.body?.cancel().catch(() => {})
				return { ok: false, error: 'too_large' }
			}
			// A body that stalls past the deadline (or breaks off) is a failed read,
			// so the caller marks the source and retries as for any other failure.
			let body: Uint8Array | null
			try {
				body = await withinDeadline(readCapped(response, ICAL_MAX_BYTES))
			} catch {
				await response.body?.cancel().catch(() => {})
				return { ok: false, error: 'fetch_failed' }
			}
			if (!body) return { ok: false, error: 'too_large' }
			const text = new TextDecoder('utf-8', { fatal: false }).decode(body)
			if (!/^﻿?\s*BEGIN:VCALENDAR/iu.test(text)) {
				return { ok: false, error: 'invalid_calendar' }
			}
			return { ok: true, text }
		}
		return { ok: false, error: 'fetch_failed' }
	} finally {
		clearTimeout(timer)
	}
}

async function readCapped(response: Response, max: number) {
	if (!response.body) {
		const buffer = new Uint8Array(await response.arrayBuffer())
		return buffer.byteLength > max ? null : buffer
	}
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			if (!value) continue
			total += value.byteLength
			if (total > max) {
				await reader.cancel().catch(() => {})
				return null
			}
			chunks.push(value)
		}
	} finally {
		reader.releaseLock()
	}
	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.byteLength
	}
	return out
}
