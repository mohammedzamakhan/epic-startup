import { describe, expect, it } from 'vitest'
import {
	parseAppleReviews,
	PublicStoreAdapter,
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
			'<html><link rel="canonical" href="https://play.google.com/store/apps/details?id=com.acme.app.other"></html>',
		]) {
			const adapter = new PublicStoreAdapter(async () => new Response(html))
			await expect(adapter.fetch(lookup, 'play_store')).rejects.toMatchObject({
				code: 'bad_response',
			})
		}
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
					},
				],
			},
		})
		expect(reviews).toHaveLength(1)
		expect(reviews[0]!.body).toHaveLength(4_000)
		expect(parseAppleReviews('nonsense')).toEqual([])
	})
})
