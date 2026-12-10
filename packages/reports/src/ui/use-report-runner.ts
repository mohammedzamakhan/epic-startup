import { useEffect, useState } from 'react'
import { type ReportCatalog, getSubject } from '../catalog.ts'
import {
	type ReportDefinition,
	type ReportResult,
	type ReportRunError,
} from '../dsl.ts'
import {
	type ReportListPage,
	isReportRunError,
	validateReportDefinition,
} from '../engine.ts'

/** The viewer's own IANA zone, which a report set to "user timezone" follows. */
function viewerTimeZone() {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone
	} catch {
		return undefined
	}
}

async function readJson(response: Response) {
	return (await response.json().catch(() => ({}))) as Record<string, unknown>
}

/**
 * A 401 or 403 as the `unauthorized` run error, so callers can tell a
 * refusal from other failures even when its body is plain text.
 */
function refusalError(
	response: Response,
	message: string,
): ReportRunError | null {
	return response.status === 401 || response.status === 403
		? { error: 'unauthorized', message }
		: null
}

export function useReportRunner(options: {
	catalog: ReportCatalog
	definition: ReportDefinition
	controlPlaneRunUrl: string
	tenantTokenUrl?: string | null
	tenantApiUrl?: string | null
}) {
	const [result, setResult] = useState<ReportResult | null>(null)
	const [error, setError] = useState<ReportRunError | string | null>(null)
	const [loading, setLoading] = useState(false)
	const [updatedAt, setUpdatedAt] = useState<Date | null>(null)

	useEffect(() => {
		const subject = getSubject(options.catalog, options.definition.subject)
		const validation = validateReportDefinition(
			options.catalog,
			options.definition,
		)
		if (validation) {
			setResult(null)
			setError(validation)
			setLoading(false)
			return
		}

		const controller = new AbortController()
		setLoading(true)
		setError(null)
		const timer = window.setTimeout(() => {
			void (async () => {
				try {
					let response: Response
					if (subject?.source === 'tenant-api') {
						if (!options.tenantTokenUrl || !options.tenantApiUrl) {
							throw new Error('Regional analytics requires a tenant API URL.')
						}
						const tokenResponse = await fetch(options.tenantTokenUrl, {
							signal: controller.signal,
						})
						const tokenPayload = await readJson(tokenResponse)
						if (!tokenResponse.ok || typeof tokenPayload.token !== 'string') {
							const message =
								typeof tokenPayload.message === 'string'
									? tokenPayload.message
									: 'Could not authorize regional analytics.'
							const refusal = refusalError(tokenResponse, message)
							if (refusal) {
								setError(refusal)
								setResult(null)
								return
							}
							throw new Error(message)
						}
						response = await fetch(`${options.tenantApiUrl}/analytics/query`, {
							method: 'POST',
							headers: {
								Authorization: `Bearer ${tokenPayload.token}`,
								'Content-Type': 'application/json',
							},
							body: JSON.stringify({
								definition: options.definition,
								timeZone: viewerTimeZone(),
							}),
							signal: controller.signal,
						})
					} else {
						response = await fetch(options.controlPlaneRunUrl, {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({
								definition: options.definition,
								timeZone: viewerTimeZone(),
							}),
							signal: controller.signal,
						})
					}

					const payload = await readJson(response)
					if (!response.ok) {
						const message =
							typeof payload.message === 'string'
								? payload.message
								: 'Failed to run report.'
						const runError = payload as ReportRunError
						const failure =
							runError.error && runError.message
								? runError
								: refusalError(response, message)
						if (failure) {
							setError(failure)
							setResult(null)
							return
						}
						throw new Error(message)
					}
					if (isReportRunError(payload as ReportResult | ReportRunError)) {
						setError(payload as ReportRunError)
						setResult(null)
						return
					}
					setError(null)
					setResult(payload as ReportResult)
					setUpdatedAt(new Date())
				} catch (caught) {
					if (controller.signal.aborted) return
					setResult(null)
					setError(
						caught instanceof Error ? caught.message : 'Failed to run report.',
					)
				} finally {
					if (!controller.signal.aborted) setLoading(false)
				}
			})()
		}, 250)

		return () => {
			controller.abort()
			window.clearTimeout(timer)
		}
	}, [
		options.catalog,
		options.controlPlaneRunUrl,
		options.definition,
		options.tenantApiUrl,
		options.tenantTokenUrl,
	])

	return { result, error, loading, updatedAt }
}

/** Tries per page; a 429 or a 5xx is tried again after a pause. */
const PAGE_ATTEMPTS = 3
const RETRY_WAIT_MAX_MS = 10_000

function waitFor(ms: number, signal: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason)
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

/** How long to wait before trying a refused page again. */
function retryDelayMs(response: Response, attempt: number) {
	const header = Number(response.headers.get('Retry-After'))
	const seconds = Number.isFinite(header) && header > 0 ? header : attempt
	return Math.min(seconds * 1000, RETRY_WAIT_MAX_MS)
}

/**
 * Reads a list report one page at a time, for an export larger than the list
 * view. The regional token is fetched once (again after a 401). Every page is
 * cut at the instant the export started (`asOf`), on both endpoints, so
 * relative timeframes and rows added meanwhile do not move rows between pages.
 * A 429 or a 5xx is tried again after a short pause.
 */
export function createReportPageFetcher(options: {
	catalog: ReportCatalog
	definition: ReportDefinition
	controlPlaneRunUrl: string
	tenantTokenUrl?: string | null
	tenantApiUrl?: string | null
}) {
	const subject = getSubject(options.catalog, options.definition.subject)
	const regional = subject?.source === 'tenant-api'
	// The browser's clock starts it; the first page's `refreshedAt` (the
	// server's own cut, which replaces an instant ahead of its clock) then
	// holds it for every later page.
	let asOf = new Date().toISOString()
	let asOfPinned = false
	let token: string | null = null

	async function regionalToken(signal: AbortSignal) {
		if (token) return token
		if (!options.tenantTokenUrl) {
			throw new Error('Regional analytics requires a tenant API URL.')
		}
		const response = await fetch(options.tenantTokenUrl, { signal })
		const payload = await readJson(response)
		if (!response.ok || typeof payload.token !== 'string') {
			throw new Error(
				typeof payload.message === 'string'
					? payload.message
					: 'Could not authorize regional analytics.',
			)
		}
		token = payload.token
		return token
	}

	async function request(
		page: ReportListPage,
		signal: AbortSignal,
	): Promise<Response> {
		const body = {
			definition: options.definition,
			timeZone: viewerTimeZone(),
			page,
			asOf,
		}
		if (!regional) {
			return fetch(options.controlPlaneRunUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal,
			})
		}
		if (!options.tenantApiUrl) {
			throw new Error('Regional analytics requires a tenant API URL.')
		}
		return fetch(`${options.tenantApiUrl}/analytics/query`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${await regionalToken(signal)}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(body),
			signal,
		})
	}

	return async function fetchListPage(
		page: ReportListPage,
		signal: AbortSignal,
	): Promise<ReportResult> {
		let refreshedToken = false
		// Counts only 429 and 5xx answers; the one token refresh is extra.
		let attempts = 1
		let response: Response
		for (;;) {
			response = await request(page, signal)
			// A token can expire on any attempt, a retry's included: fetch a
			// new one once, and stop on a second 401.
			if (regional && response.status === 401 && !refreshedToken) {
				refreshedToken = true
				token = null
				continue
			}
			if (
				(response.status === 429 || response.status >= 500) &&
				attempts < PAGE_ATTEMPTS
			) {
				await waitFor(retryDelayMs(response, attempts), signal)
				attempts += 1
				continue
			}
			break
		}
		const payload = await readJson(response)
		if (
			!response.ok ||
			isReportRunError(payload as ReportResult | ReportRunError)
		) {
			throw new Error(
				typeof payload.message === 'string'
					? payload.message
					: 'Failed to run report.',
			)
		}
		const result = payload as ReportResult
		if (!asOfPinned && typeof result.refreshedAt === 'string') {
			asOf = result.refreshedAt
			asOfPinned = true
		}
		return result
	}
}
