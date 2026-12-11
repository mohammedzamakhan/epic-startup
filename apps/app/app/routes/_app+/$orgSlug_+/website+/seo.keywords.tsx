/**
 * Website, SEO, Keywords (flag `seo.rank_tracking`): up to ten keywords per
 * organization, one primary, each optionally linked to the page that should
 * rank for it, the search center checks run from, and the weekly local rank
 * checks with their history. 404 while the flag is off. Read with
 * `read:website:any`, change with `update:website:any`.
 */
import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { requireUserId } from '@repo/auth'
import {
	KEYWORD_MAX_LENGTH,
	MAX_KEYWORDS_PER_ORGANIZATION,
	RANK_DEPTH,
} from '@repo/common/seo-keywords'
import { and, db, eq, WebsitePage } from '@repo/database'
import { cn } from '@repo/ui'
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
	type ActionFunctionArgs,
	Link,
	type LoaderFunctionArgs,
	useFetcher,
	useLoaderData,
} from 'react-router'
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
	await requireUserId(request)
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

export async function action({ request, params }: ActionFunctionArgs) {
	const organization = await requireKeywordsAccess(
		request,
		params.orgSlug,
		'update',
	)
	const formData = await request.formData()
	const intent = String(formData.get('intent') ?? '')
	const keywordId = String(formData.get('keywordId') ?? '')
	let result: { ok: boolean; error?: string }
	if (intent === 'add-keyword') {
		result = await addKeyword({
			organizationId: organization.id,
			phrase: String(formData.get('phrase') ?? ''),
			pageRef: String(formData.get('pageRef') ?? '') || null,
		})
	} else if (intent === 'remove-keyword') {
		result = await removeKeyword(organization.id, keywordId)
	} else if (intent === 'set-primary') {
		result = await setPrimaryKeyword(organization.id, keywordId)
	} else if (intent === 'set-page') {
		result = await setKeywordPage(
			organization.id,
			keywordId,
			String(formData.get('pageRef') ?? '') || null,
		)
	} else if (intent === 'save-center') {
		result = await saveSearchCenter({
			organizationId: organization.id,
			latitude: String(formData.get('latitude') ?? ''),
			longitude: String(formData.get('longitude') ?? ''),
			businessName: String(formData.get('businessName') ?? ''),
		})
	} else {
		return Response.json(
			{ ok: false, error: 'invalid_intent' },
			{ status: 400 },
		)
	}
	const status = result.ok
		? 200
		: result.error === 'keyword_not_found'
			? 404
			: 400
	return Response.json({ ...result, intent }, { status })
}

const ERRORS = {
	keyword_too_short: msg`Use at least two characters.`,
	keyword_too_long: msg`Use at most 80 characters.`,
	keyword_exists: msg`This keyword is already on the list.`,
	too_many_keywords: msg`You can track at most ten keywords.`,
	invalid_page: msg`Choose a page from the list.`,
	invalid_center: msg`Enter a latitude from -90 to 90 and a longitude from -180 to 180.`,
	business_name_too_long: msg`Use at most 120 characters for the business name.`,
} as const

const REASONS = {
	budget_exhausted: msg`Skipped: this month's checks are used up.`,
	no_search_center: msg`Skipped: set the spot your customers search from first.`,
	provider_not_configured: msg`Skipped: rank checks are not set up yet.`,
	provider_error: msg`The check failed. It runs again next week.`,
} as const

function rankTone(rank: number | null) {
	if (rank === null) return 'bg-muted text-muted-foreground'
	if (rank <= 3) return 'bg-success/20 text-success'
	if (rank <= 10) return 'bg-warning/20 text-warning'
	return 'bg-destructive/15 text-destructive'
}

type ActionResult = { ok: boolean; error?: string; intent?: string }
type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>

export default function SeoKeywordsRoute() {
	const data = useLoaderData<typeof loader>()
	const { _, i18n } = useLingui()
	const used = data.usage.used
	const budget = data.usage.budget
	const errorText = (code: string | undefined) =>
		code && code in ERRORS ? _(ERRORS[code as keyof typeof ERRORS]) : null
	const reasonText = (code: string | null) =>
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
	errorText: (code: string | undefined) => string | null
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
								maxLength={120}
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
	errorText: (code: string | undefined) => string | null
	reasonText: (code: string | null) => string | null
	formatDate: (iso: string) => string
}) {
	const { _ } = useLingui()
	const addFetcher = useFetcher<ActionResult>()
	const actionFetcher = useFetcher<ActionResult>()
	const count = data.keywords.length
	const full = count >= MAX_KEYWORDS_PER_ORGANIZATION
	const error = errorText(addFetcher.data?.error)
	return (
		<Card data-testid="keywords">
			<CardHeader>
				<CardTitle className="text-base">
					<Trans>Search keywords</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>{count} of 10 keywords</Trans>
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
				<ul className="divide-y">
					{data.keywords.map((keyword) => {
						const latest = keyword.history.find(
							(check) => check.status === 'ok',
						)
						const lastSkipped =
							keyword.history[0] && keyword.history[0].status !== 'ok'
								? keyword.history[0]
								: null
						const average = latest?.averageRank ?? null
						return (
							<li key={keyword.id} className="space-y-3 py-3">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium" dir="auto">
										{keyword.phrase}
									</span>
									{keyword.isPrimary ? (
										<Badge variant="secondary">
											<Trans>Primary</Trans>
										</Badge>
									) : (
										<Button
											size="sm"
											variant="ghost"
											onClick={() =>
												void actionFetcher.submit(
													{ intent: 'set-primary', keywordId: keyword.id },
													{ method: 'POST' },
												)
											}
										>
											<Trans>Make primary</Trans>
										</Button>
									)}
									{average !== null ? (
										<Badge variant="outline" data-testid="keyword-average">
											{average > RANK_DEPTH ? (
												<Trans>Average: not in the top 20</Trans>
											) : (
												<Trans>Average rank {average}</Trans>
											)}
										</Badge>
									) : null}
									<select
										aria-label={_(msg`Page that should rank`)}
										className="border-input bg-background ms-auto h-8 rounded-md border px-2 text-sm"
										defaultValue={keyword.pageRef ?? ''}
										onChange={(event) =>
											void actionFetcher.submit(
												{
													intent: 'set-page',
													keywordId: keyword.id,
													pageRef: event.currentTarget.value,
												},
												{ method: 'POST' },
											)
										}
									>
										<option value="">—</option>
										{data.pageOptions.map((option) => (
											<option key={option.value} value={option.value}>
												{option.label}
											</option>
										))}
									</select>
									<Button
										size="sm"
										variant="ghost"
										onClick={() =>
											void actionFetcher.submit(
												{ intent: 'remove-keyword', keywordId: keyword.id },
												{ method: 'POST' },
											)
										}
									>
										<Trans>Remove</Trans>
									</Button>
								</div>
								{lastSkipped ? (
									<p
										className="text-muted-foreground text-xs"
										data-testid="keyword-skipped"
									>
										{reasonText(lastSkipped.reason)}
									</p>
								) : null}
								{latest ? (
									<div className="flex flex-wrap items-start gap-6">
										<div
											// Checks always use the default 5 by 5 grid.
											className="grid w-fit grid-cols-5 gap-0.5"
											aria-label={_(msg`Rank at each point around the center`)}
										>
											{latest.points.map((point, index) => (
												<span
													key={index}
													className={cn(
														'flex size-7 items-center justify-center rounded text-xs font-medium tabular-nums',
														rankTone(point.rank),
													)}
												>
													{point.rank ?? '20+'}
												</span>
											))}
										</div>
										<ol
											className="text-muted-foreground space-y-1 text-xs"
											data-testid="keyword-history"
										>
											{keyword.history.slice(0, 8).map((check) => (
												<li key={check.id}>
													{formatDate(check.checkedAt)}:{' '}
													{check.status === 'ok' && check.averageRank !== null
														? check.averageRank > RANK_DEPTH
															? '20+'
															: check.averageRank
														: (reasonText(check.reason) ?? '—')}
												</li>
											))}
										</ol>
									</div>
								) : null}
							</li>
						)
					})}
				</ul>
			</CardContent>
		</Card>
	)
}
