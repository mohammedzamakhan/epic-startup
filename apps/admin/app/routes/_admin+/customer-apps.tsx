import { type MessageDescriptor } from '@lingui/core'
import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { formatRating } from '@repo/common/customer-app'
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/alert'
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
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@repo/ui/table'
import { useId, useState } from 'react'
import { Link, useFetcher, useLoaderData } from 'react-router'
import {
	type CustomerAppAdminResult,
	action,
	listLoader as loader,
} from './customer-apps.server.ts'

export { action, loader }

/** A translated message for an App or form error code; unknown codes show the App's text. */
/** "Android did not start." for a build where another platform did. */
export function platformsNotStarted(
	platforms: readonly string[],
	_: (descriptor: MessageDescriptor) => string,
): string {
	const ios = platforms.includes('ios')
	const android = platforms.includes('android')
	if (ios && android) return _(msg`iOS and Android did not start.`)
	if (ios) return _(msg`iOS did not start; Android started.`)
	return _(msg`Android did not start; iOS started.`)
}

export function resultMessage(
	result: CustomerAppAdminResult | undefined,
	_: (descriptor: MessageDescriptor) => string,
): string | null {
	if (!result || result.ok) return null
	switch (result.code) {
		case 'site_not_published':
			return _(msg`Publish the organization’s website first.`)
		case 'bundle_id_taken':
			return _(msg`This iOS bundle id is already used by another app.`)
		case 'package_taken':
			return _(msg`This Android package is already used by another app.`)
		case 'slug_taken':
			return _(msg`This app slug is already used by another app.`)
		case 'app_exists':
			return _(msg`This organization already has an app.`)
		case 'identifiers_locked':
			return _(msg`Bundle ids cannot change after the app was published.`)
		case 'not_sent':
			return _(msg`Not sent: the App refused this batch. Retry it.`)
		case 'identity_changed':
			return _(
				msg`The app identity changed while saving. Reload and try again.`,
			)
		case 'claim_not_released':
			return _(
				msg`The build was recorded but not released for the next start. Cancel it, then retry.`,
			)
		case 'identity_missing':
			return _(msg`Enter the iOS bundle id and the Android package first.`)
		case 'already_published':
			return _(
				msg`This app was published, so it cannot be deleted. Archive it instead.`,
			)
		case 'archived':
			return _(msg`Archived apps cannot be built or published.`)
		case 'store_links_changed':
			return _(msg`The store links changed while saving. Reload and try again.`)
		case 'invalid_store_url':
			return _(msg`That is not a valid store link.`)
		case 'app_store_link_without_id':
			return _(
				msg`Use the App Store link that ends with the app's id, such as …/id123456789.`,
			)
		case 'store_url_mismatch':
			return _(
				msg`The Google Play link is for another package than this app's Android package.`,
			)
		case 'build_finished':
			return _(msg`This build already finished, so it cannot be cancelled.`)
		case 'encryption_unavailable':
			return _(
				msg`The App cannot read or write credentials: INTEGRATION_ENCRYPTION_KEY is missing or not valid.`,
			)
		case 'invalid_release':
			return _(msg`Use a release name such as 1.2.0-1.`)
		case 'no_apps':
			return _(msg`There are no apps to build.`)
		case 'not_found':
			return _(msg`This app no longer exists.`)
		case 'invalid':
		case 'invalid_form':
			return _(msg`Check the values and try again.`)
		case 'too_large':
			return _(msg`The upload is too large.`)
		case 'app_unreachable':
			return _(msg`The App did not answer.`)
		case 'app_not_configured':
			return _(msg`APP_URL or INTERNAL_COMMAND_TOKEN is not set.`)
		default:
			return result.message
	}
}

export function BuildStatusBadge({ status }: { status: string }) {
	const { _ } = useLingui()
	const label =
		status === 'succeeded'
			? _(msg`Succeeded`)
			: status === 'failed'
				? _(msg`Failed`)
				: status === 'running'
					? _(msg`Running`)
					: status === 'queued'
						? _(msg`Queued`)
						: _(msg`Cancelled`)
	return (
		<Badge
			variant={
				status === 'succeeded'
					? 'success'
					: status === 'failed'
						? 'destructive'
						: 'outline'
			}
		>
			{label}
		</Badge>
	)
}

type StoreHealth = {
	store: string
	status: string
	version: string | null
	ratingX100: number | null
	ratingCount: number
	lastError: string | null
}

export function storeLabel(store: string) {
	return store === 'app_store' ? 'App Store' : 'Google Play'
}

export function StoreStatusBadge({ status }: { status: string }) {
	const { _ } = useLingui()
	return (
		<Badge
			variant={
				status === 'live'
					? 'success'
					: status === 'removed'
						? 'destructive'
						: 'outline'
			}
		>
			{status === 'live'
				? _(msg`Live`)
				: status === 'removed'
					? _(msg`Removed`)
					: _(msg`Not live`)}
		</Badge>
	)
}

/** One line per store: status, version and rating (the last known ones). */
export function StoreHealthLines({ stores }: { stores: StoreHealth[] }) {
	const { _ } = useLingui()
	return (
		<div className="flex flex-col gap-1" data-testid="store-health">
			{stores.map((store) => {
				const rating = formatRating(store.ratingX100)
				const ratingCount = store.ratingCount
				return (
					<div
						key={store.store}
						className="flex flex-wrap items-center gap-1 text-xs"
					>
						<span className="text-muted-foreground">
							{storeLabel(store.store)}
						</span>
						<StoreStatusBadge status={store.status} />
						{store.version ? <span>{store.version}</span> : null}
						{rating ? (
							<span className="text-muted-foreground">
								{_(msg`${rating} (${ratingCount})`)}
							</span>
						) : null}
						{store.lastError ? (
							<Badge variant="warning">{_(msg`Not reached`)}</Badge>
						) : null}
					</div>
				)
			})}
		</div>
	)
}

function CreateCard({
	candidates,
}: {
	candidates: Array<{ id: string; name: string; slug: string }>
}) {
	const { _ } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	const id = useId()
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Create an app</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						The app starts from the organization’s published website: its name,
						colors and site address. An app identity already entered on the
						organization is kept. You can adjust everything after.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent>
				<fetcher.Form method="post" className="flex flex-wrap items-end gap-3">
					<input type="hidden" name="_action" value="create" />
					<div className="flex flex-col gap-1">
						<Label htmlFor={id}>
							<Trans>Organization</Trans>
						</Label>
						<select
							id={id}
							name="organizationId"
							required
							className="border-input bg-background h-9 min-w-64 rounded-md border px-3 text-sm"
						>
							<option value="">{_(msg`Choose an organization`)}</option>
							{candidates.map((organization) => (
								<option key={organization.id} value={organization.id}>
									{organization.name} ({organization.slug})
								</option>
							))}
						</select>
					</div>
					<Button type="submit" disabled={fetcher.state !== 'idle'}>
						<Trans>Create app</Trans>
					</Button>
				</fetcher.Form>
				{fetcher.data && !fetcher.data.ok ? (
					<p className="text-destructive mt-2 text-sm" role="alert">
						{resultMessage(fetcher.data, _)}
					</p>
				) : null}
				{fetcher.data?.ok && fetcher.data.created ? (
					<p className="mt-2 text-sm">
						<Link
							className="text-primary underline"
							to={`/customer-apps/${fetcher.data.created}`}
						>
							<Trans>Open the new app</Trans>
						</Link>
					</p>
				) : null}
			</CardContent>
		</Card>
	)
}

function ReleaseCard({ names }: { names: Map<string, string> }) {
	const { _ } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	const retry = useFetcher<CustomerAppAdminResult>()
	const id = useId()
	const [releaseName, setReleaseName] = useState('')
	// Show the answer of whichever form was submitted last, never an older one.
	const [latest, setLatest] = useState<'release' | 'retry'>('release')
	const shown = latest === 'retry' ? retry.data : fetcher.data
	// A batched release that stopped part way answers an error and what the
	// batches before it started: both are shown.
	const result = shown?.summary ? shown : null
	const error = shown && !shown.ok ? shown : null
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Release</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Build every app for a release. Each app is built on its own: one
						failure does not stop the others, and a failed app is retried by
						itself.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-3">
				<fetcher.Form
					method="post"
					className="flex flex-wrap items-end gap-3"
					onSubmit={() => setLatest('release')}
				>
					<input type="hidden" name="_action" value="release" />
					<div className="flex flex-col gap-1">
						<Label htmlFor={id}>
							<Trans>Release name</Trans>
						</Label>
						<Input
							id={id}
							name="release"
							required
							maxLength={40}
							placeholder="1.2.0-1"
							value={releaseName}
							onChange={(event) => setReleaseName(event.target.value)}
						/>
					</div>
					<Button type="submit" disabled={fetcher.state !== 'idle'}>
						<Trans>Build all apps</Trans>
					</Button>
				</fetcher.Form>
				{error ? (
					<p className="text-destructive text-sm" role="alert">
						{resultMessage(error, _)}
					</p>
				) : null}
				{result?.summary ? (
					<Alert data-testid="release-result">
						<AlertTitle>
							{(() => {
								const { succeeded, total } = result.summary
								return _(msg`${succeeded} of ${total} apps started`)
							})()}
						</AlertTitle>
						<AlertDescription>
							{result.summary.failed > 0 ? (
								<div className="flex flex-col gap-2">
									<ul className="list-disc ps-5">
										{(result.outcomes ?? []).map((outcome) =>
											outcome.ok ? (
												outcome.failedPlatforms?.length ? (
													<li key={outcome.appId}>
														{names.get(outcome.appId) ?? outcome.appId}:{' '}
														{platformsNotStarted(outcome.failedPlatforms, _)}
													</li>
												) : null
											) : (
												<li key={outcome.appId}>
													{names.get(outcome.appId) ?? outcome.appId}:{' '}
													{resultMessage(outcome, _)}
												</li>
											),
										)}
									</ul>
									<retry.Form method="post" onSubmit={() => setLatest('retry')}>
										<input type="hidden" name="_action" value="retry" />
										<input
											type="hidden"
											name="release"
											value={result.release ?? releaseName}
										/>
										{/* Includes apps that failed before any build row existed. */}
										<input
											type="hidden"
											name="appIds"
											value={result.summary.failedAppIds.join(',')}
										/>
										<Button
											type="submit"
											size="sm"
											variant="outline"
											disabled={retry.state !== 'idle'}
										>
											<Trans>Retry the failed apps</Trans>
										</Button>
									</retry.Form>
								</div>
							) : (
								<Trans>Every app was started.</Trans>
							)}
						</AlertDescription>
					</Alert>
				) : null}
			</CardContent>
		</Card>
	)
}

export default function CustomerAppsRoute() {
	const { _ } = useLingui()
	const { apps, candidates } = useLoaderData<typeof loader>()
	const names = new Map(apps.map((app) => [app.id, app.organization]))
	return (
		<div className="space-y-6">
			<PageHeader
				title={_(msg`Customer apps`)}
				description={_(
					msg`The branded app of each organization: identity, builds and releases.`,
				)}
			/>
			<CreateCard candidates={candidates} />
			<ReleaseCard names={names} />
			<Card>
				<CardHeader>
					<CardTitle>
						<Trans>Apps</Trans>
					</CardTitle>
				</CardHeader>
				<CardContent>
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>{_(msg`Organization`)}</TableHead>
								<TableHead>{_(msg`Bundle ids`)}</TableHead>
								<TableHead>{_(msg`Version`)}</TableHead>
								<TableHead>{_(msg`Stores`)}</TableHead>
								<TableHead>{_(msg`Latest build`)}</TableHead>
								<TableHead />
							</TableRow>
						</TableHeader>
						<TableBody>
							{apps.length === 0 ? (
								<TableRow>
									<TableCell colSpan={6} className="text-muted-foreground">
										<Trans>No apps yet.</Trans>
									</TableCell>
								</TableRow>
							) : null}
							{apps.map((app) => (
								<TableRow key={app.id}>
									<TableCell>
										<div className="font-medium wrap-anywhere">
											{app.organization}
										</div>
										<div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
											<span className="wrap-anywhere">{app.displayName}</span>
											{app.status === 'archived' ? (
												<Badge variant="secondary">{_(msg`Archived`)}</Badge>
											) : app.status === 'published' ? (
												<Badge variant="success">{_(msg`Published`)}</Badge>
											) : null}
											{app.accountProblems > 0 ? (
												<Badge variant="destructive">
													{_(msg`Account needs attention`)}
												</Badge>
											) : null}
										</div>
									</TableCell>
									<TableCell className="text-xs">
										{app.iosBundleId ? (
											<>
												<div>{app.iosBundleId}</div>
												<div className="text-muted-foreground">
													{app.androidPackage}
												</div>
											</>
										) : (
											<Badge variant="warning">{_(msg`No identity`)}</Badge>
										)}
									</TableCell>
									<TableCell>{app.marketingVersion}</TableCell>
									<TableCell>
										<StoreHealthLines stores={app.stores} />
									</TableCell>
									<TableCell>
										{app.latestRelease ? (
											<div className="flex flex-col gap-1">
												<span className="text-xs">{app.latestRelease}</span>
												<div className="flex flex-wrap gap-1">
													{app.latestBuilds.map((build) => (
														<span
															key={build.platform}
															className="flex items-center gap-1"
														>
															<span className="text-muted-foreground text-xs">
																{build.platform === 'ios' ? 'iOS' : 'Android'}
															</span>
															<BuildStatusBadge status={build.status} />
														</span>
													))}
												</div>
											</div>
										) : (
											<span className="text-muted-foreground">—</span>
										)}
										{app.rebuildRequired ? (
											<Badge variant="warning">{_(msg`Rebuild needed`)}</Badge>
										) : null}
									</TableCell>
									<TableCell>
										<Button
											size="sm"
											variant="outline"
											render={<Link to={`/customer-apps/${app.id}`} />}
										>
											<Trans>Open</Trans>
										</Button>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</CardContent>
			</Card>
		</div>
	)
}
