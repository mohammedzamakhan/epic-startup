/**
 * Website, SEO, Keywords (flag `seo.rank_tracking`): up to ten keywords per
 * organization, one primary, each optionally linked to the page that should
 * rank for it, the search center checks run from, and the weekly local rank
 * checks with their history. 404 while the flag is off. Read with
 * `read:website:any`, change with `update:website:any`.
 */
import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { getUserId, requireUserId } from '@repo/auth'
import {
	BUSINESS_NAME_MAX_LENGTH,
	KEYWORD_MAX_LENGTH,
	KEYWORD_MIN_LENGTH,
	MAX_KEYWORDS_PER_ORGANIZATION,
	RANK_DEPTH,
} from '@repo/common/seo-keywords'
import { and, db, eq, WebsitePage } from '@repo/database'
import { cn } from '@repo/ui'
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@repo/ui/alert-dialog'
import { Badge } from '@repo/ui/badge'
import { Button } from '@repo/ui/button'
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@repo/ui/card'
import { Input } from '@repo/ui/input'
import { Label } from '@repo/ui/label'
import { PageHeader } from '@repo/ui/page-header'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@repo/ui/select'
import { Spinner } from '@repo/ui/spinner'
import { useEffect, useState } from 'react'
import {
	type ActionFunctionArgs,
	Link,
	type LoaderFunctionArgs,
	useFetcher,
	useLoaderData,
} from 'react-router'
import { z } from 'zod'
import { requireUserOrganization } from '#app/utils/organization/loader.server.ts'
import {
	ORG_PERMISSIONS,
	requireUserWithOrganizationPermission,
} from '#app/utils/organization/permissions.server.ts'
import {
	addKeyword,
	isRankTrackingEnabled,
	loadKeywordScreen,
	removeKeyword,
	saveSearchCenter,
	setKeywordPage,
	setPrimaryKeyword,
} from '#app/utils/seo/rank-tracking.server.ts'

async function requireKeywordsAccess(
	request: Request,
	orgSlug: string | undefined,
	permission: 'read' | 'update',
) {
	if (permission === 'read') {
		await requireUserId(request)
	} else {
		// Signed out: 401, never the login redirect (fetchers read the status).
		const userId = await getUserId(request).catch((thrown: unknown) => {
			// An expired session answers with a login redirect that clears the
			// cookie: keep the clearing, answer 401.
			if (
				thrown instanceof Response &&
				thrown.status >= 300 &&
				thrown.status < 400
			) {
				const cookie = thrown.headers.get('set-cookie')
				throw new Response('Unauthorized', {
					status: 401,
					headers: cookie ? { 'set-cookie': cookie } : undefined,
				})
			}
			throw thrown
		})
		if (!userId) throw new Response('Unauthorized', { status: 401 })
	}
	const organization = await requireUserOrganization(request, orgSlug, {
		id: true,
		slug: true,
		name: true,
	})
	await requireUserWithOrganizationPermission(
		request,
		organization.id,
		permission === 'read'
			? ORG_PERMISSIONS.READ_WEBSITE_ANY
			: ORG_PERMISSIONS.UPDATE_WEBSITE_ANY,
	)
	if (!(await isRankTrackingEnabled(organization.id))) {
		throw new Response('Not Found', { status: 404 })
	}
	return organization
}

export async function loader({ request, params }: LoaderFunctionArgs) {
	const organization = await requireKeywordsAccess(
		request,
		params.orgSlug,
		'read',
	)
	const [pages, screen] = await Promise.all([
		db
			.select({
				id: WebsitePage.id,
				title: WebsitePage.title,
				slug: WebsitePage.slug,
				isHomePage: WebsitePage.isHomePage,
			})
			.from(WebsitePage)
			.where(
				and(
					eq(WebsitePage.organizationId, organization.id),
					eq(WebsitePage.status, 'published'),
				),
			),
		loadKeywordScreen(organization.id),
	])
	const pageOptions = [
		{ value: 'home', label: '/' },
		...pages
			.filter((page) => !page.isHomePage)
			.map((page) => ({
				value: `page:${page.id}`,
				label: page.title || `/${page.slug}`,
			})),
	]
	return {
		orgSlug: organization.slug,
		organizationName: organization.name,
		usage: screen.usage,
		settings: screen.settings,
		pageOptions,
		keywords: screen.keywords,
	}
}

/**
 * One schema per intent. Field rules beyond shape (lengths, ranges, page
 * ownership) live in the rank-tracking service, which the job and tests share.
 */
const keywordId = z.string().min(1).max(64)
const keywordIntentSchema = z.discriminatedUnion('intent', [
	z.object({
		intent: z.literal('add-keyword'),
		phrase: z.string().max(400),
		pageRef: z.string().max(200).optional(),
	}),
	z.object({ intent: z.literal('remove-keyword'), keywordId }),
	z.object({ intent: z.literal('set-primary'), keywordId }),
	z.object({
		intent: z.literal('set-page'),
		keywordId,
		pageRef: z.string().max(200).optional(),
	}),
	z.object({
		intent: z.literal('save-center'),
		latitude: z.string().max(40),
		longitude: z.string().max(40),
		businessName: z.string().max(400).optional(),
	}),
])

export async function action({ request, params }: ActionFunctionArgs) {
	const organization = await requireKeywordsAccess(
		request,
		params.orgSlug,
		'update',
	)
	const submission = keywordIntentSchema.safeParse(
		Object.fromEntries(await request.formData()),
	)
	if (!submission.success) {
		return Response.json(
			{ ok: false, error: 'invalid_request' },
			{ status: 400 },
		)
	}
	const input = submission.data
	const intent = input.intent
	let result: { ok: boolean; error?: string }
	switch (input.intent) {
		case 'add-keyword':
			result = await addKeyword({
				organizationId: organization.id,
				phrase: input.phrase,
				pageRef: input.pageRef || null,
			})
			break
		case 'remove-keyword':
			result = await removeKeyword(organization.id, input.keywordId)
			break
		case 'set-primary':
			result = await setPrimaryKeyword(organization.id, input.keywordId)
			break
		case 'set-page':
			result = await setKeywordPage(
				organization.id,
				input.keywordId,
				input.pageRef || null,
			)
			break
		case 'save-center':
			result = await saveSearchCenter({
				organizationId: organization.id,
				latitude: input.latitude,
				longitude: input.longitude,
				businessName: input.businessName ?? '',
			})
			break
	}
	const status = result.ok
		? 200
		: result.error === 'keyword_not_found'
			? 404
			: 400
	return Response.json({ ...result, intent }, { status })
}

const ERRORS = {
	keyword_too_short: msg`Use at least ${KEYWORD_MIN_LENGTH} characters.`,
	keyword_too_long: msg`Use at most ${KEYWORD_MAX_LENGTH} characters.`,
	keyword_exists: msg`This keyword is already on the list.`,
	too_many_keywords: msg`You can track at most ${MAX_KEYWORDS_PER_ORGANIZATION} keywords.`,
	keyword_not_found: msg`This keyword is no longer on the list. Reload the page.`,
	invalid_page: msg`Choose a page from the list.`,
	invalid_request: msg`Something in the form was not right. Reload the page and try again.`,
	invalid_center: msg`Enter a latitude from -90 to 90 and a longitude from -180 to 180.`,
	business_name_too_long: msg`Use at most ${BUSINESS_NAME_MAX_LENGTH} characters for the business name.`,
} as const

const REASONS = {
	budget_exhausted: msg`Skipped: this month's checks are used up.`,
	no_search_center: msg`Skipped: set the spot your customers search from first.`,
	provider_not_configured: msg`Skipped: rank checks are not set up yet.`,
	provider_auth: msg`The check failed: the rank provider did not accept our account. It runs again tomorrow.`,
	provider_rate_limited: msg`The check failed: the rank provider asked us to slow down. It runs again tomorrow.`,
	provider_timeout: msg`The check failed: the rank provider took too long to answer. It runs again tomorrow.`,
	provider_error: msg`The check failed. It runs again tomorrow.`,
} as const

/** The same tones as the success, warning and destructive badges. */
const RANK_TONES = {
	top3: 'bg-success/10 text-success',
	top10: 'bg-warning/12 text-warning',
	top20: 'bg-destructive/10 text-destructive',
	missing: 'bg-muted text-muted-foreground',
} as const

function rankTone(rank: number | null) {
	if (rank === null) return RANK_TONES.missing
	if (rank <= 3) return RANK_TONES.top3
	if (rank <= 10) return RANK_TONES.top10
	return RANK_TONES.top20
}

type ActionResult = { ok: boolean; error?: string; intent?: string }
type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>
type KeywordData = LoaderData['keywords'][number]
type Translate = (code: string | null | undefined) => string | null

export default function SeoKeywordsRoute() {
	const data = useLoaderData<typeof loader>()
	const { _, i18n } = useLingui()
	const used = data.usage.used
	const budget = data.usage.budget
	const errorText: Translate = (code) =>
		code
			? code in ERRORS
				? _(ERRORS[code as keyof typeof ERRORS])
				: _(msg`Something went wrong. Try again.`)
			: null
	const reasonText: Translate = (code) =>
		code && code in REASONS ? _(REASONS[code as keyof typeof REASONS]) : null
	return (
		<div className="space-y-6">
			<PageHeader
				title={<Trans>Keywords</Trans>}
				description={
					<Trans>
						Where your business shows up on the map for the searches you choose,
						checked every week. {used} of {budget} checks used this month.
					</Trans>
				}
				headingLevel="h2"
				size="section"
				actions={
					<Button
						variant="outline"
						render={<Link to={`/${data.orgSlug}/website/seo`} />}
					>
						<Trans>Back to SEO</Trans>
					</Button>
				}
			/>
			<SearchCenterCard
				settings={data.settings}
				organizationName={data.organizationName}
				errorText={errorText}
			/>
			<KeywordList
				data={data}
				errorText={errorText}
				reasonText={reasonText}
				formatDate={(iso) => i18n.date(new Date(iso), { dateStyle: 'medium' })}
			/>
		</div>
	)
}

function SearchCenterCard({
	settings,
	organizationName,
	errorText,
}: {
	settings: LoaderData['settings']
	organizationName: string
	errorText: Translate
}) {
	const fetcher = useFetcher<ActionResult>()
	const error = errorText(fetcher.data?.error)
	return (
		<Card data-testid="search-center">
			<CardHeader>
				<CardTitle className="text-base">
					<Trans>The spot your customers search from</Trans>
				</CardTitle>
				<CardDescription>
					{settings ? (
						<Trans>
							Checks look at map results on a 5 by 5 grid around this point, 1
							km apart.
						</Trans>
					) : (
						<span className="text-destructive">
							<Trans>
								Set this point first: checks are skipped until it is set.
							</Trans>
						</span>
					)}
				</CardDescription>
			</CardHeader>
			<CardContent>
				<fetcher.Form method="POST" className="space-y-4">
					<input type="hidden" name="intent" value="save-center" />
					<div className="grid gap-4 sm:grid-cols-3">
						<div className="space-y-1.5">
							<Label htmlFor="seo-center-latitude">
								<Trans>Latitude</Trans>
							</Label>
							<Input
								id="seo-center-latitude"
								name="latitude"
								type="number"
								step="any"
								min={-90}
								max={90}
								required
								dir="ltr"
								defaultValue={settings?.latitude ?? ''}
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor="seo-center-longitude">
								<Trans>Longitude</Trans>
							</Label>
							<Input
								id="seo-center-longitude"
								name="longitude"
								type="number"
								step="any"
								min={-180}
								max={180}
								required
								dir="ltr"
								defaultValue={settings?.longitude ?? ''}
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor="seo-center-name">
								<Trans>Name on the map</Trans>
							</Label>
							<Input
								id="seo-center-name"
								name="businessName"
								maxLength={BUSINESS_NAME_MAX_LENGTH}
								dir="auto"
								placeholder={organizationName}
								defaultValue={settings?.businessName ?? ''}
							/>
						</div>
					</div>
					{error ? (
						<p role="alert" className="text-destructive text-sm">
							{error}
						</p>
					) : null}
					{fetcher.data?.ok ? (
						<p className="text-success text-sm">
							<Trans>Saved.</Trans>
						</p>
					) : null}
					<Button type="submit" disabled={fetcher.state !== 'idle'}>
						<Trans>Save</Trans>
					</Button>
				</fetcher.Form>
			</CardContent>
		</Card>
	)
}

function KeywordList({
	data,
	errorText,
	reasonText,
	formatDate,
}: {
	data: LoaderData
	errorText: Translate
	reasonText: Translate
	formatDate: (iso: string) => string
}) {
	const { _ } = useLingui()
	const addFetcher = useFetcher<ActionResult>({ key: 'keyword-add' })
	const [announcement, setAnnouncement] = useState('')
	const count = data.keywords.length
	const max = MAX_KEYWORDS_PER_ORGANIZATION
	const full = count >= max
	const error = errorText(addFetcher.data?.error)
	useEffect(() => {
		if (addFetcher.data?.ok) setAnnouncement(_(msg`Keyword added.`))
	}, [addFetcher.data, _])
	return (
		<Card data-testid="keywords">
			<CardHeader>
				<CardTitle className="text-base">
					<Trans>Search keywords</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						{count} of {max} keywords
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				<addFetcher.Form
					method="POST"
					className="flex flex-wrap items-end gap-2"
				>
					<input type="hidden" name="intent" value="add-keyword" />
					<Input
						name="phrase"
						required
						maxLength={KEYWORD_MAX_LENGTH}
						dir="auto"
						disabled={full}
						className="max-w-xs"
						aria-label={_(msg`New keyword`)}
					/>
					<Button type="submit" disabled={full || addFetcher.state !== 'idle'}>
						<Trans>Add keyword</Trans>
					</Button>
					{error ? (
						<p role="alert" className="text-destructive w-full text-sm">
							{error}
						</p>
					) : null}
				</addFetcher.Form>
				<p
					role="status"
					aria-live="polite"
					className="sr-only"
					data-testid="keywords-status"
				>
					{announcement}
				</p>
				<ul className="divide-y">
					{data.keywords.map((keyword) => (
						<KeywordRow
							key={keyword.id}
							keyword={keyword}
							pageOptions={data.pageOptions}
							errorText={errorText}
							reasonText={reasonText}
							formatDate={formatDate}
							announce={setAnnouncement}
						/>
					))}
				</ul>
			</CardContent>
		</Card>
	)
}

const NO_PAGE = 'none'

function KeywordRow({
	keyword,
	pageOptions,
	errorText,
	reasonText,
	formatDate,
	announce,
}: {
	keyword: KeywordData
	pageOptions: LoaderData['pageOptions']
	errorText: Translate
	reasonText: Translate
	formatDate: (iso: string) => string
	announce: (message: string) => void
}) {
	const { _ } = useLingui()
	// One fetcher per row: a second row's action never hides this row's error.
	const fetcher = useFetcher<ActionResult>({ key: `keyword-${keyword.id}` })
	const [confirmRemove, setConfirmRemove] = useState(false)
	const phrase = keyword.phrase
	const busy = fetcher.state !== 'idle'
	const pendingIntent = fetcher.formData?.get('intent')
	const error = fetcher.data && !fetcher.data.ok ? fetcher.data.error : null
	useEffect(() => {
		if (!fetcher.data?.ok) return
		if (fetcher.data.intent === 'remove-keyword')
			announce(_(msg`Removed “${phrase}”.`))
		else if (fetcher.data.intent === 'set-primary')
			announce(_(msg`“${phrase}” is now the primary keyword.`))
		else if (fetcher.data.intent === 'set-page')
			announce(_(msg`Page saved for “${phrase}”.`))
	}, [fetcher.data, announce, phrase, _])
	// While a change is on its way the picker shows it; afterwards it shows
	// what was saved, so a refused change snaps back.
	const savedPage = keyword.pageRef ?? NO_PAGE
	const pageValue =
		pendingIntent === 'set-page'
			? String(fetcher.formData?.get('pageRef') || NO_PAGE)
			: savedPage
	const pageItems = [{ value: NO_PAGE, label: _(msg`No page`) }, ...pageOptions]
	const latest = keyword.latest
	const newest = keyword.history[0]
	const notice =
		newest && newest.status === 'running'
			? _(msg`Checking now.`)
			: newest && newest.status !== 'ok'
				? reasonText(newest.reason)
				: null
	const average = latest?.averageRank ?? null
	const submit = (fields: Record<string, string>) =>
		void fetcher.submit(
			{ keywordId: keyword.id, ...fields },
			{ method: 'POST' },
		)
	const olderCount = keyword.history.length - 8
	const historyLine = (check: (typeof keyword.history)[number]) => (
		<>
			{formatDate(check.checkedAt)}:{' '}
			{check.status === 'ok' && check.averageRank !== null
				? check.averageRank > RANK_DEPTH
					? `${RANK_DEPTH}+`
					: check.averageRank
				: check.status === 'running'
					? _(msg`Checking now.`)
					: (reasonText(check.reason) ?? '—')}
		</>
	)
	return (
		<li className="space-y-3 py-3" data-testid="keyword-row">
			<div className="flex flex-wrap items-center gap-2">
				<span className="min-w-0 font-medium wrap-anywhere" dir="auto">
					{phrase}
				</span>
				{keyword.isPrimary ? (
					<Badge variant="secondary">
						<Trans>Primary</Trans>
					</Badge>
				) : (
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						aria-label={_(msg`Make “${phrase}” the primary keyword`)}
						onClick={() => submit({ intent: 'set-primary' })}
					>
						<Trans>Make primary</Trans>
					</Button>
				)}
				{average !== null ? (
					<Badge variant="outline" data-testid="keyword-average">
						{average > RANK_DEPTH ? (
							<Trans>Average: not in the top {RANK_DEPTH}</Trans>
						) : (
							<Trans>Average rank {average}</Trans>
						)}
					</Badge>
				) : null}
				<div className="ms-auto flex items-center gap-2">
					{pendingIntent === 'set-page' ? <Spinner /> : null}
					<Select
						key={savedPage}
						value={pageValue}
						items={pageItems}
						disabled={busy}
						onValueChange={(value) => {
							const next = String(value ?? NO_PAGE)
							if (next === savedPage) return
							submit({
								intent: 'set-page',
								pageRef: next === NO_PAGE ? '' : next,
							})
						}}
					>
						<SelectTrigger
							size="sm"
							aria-label={_(msg`Page that should rank for “${phrase}”`)}
							aria-invalid={error === 'invalid_page' ? true : undefined}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{pageItems.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						aria-label={_(msg`Remove “${phrase}”`)}
						onClick={() => setConfirmRemove(true)}
					>
						<Trans>Remove</Trans>
					</Button>
				</div>
			</div>
			{error ? (
				<p
					role="alert"
					className="text-destructive text-sm"
					data-testid="keyword-error"
				>
					{errorText(error)}
				</p>
			) : null}
			{notice ? (
				<p
					className="text-muted-foreground text-xs"
					data-testid="keyword-skipped"
				>
					{notice}
				</p>
			) : null}
			{latest || keyword.history.length ? (
				<div className="flex flex-wrap items-start gap-6">
					{latest ? (
						<RankGrid points={latest.points} averageRank={average} />
					) : null}
					<div className="space-y-2">
						<ol
							className="text-muted-foreground space-y-1 text-xs"
							data-testid="keyword-history"
						>
							{keyword.history.slice(0, 8).map((check) => (
								<li key={check.id}>{historyLine(check)}</li>
							))}
						</ol>
						{keyword.history.length > 8 ? (
							<details className="text-muted-foreground text-xs">
								<summary className="cursor-pointer">
									<Trans>Show {olderCount} older checks</Trans>
								</summary>
								<ol
									className="mt-1 space-y-1"
									data-testid="keyword-history-older"
								>
									{keyword.history.slice(8).map((check) => (
										<li key={check.id}>{historyLine(check)}</li>
									))}
								</ol>
							</details>
						) : null}
					</div>
				</div>
			) : null}
			<AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							<Trans>Remove “{phrase}”?</Trans>
						</AlertDialogTitle>
						<AlertDialogDescription>
							<Trans>
								It stops being checked at once. Its history is deleted after 90
								days.
							</Trans>
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>
							<Trans>Keep it</Trans>
						</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={busy}
							onClick={() => {
								setConfirmRemove(false)
								submit({ intent: 'remove-keyword' })
							}}
						>
							<Trans>Remove</Trans>
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</li>
	)
}

/**
 * The grid as colored cells, north at the top and west at the start (always
 * left to right, like a map, also in Arabic). Screen readers get a summary
 * and a table of every point instead.
 */
function RankGrid({
	points,
	averageRank,
}: {
	points: ReadonlyArray<{ rank: number | null }>
	averageRank: number | null
}) {
	const { _ } = useLingui()
	const average = averageRank ?? '—'
	// Checks always use the default 5 by 5 grid.
	const size = Math.max(1, Math.round(Math.sqrt(points.length)))
	const ranks = points.map((point) => point.rank)
	const found = ranks.filter((rank): rank is number => rank !== null)
	const total = ranks.length
	const missing = total - found.length
	const best = Math.min(...found)
	const worst = Math.max(...found)
	const summary =
		found.length === 0
			? _(msg`Not in the top ${RANK_DEPTH} at any of the ${total} points.`)
			: missing === 0
				? _(msg`Average rank ${average}. Best ${best}, worst ${worst}.`)
				: _(
						msg`Average rank ${average}. Best ${best}; not in the top ${RANK_DEPTH} at ${missing} of ${total} points.`,
					)
	const rows = Array.from({ length: size }, (_unused, row) =>
		ranks.slice(row * size, row * size + size),
	)
	const missingLabel = _(msg`Not in the top ${RANK_DEPTH}`)
	return (
		<div className="space-y-2">
			<div
				role="img"
				aria-label={summary}
				dir="ltr"
				className="grid w-fit grid-cols-5 gap-0.5"
				data-testid="rank-grid"
			>
				{ranks.map((rank, index) => (
					<span
						key={index}
						aria-hidden="true"
						className={cn(
							'flex size-7 items-center justify-center rounded text-xs font-medium tabular-nums',
							rankTone(rank),
						)}
					>
						{rank ?? `${RANK_DEPTH}+`}
					</span>
				))}
			</div>
			<table className="sr-only">
				<caption>
					<Trans>
						Rank at each point. Row 1 is the north edge, column 1 the west edge.
					</Trans>
				</caption>
				<thead>
					<tr>
						<td />
						{rows[0]?.map((_rank, index) => {
							const column = index + 1
							return (
								<th key={column} scope="col">
									<Trans>Column {column}</Trans>
								</th>
							)
						})}
					</tr>
				</thead>
				<tbody>
					{rows.map((cells, index) => {
						const row = index + 1
						return (
							<tr key={row}>
								<th scope="row">
									<Trans>Row {row}</Trans>
								</th>
								{cells.map((rank, col) => (
									<td key={col}>{rank ?? missingLabel}</td>
								))}
							</tr>
						)
					})}
				</tbody>
			</table>
			<ul
				className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-xs"
				aria-label={_(msg`Legend`)}
			>
				<LegendItem tone={RANK_TONES.top3} label={_(msg`Rank 1 to 3`)} />
				<LegendItem tone={RANK_TONES.top10} label={_(msg`Rank 4 to 10`)} />
				<LegendItem
					tone={RANK_TONES.top20}
					label={_(msg`Rank 11 to ${RANK_DEPTH}`)}
				/>
				<LegendItem tone={RANK_TONES.missing} label={missingLabel} />
			</ul>
		</div>
	)
}

function LegendItem({ tone, label }: { tone: string; label: string }) {
	return (
		<li className="flex items-center gap-1.5">
			<span aria-hidden="true" className={cn('size-3 rounded-sm', tone)} />
			{label}
		</li>
	)
}
