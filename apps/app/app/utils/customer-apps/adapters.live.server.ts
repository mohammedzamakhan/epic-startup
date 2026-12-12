import {
	appStoreLinkId,
	type CustomerAppStore,
} from '@repo/common/customer-app'
import { readLiveEnv } from '#app/utils/env.server.ts'
import {
	type BuildAdapter,
	type BuildRequest,
	type BuildStart,
	type StoreAdapter,
	type StoreLookup,
	type StoreReview,
	type StoreSnapshot,
	StoreUnreachableError,
} from './adapters.server.ts'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * The default transport. Workers' `fetch` rejects any receiver but the global
 * scope, so it is never stored and called as a method of the adapter.
 */
const globalFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

const TIMEOUT_MS = 8_000

export type WorkflowOptions = {
	repo: string
	workflow: string
	ref: string
	token: string
}

/**
 * A started build is a recorded job plus status callbacks. With no pipeline
 * configured the job stays `queued` (recorded) and whatever runner picks it
 * up reports through the build callback. With a GitHub Actions workflow
 * configured (`CUSTOMER_APP_BUILD_REPO`, `_WORKFLOW`, `_TOKEN`) the build is
 * dispatched too. No store submission happens here either way.
 */
export class WorkflowBuildAdapter implements BuildAdapter {
	readonly name: string
	private readonly options: WorkflowOptions | null
	private readonly fetchImpl: FetchLike

	constructor(
		options: WorkflowOptions | null,
		fetchImpl: FetchLike = globalFetch,
	) {
		this.options = options
		this.fetchImpl = fetchImpl
		this.name = options ? 'github-workflow' : 'recorded'
	}

	async start(request: BuildRequest): Promise<BuildStart> {
		if (!this.options) {
			return { dispatched: false, externalBuildId: null, logUrl: null }
		}
		const { repo, workflow, ref, token } = this.options
		let response: Response
		try {
			response = await this.fetchImpl(
				`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: 'application/vnd.github+json',
						'Content-Type': 'application/json',
						'X-GitHub-Api-Version': '2022-11-28',
					},
					body: JSON.stringify({
						ref,
						inputs: {
							tenant: request.slug,
							release: request.release,
							platform: request.platform,
							build_id: request.buildId,
							config_url: request.configUrl,
							callback_url: request.callbackUrl,
							callback_token: request.callbackAuthorization?.replace(
								/^Bearer\s+/i,
								'',
							),
						},
					}),
					redirect: 'manual',
					signal: AbortSignal.timeout(TIMEOUT_MS),
				},
			)
		} catch {
			throw new Error('pipeline_unreachable')
		}
		if (response.status !== 204) {
			throw new Error(`dispatch_${response.status}`)
		}
		return {
			dispatched: true,
			externalBuildId: null,
			logUrl: `https://github.com/${repo}/actions/workflows/${encodeURIComponent(workflow)}`,
		}
	}
}

export function liveBuildAdapter(): BuildAdapter {
	const repo = readLiveEnv('CUSTOMER_APP_BUILD_REPO')
	const workflow = readLiveEnv('CUSTOMER_APP_BUILD_WORKFLOW')
	const token = readLiveEnv('CUSTOMER_APP_BUILD_TOKEN')
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !workflow || !token) {
		return new WorkflowBuildAdapter(null)
	}
	return new WorkflowBuildAdapter({
		repo,
		workflow,
		token,
		ref: readLiveEnv('CUSTOMER_APP_BUILD_REF') || 'main',
	})
}

function toRatingX100(value: unknown): number | null {
	return typeof value === 'number' && value > 0 && value <= 5
		? Math.round(value * 100)
		: null
}

const empty = (
	store: CustomerAppStore,
	status: StoreSnapshot['status'],
): StoreSnapshot => ({
	store,
	status,
	version: null,
	ratingX100: null,
	ratingCount: 0,
	reviews: [],
})

/**
 * Public store data, no credentials: Apple's lookup (status, version, rating,
 * number of ratings) and its customer reviews feed, and Google Play's public
 * listing page (live or removed). Play's version, rating and reviews need the
 * Play Developer API, so they stay empty. A store that cannot answer, or
 * answers something we cannot read (a consent page, say), throws
 * `StoreUnreachableError` and the caller keeps the last known state.
 */
export class PublicStoreAdapter implements StoreAdapter {
	readonly name = 'public'
	private readonly fetchImpl: FetchLike

	constructor(fetchImpl: FetchLike = globalFetch) {
		this.fetchImpl = fetchImpl
	}

	async fetch(
		app: StoreLookup,
		store: CustomerAppStore,
	): Promise<StoreSnapshot> {
		return store === 'app_store' ? this.apple(app) : this.play(app)
	}

	private async request(url: string, accept: string): Promise<Response> {
		try {
			return await this.fetchImpl(url, {
				headers: { Accept: accept },
				redirect: 'follow',
				signal: AbortSignal.timeout(TIMEOUT_MS),
			})
		} catch {
			throw new StoreUnreachableError('unreachable')
		}
	}

	private async json(url: string): Promise<unknown> {
		const response = await this.request(url, 'application/json')
		if (!response.ok) throw new StoreUnreachableError('unreachable')
		try {
			return await response.json()
		} catch {
			throw new StoreUnreachableError('bad_response')
		}
	}

	private async apple(app: StoreLookup): Promise<StoreSnapshot> {
		const lookup = (await this.json(
			`https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(app.iosBundleId)}&country=${app.country}`,
		)) as {
			results?: Array<{
				trackId?: unknown
				bundleId?: unknown
				version?: unknown
				averageUserRating?: unknown
				userRatingCount?: unknown
			}>
		} | null
		// Every row must be a result with a bundle id; anything else is a
		// response we cannot read, not proof the app is missing.
		if (
			!lookup ||
			!Array.isArray(lookup.results) ||
			!lookup.results.every(
				(row: unknown) =>
					typeof row === 'object' &&
					row !== null &&
					typeof (row as { bundleId?: unknown }).bundleId === 'string',
			)
		) {
			throw new StoreUnreachableError('bad_response')
		}
		const hit = lookup.results.find((row) => row.bundleId === app.iosBundleId)
		// Not listed in this country's catalog: keep the last known state.
		if (!hit) throw new StoreUnreachableError('not_found')
		// The saved link must be this app's listing: a link to another app
		// never makes this one live (the website would open the wrong app).
		// A link without the numeric id cannot be matched, so it proves nothing.
		const link = app.storeUrls.app_store
		if (link !== undefined && appStoreLinkId(link) !== hit.trackId) {
			throw new StoreUnreachableError('not_found')
		}
		let reviews: StoreReview[] = []
		if (typeof hit.trackId === 'number' && Number.isInteger(hit.trackId)) {
			try {
				reviews = parseAppleReviews(
					await this.json(
						`https://itunes.apple.com/${app.country}/rss/customerreviews/id=${hit.trackId}/sortBy=mostRecent/json`,
					),
				)
			} catch {
				// Reviews are a nice to have; the rest of the snapshot still counts.
			}
		}
		const count = Number(hit.userRatingCount ?? 0)
		return {
			store: 'app_store',
			status: 'live',
			version:
				typeof hit.version === 'string' ? hit.version.slice(0, 40) : null,
			ratingX100: toRatingX100(hit.averageUserRating),
			ratingCount: Number.isInteger(count) && count > 0 ? count : 0,
			reviews,
		}
	}

	private async play(app: StoreLookup): Promise<StoreSnapshot> {
		// The saved link must be this package's listing, as for the App Store:
		// a link to another package never makes this one live.
		const link = app.storeUrls.play_store
		if (link !== undefined && playLinkPackage(link) !== app.androidPackage) {
			throw new StoreUnreachableError('not_found')
		}
		const response = await this.request(
			`https://play.google.com/store/apps/details?id=${encodeURIComponent(app.androidPackage)}&gl=${app.country.toUpperCase()}&hl=en`,
			'text/html',
		)
		// Not listed for this country: keep the last known state.
		if (response.status === 404) throw new StoreUnreachableError('not_found')
		if (!response.ok) throw new StoreUnreachableError('unreachable')
		const html = await response.text().catch(() => '')
		// Only the listing itself names the package in its canonical link. A
		// consent, "not available" or suggestion page may mention the package
		// elsewhere: we cannot tell, and the last known state stays.
		if (!isPlayListing(html, app.androidPackage)) {
			throw new StoreUnreachableError('bad_response')
		}
		return empty('play_store', 'live')
	}
}

/** The package a saved Play link opens (`?id=`), or null. */
function playLinkPackage(link: string): string | null {
	try {
		return new URL(link).searchParams.get('id')
	} catch {
		return null
	}
}

/**
 * The value of one attribute in a tag's source (`<link ... >`), quoted with
 * either quote or unquoted. A plain scan, no pattern matching.
 */
function attribute(tag: string, name: string): string | null {
	const lower = tag.toLowerCase()
	let from = 0
	while (from < lower.length) {
		const at = lower.indexOf(name, from)
		if (at < 0) return null
		from = at + name.length
		const before = lower[at - 1]
		if (
			before !== ' ' &&
			before !== '\t' &&
			before !== '\n' &&
			before !== '\r'
		) {
			continue
		}
		let index = at + name.length
		while (lower[index] === ' ') index += 1
		if (lower[index] !== '=') continue
		index += 1
		while (lower[index] === ' ') index += 1
		const quote = tag[index]
		if (quote === '"' || quote === "'") {
			const close = tag.indexOf(quote, index + 1)
			return close < 0 ? null : tag.slice(index + 1, close)
		}
		let stop = index
		while (stop < tag.length && !' \t\n\r/>'.includes(tag[stop]!)) stop += 1
		return tag.slice(index, stop)
	}
	return null
}

/**
 * The page is the package's own Play listing: its `<link rel="canonical">`
 * href is `https://play.google.com/store/apps/details?id=<package>`. Search,
 * suggestion and "not available" pages may mention or link the package, but
 * their canonical link is another page.
 */
export function isPlayListing(html: string, androidPackage: string): boolean {
	const lower = html.toLowerCase()
	let from = 0
	while (from < lower.length) {
		const start = lower.indexOf('<link', from)
		if (start < 0) return false
		const end = lower.indexOf('>', start)
		if (end < 0) return false
		from = end + 1
		const tag = html.slice(start, end)
		const rel = (attribute(tag, 'rel') ?? '').toLowerCase().split(' ')
		if (!rel.includes('canonical')) continue
		const href = attribute(tag, 'href')
		if (!href) return false
		let url: URL
		try {
			url = new URL(href.replaceAll('&amp;', '&'))
		} catch {
			return false
		}
		return (
			url.protocol === 'https:' &&
			url.hostname === 'play.google.com' &&
			url.pathname === '/store/apps/details' &&
			url.searchParams.get('id') === androidPackage
		)
	}
	return false
}

/** Apple's customer reviews feed. Entries that are not a rated review are skipped. */
export function parseAppleReviews(feed: unknown): StoreReview[] {
	const entries = (feed as { feed?: { entry?: unknown } } | null)?.feed?.entry
	if (!Array.isArray(entries)) return []
	const reviews: StoreReview[] = []
	for (const entry of entries) {
		const e = (entry ?? {}) as Record<string, { label?: unknown } | undefined>
		const rating = Number(e['im:rating']?.label)
		const id = e.id?.label
		const body = e.content?.label
		if (
			!Number.isInteger(rating) ||
			rating < 1 ||
			rating > 5 ||
			typeof id !== 'string' ||
			!id ||
			typeof body !== 'string'
		) {
			continue
		}
		const at = Date.parse(String(e.updated?.label ?? ''))
		// Without its own date a review would sort as the newest: skip it.
		if (!Number.isFinite(at)) continue
		const title = e.title?.label
		const version = e['im:version']?.label
		reviews.push({
			externalId: id.slice(0, 200),
			rating,
			title: typeof title === 'string' ? title.slice(0, 200) : null,
			body: body.slice(0, 4_000),
			appVersion: typeof version === 'string' ? version.slice(0, 40) : null,
			reviewedAt: at,
		})
		if (reviews.length >= 50) break
	}
	return reviews
}
