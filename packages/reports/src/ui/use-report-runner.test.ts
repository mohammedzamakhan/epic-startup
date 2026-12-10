import { afterEach, describe, expect, it, vi } from 'vitest'
import { organizationCatalog } from '../catalog.ts'
import { createReportDefinition } from '../dsl.ts'
import { createReportPageFetcher } from './use-report-runner.ts'

const listResult = {
	total: 1,
	segments: [],
	columns: [{ id: 'name', label: 'Name' }],
	rows: [{ name: 'Ada' }],
	refreshedAt: '2026-12-10T00:00:00.000Z',
}

function definition(subject: 'customers' | 'notes') {
	return createReportDefinition({
		subject,
		timeframe: { field: 'createdAt', preset: 'all_time' },
		groupBy: [],
		columns: subject === 'customers' ? ['name'] : ['title'],
		visualization: {
			chartStyle: 'table',
			measure: 'count',
			sortBy: 'none',
			hideCounts: false,
		},
		settings: { title: 'List', notes: '', timezone: 'UTC' },
	})
}

const json = (
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	})

function stubFetch(responses: Array<() => Response>) {
	const calls: Array<{ url: string; body: Record<string, unknown> | null }> = []
	const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		calls.push({
			url,
			body: init?.body
				? (JSON.parse(String(init.body)) as Record<string, unknown>)
				: null,
		})
		const next = responses.shift()
		if (!next) throw new Error(`Unexpected request to ${url}`)
		return next()
	})
	vi.stubGlobal('fetch', fetchMock)
	return calls
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

const regional = () =>
	createReportPageFetcher({
		catalog: organizationCatalog,
		definition: definition('customers'),
		controlPlaneRunUrl: '/org/reports/run',
		tenantTokenUrl: '/org/reports/token',
		tenantApiUrl: 'https://tenant.example',
	})

describe('createReportPageFetcher', () => {
	it('fetches the regional token once and cuts every page at one instant', async () => {
		const calls = stubFetch([
			() => json({ token: 't1' }),
			() => json(listResult),
			() => json(listResult),
		])
		const fetchPage = regional()
		const signal = new AbortController().signal
		await fetchPage({ offset: 0, limit: 2000 }, signal)
		await fetchPage({ offset: 2000, limit: 2000 }, signal)
		expect(calls.map((call) => call.url)).toEqual([
			'/org/reports/token',
			'https://tenant.example/analytics/query',
			'https://tenant.example/analytics/query',
		])
		expect(calls[1]!.body!.page).toEqual({ offset: 0, limit: 2000 })
		expect(calls[2]!.body!.page).toEqual({ offset: 2000, limit: 2000 })
		expect(calls[1]!.body!.asOf).toBeTypeOf('string')
		// Later pages carry the first page's own cut.
		expect(calls[2]!.body!.asOf).toBe(listResult.refreshedAt)
	})

	it('fetches a new token once after a 401', async () => {
		const calls = stubFetch([
			() => json({ token: 't1' }),
			() => json({ error: 'unauthorized' }, 401),
			() => json({ token: 't2' }),
			() => json(listResult),
		])
		await expect(
			regional()({ offset: 0, limit: 10 }, new AbortController().signal),
		).resolves.toMatchObject({ total: 1 })
		expect(calls.map((call) => call.url)).toEqual([
			'/org/reports/token',
			'https://tenant.example/analytics/query',
			'/org/reports/token',
			'https://tenant.example/analytics/query',
		])
	})

	it('tries a rate-limited page again after Retry-After', async () => {
		vi.useFakeTimers()
		stubFetch([
			() => json({ token: 't1' }),
			() => json({ error: 'rate_limited' }, 429, { 'Retry-After': '2' }),
			() => json(listResult),
		])
		const pending = regional()(
			{ offset: 0, limit: 10 },
			new AbortController().signal,
		)
		await vi.advanceTimersByTimeAsync(2000)
		await expect(pending).resolves.toMatchObject({ total: 1 })
	})

	it('reports a refused page with its message', async () => {
		stubFetch([
			() => json({ token: 't1' }),
			() => json({ error: 'invalid_definition', message: 'Bad page' }, 400),
		])
		await expect(
			regional()({ offset: 0, limit: 10 }, new AbortController().signal),
		).rejects.toThrow('Bad page')
	})

	it('sends the page and the cut instant to the App for its own subjects', async () => {
		const calls = stubFetch([() => json(listResult)])
		await createReportPageFetcher({
			catalog: organizationCatalog,
			definition: definition('notes'),
			controlPlaneRunUrl: '/org/reports/run',
		})({ offset: 0, limit: 10 }, new AbortController().signal)
		expect(calls[0]!.url).toBe('/org/reports/run')
		expect(calls[0]!.body).toMatchObject({ page: { offset: 0, limit: 10 } })
		expect(calls[0]!.body!.asOf).toBeTypeOf('string')
	})

	it('cuts later pages at the instant the first page was cut', async () => {
		const calls = stubFetch([
			() => json({ token: 't1' }),
			() => json({ ...listResult, refreshedAt: '2026-12-10T08:00:00.000Z' }),
			() => json(listResult),
		])
		const fetchPage = regional()
		const signal = new AbortController().signal
		await fetchPage({ offset: 0, limit: 10 }, signal)
		await fetchPage({ offset: 10, limit: 10 }, signal)
		expect(calls[2]!.body!.asOf).toBe('2026-12-10T08:00:00.000Z')
	})

	it('fetches a new token when a retried page meets an expired one', async () => {
		vi.useFakeTimers()
		const calls = stubFetch([
			() => json({ token: 't1' }),
			() => json({ error: 'unavailable' }, 503, { 'Retry-After': '1' }),
			() => json({ error: 'unauthorized' }, 401),
			() => json({ token: 't2' }),
			() => json(listResult),
		])
		const pending = regional()(
			{ offset: 0, limit: 10 },
			new AbortController().signal,
		)
		await vi.advanceTimersByTimeAsync(1000)
		await expect(pending).resolves.toMatchObject({ total: 1 })
		expect(calls.filter((call) => call.url.endsWith('/token'))).toHaveLength(2)
	})

	it('stops on a second 401', async () => {
		stubFetch([
			() => json({ token: 't1' }),
			() => json({ message: 'Expired' }, 401),
			() => json({ token: 't2' }),
			() => json({ message: 'Still refused' }, 401),
		])
		await expect(
			regional()({ offset: 0, limit: 10 }, new AbortController().signal),
		).rejects.toThrow('Still refused')
	})

	it('keeps every retry after refreshing the token', async () => {
		vi.useFakeTimers()
		stubFetch([
			() => json({ token: 't1' }),
			() => json({ error: 'unauthorized' }, 401),
			() => json({ token: 't2' }),
			() => json({ error: 'unavailable' }, 503, { 'Retry-After': '1' }),
			() => json({ error: 'unavailable' }, 503, { 'Retry-After': '1' }),
			() => json(listResult),
		])
		const pending = regional()(
			{ offset: 0, limit: 10 },
			new AbortController().signal,
		)
		await vi.advanceTimersByTimeAsync(2000)
		await expect(pending).resolves.toMatchObject({ total: 1 })
	})
})
