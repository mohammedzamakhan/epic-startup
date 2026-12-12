import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	parseAppleReviews,
	PublicStoreAdapter,
	WorkflowBuildAdapter,
} from './adapters.live.server.ts'
import { StoreUnreachableError } from './adapters.server.ts'

/** No network: every adapter gets an injected fetch. */
const lookup = {
	iosBundleId: 'com.acme.app',
	androidPackage: 'com.acme.app',
	storeUrls: {},
	country: 'us' as const,
}

/** A Play listing names its package in the canonical link. */
const LISTING =
	'<html><head><link rel="canonical" href="https://play.google.com/store/apps/details?id=com.acme.app&amp;hl=en"></head></html>'

function routed(routes: Record<string, () => Response>) {
	const seen: string[] = []
	const fetchImpl = async (url: string) => {
		seen.push(url)
		const key = Object.keys(routes).find((prefix) => url.startsWith(prefix))
		if (!key) throw new Error(`unexpected request ${url}`)
		return routes[key]!()
	}
	return { fetchImpl, seen }
}

describe('PublicStoreAdapter, App Store', () => {
	it('reads status, version, rating and reviews from Apple’s public lookup', async () => {
		const { fetchImpl, seen } = routed({
			'https://itunes.apple.com/lookup': () =>
				Response.json({
					resultCount: 1,
					results: [
						{
							trackId: 42,
							bundleId: 'com.acme.app',
							version: '3.2.1',
							averageUserRating: 4.46,
							userRatingCount: 88,
						},
					],
				}),
			'https://itunes.apple.com/us/rss/customerreviews/id=42/': () =>
				Response.json({
					feed: {
						entry: [
							{ 'im:name': { label: 'The app itself' } },
							{
								id: { label: 'rev-1' },
								'im:rating': { label: '4' },
								title: { label: 'Nice' },
								content: { label: 'Fast and simple.' },
								'im:version': { label: '3.2.1' },
								updated: { label: '2026-01-02T10:00:00-07:00' },
							},
						],
					},
				}),
		})
		const snapshot = await new PublicStoreAdapter(fetchImpl).fetch(
			lookup,
			'app_store',
		)
		expect(snapshot).toMatchObject({
			status: 'live',
			version: '3.2.1',
			ratingX100: 446,
			ratingCount: 88,
		})
		expect(snapshot.reviews).toEqual([
			expect.objectContaining({ externalId: 'rev-1', rating: 4 }),
		])
		expect(seen[0]).toBe(
			'https://itunes.apple.com/lookup?bundleId=com.acme.app&country=us',
		)
	})

	it('asks the store country of the organization’s region (sa for KSA)', async () => {
		const { fetchImpl, seen } = routed({
			'https://itunes.apple.com/lookup': () =>
				Response.json({
					results: [{ trackId: 7, bundleId: 'com.acme.app' }],
				}),
			'https://itunes.apple.com/sa/rss/customerreviews/id=7/': () =>
				Response.json({ feed: { entry: [] } }),
			'https://play.google.com/store/apps/details': () => new Response(LISTING),
		})
		const adapter = new PublicStoreAdapter(fetchImpl)
		const saudi = { ...lookup, country: 'sa' as const }
		expect((await adapter.fetch(saudi, 'app_store')).status).toBe('live')
		expect((await adapter.fetch(saudi, 'play_store')).status).toBe('live')
		expect(seen).toEqual([
			'https://itunes.apple.com/lookup?bundleId=com.acme.app&country=sa',
			'https://itunes.apple.com/sa/rss/customerreviews/id=7/sortBy=mostRecent/json',
			'https://play.google.com/store/apps/details?id=com.acme.app&gl=SA&hl=en',
		])
	})

	it('never says removed on a miss: "not_found" keeps the last known state', async () => {
		const { fetchImpl } = routed({
			'https://itunes.apple.com/lookup': () =>
				Response.json({ resultCount: 0, results: [] }),
		})
		const adapter = new PublicStoreAdapter(fetchImpl)
		await expect(
			adapter.fetch(
				{ ...lookup, storeUrls: { app_store: 'https://apps.apple.com/x' } },
				'app_store',
			),
		).rejects.toMatchObject({ code: 'not_found' })
		await expect(adapter.fetch(lookup, 'app_store')).rejects.toMatchObject({
			code: 'not_found',
		})
	})

	it('a saved App Store link for another app is not proof the app is live', async () => {
		const routes = {
			'https://itunes.apple.com/lookup': () =>
				Response.json({
					results: [{ trackId: 42, bundleId: 'com.acme.app', version: '1.0' }],
				}),
			'https://itunes.apple.com/us/rss/customerreviews/id=42/': () =>
				Response.json({ feed: { entry: [] } }),
		}
		const other = new PublicStoreAdapter(routed(routes).fetchImpl)
		await expect(
			other.fetch(
				{
					...lookup,
					storeUrls: { app_store: 'https://apps.apple.com/us/app/other/id999' },
				},
				'app_store',
			),
		).rejects.toMatchObject({ code: 'not_found' })
		// A stored link without the numeric id (saved before ids were
		// required) cannot be matched, so it never proves the app live.
		for (const link of [
			'https://apps.apple.com/us/app/acme',
			'https://apps.apple.com/us/developer/acme',
		]) {
			const unverifiable = new PublicStoreAdapter(routed(routes).fetchImpl)
			await expect(
				unverifiable.fetch(
					{ ...lookup, storeUrls: { app_store: link } },
					'app_store',
				),
			).rejects.toMatchObject({ code: 'not_found' })
		}
		const same = new PublicStoreAdapter(routed(routes).fetchImpl)
		for (const link of [
			'https://apps.apple.com/us/app/acme/id42',
			'https://apps.apple.com/app/id42?mt=8',
		]) {
			expect(
				(
					await same.fetch(
						{ ...lookup, storeUrls: { app_store: link } },
						'app_store',
					)
				).status,
			).toBe('live')
		}
	})

	it('a malformed result row is a bad response, not a miss', async () => {
		for (const results of [[null], ['x'], [{ bundleId: 42 }]]) {
			const adapter = new PublicStoreAdapter(async () =>
				Response.json({ results }),
			)
			await expect(adapter.fetch(lookup, 'app_store')).rejects.toMatchObject({
				code: 'bad_response',
			})
		}
	})

	it('throws "unreachable" on a network error or a server error', async () => {
		const down = new PublicStoreAdapter(async () => {
			throw new TypeError('fetch failed')
		})
		await expect(down.fetch(lookup, 'app_store')).rejects.toBeInstanceOf(
			StoreUnreachableError,
		)
		const failing = new PublicStoreAdapter(
			async () => new Response('oops', { status: 503 }),
		)
		await expect(failing.fetch(lookup, 'app_store')).rejects.toMatchObject({
			code: 'unreachable',
		})
	})
})

describe('PublicStoreAdapter, Google Play', () => {
	it('reads the canonical href whatever the attribute order or quoting', async () => {
		for (const html of [
			"<link href='https://play.google.com/store/apps/details?id=com.acme.app&amp;hl=en_US' rel='canonical'/>",
			'<LINK REL="canonical" HREF="https://play.google.com/store/apps/details?id=com.acme.app">',
		]) {
			const adapter = new PublicStoreAdapter(async () => new Response(html))
			expect((await adapter.fetch(lookup, 'play_store')).status).toBe('live')
		}
	})

	it('is live when the listing page names the package', async () => {
		const adapter = new PublicStoreAdapter(
			async () =>
				new Response(LISTING, {
					headers: { 'Content-Type': 'text/html' },
				}),
		)
		expect((await adapter.fetch(lookup, 'play_store')).status).toBe('live')
	})

	it('a page that only mentions the package (a suggestion or "not available" page) is not live', async () => {
		for (const html of [
			'<html>Similar apps: com.acme.app</html>',
			// A canonical tag for another page plus a details link elsewhere.
			'<html><link rel="canonical" href="https://play.google.com/store/search?q=acme"><a href="/store/apps/details?id=com.acme.app">Acme</a></html>',
			'<html><link rel="alternate" href="https://play.google.com/store/apps/details?id=com.acme.app"></html>',
			'<html><link rel="canonical" href="https://evil.example/store/apps/details?id=com.acme.app"></html>',
			'<html><link rel="canonical" href="https://play.google.com/store/apps/details?id=com.acme.app.other"></html>',
		]) {
			const adapter = new PublicStoreAdapter(async () => new Response(html))
			await expect(adapter.fetch(lookup, 'play_store')).rejects.toMatchObject({
				code: 'bad_response',
			})
		}
	})

	it('a saved Play link for another package is not proof the app is live', async () => {
		const adapter = new PublicStoreAdapter(async () => new Response(LISTING))
		await expect(
			adapter.fetch(
				{
					...lookup,
					storeUrls: {
						play_store:
							'https://play.google.com/store/apps/details?id=com.acme.old',
					},
				},
				'play_store',
			),
		).rejects.toMatchObject({ code: 'not_found' })
		expect(
			(
				await adapter.fetch(
					{
						...lookup,
						storeUrls: {
							play_store:
								'https://play.google.com/store/apps/details?id=com.acme.app&hl=en',
						},
					},
					'play_store',
				)
			).status,
		).toBe('live')
	})

	it('cannot tell from a page without the package id (a consent page): last state stays', async () => {
		const adapter = new PublicStoreAdapter(
			async () => new Response('<html>Before you continue</html>'),
		)
		await expect(adapter.fetch(lookup, 'play_store')).rejects.toMatchObject({
			code: 'bad_response',
		})
	})

	it('never says removed on 404: "not_found" keeps the last known state', async () => {
		const adapter = new PublicStoreAdapter(
			async () => new Response('', { status: 404 }),
		)
		await expect(
			adapter.fetch(
				{
					...lookup,
					storeUrls: {
						play_store:
							'https://play.google.com/store/apps/details?id=com.acme.app',
					},
				},
				'play_store',
			),
		).rejects.toMatchObject({ code: 'not_found' })
	})
})

describe('parseAppleReviews', () => {
	it('skips anything that is not a rated review and caps lengths', () => {
		const reviews = parseAppleReviews({
			feed: {
				entry: [
					null,
					{
						id: { label: 'x' },
						'im:rating': { label: '9' },
						content: { label: 'a' },
					},
					{
						id: { label: 'ok' },
						'im:rating': { label: '1' },
						content: { label: 'b'.repeat(5_000) },
						updated: { label: '2026-01-02T10:00:00-07:00' },
					},
					// No usable date: it would sort as the newest review.
					{
						id: { label: 'undated' },
						'im:rating': { label: '3' },
						content: { label: 'c' },
					},
					{
						id: { label: 'bad-date' },
						'im:rating': { label: '3' },
						content: { label: 'd' },
						updated: { label: 'yesterday' },
					},
				],
			},
		})
		expect(reviews).toHaveLength(1)
		expect(reviews[0]!.externalId).toBe('ok')
		expect(reviews[0]!.body).toHaveLength(4_000)
		expect(parseAppleReviews('nonsense')).toEqual([])
	})
})

describe('the default transport', () => {
	afterEach(() => vi.unstubAllGlobals())

	it('calls the global fetch without the adapter as its receiver (Workers rejects that)', async () => {
		const calls: string[] = []
		// Like workerd: `fetch` refuses any receiver but the global scope.
		vi.stubGlobal('fetch', function (this: unknown, input: string) {
			if (this !== undefined && this !== globalThis) {
				throw new TypeError('Illegal invocation')
			}
			calls.push(String(input))
			return Promise.resolve(new Response(LISTING))
		})
		expect(
			(await new PublicStoreAdapter().fetch(lookup, 'play_store')).status,
		).toBe('live')
		const build = new WorkflowBuildAdapter({
			repo: 'acme/apps',
			workflow: 'build.yml',
			token: 'token',
			ref: 'main',
		})
		await build
			.start({
				slug: 'acme',
				release: '1.0.0-1',
				platform: 'ios',
				buildId: 'build_1',
				configUrl: 'https://app.example/config',
				callbackUrl: 'https://app.example/cb',
			} as never)
			.catch(() => null)
		expect(
			calls.some((url) => new URL(url).hostname === 'api.github.com'),
		).toBe(true)
	})
})
