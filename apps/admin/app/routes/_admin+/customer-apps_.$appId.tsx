import { type MessageDescriptor } from '@lingui/core'
import { Trans, msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import { formatRating } from '@repo/common/customer-app'
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/alert'
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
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
import { Textarea } from '@repo/ui/textarea'
import { useId, type ReactNode } from 'react'
import { Link, useFetcher, useLoaderData } from 'react-router'
import {
	type CustomerAppAdminResult,
	action,
	detailLoader as loader,
} from './customer-apps.server.ts'
import {
	BuildStatusBadge,
	platformsNotStarted,
	resultMessage,
	storeLabel,
	StoreStatusBadge,
} from './customer-apps.tsx'

export { action, loader }

type Data = ReturnType<typeof useLoaderData<typeof loader>>

const STEP_TEXT: Record<string, MessageDescriptor> = {
	renew_developer_account: msg`Sign in to the developer account that publishes the app and renew the membership.`,
	pay_developer_fee: msg`Pay the annual developer fee with a card that has not expired.`,
	accept_store_terms: msg`Sign in to the store’s developer site and accept the new terms and agreements.`,
	accept_payment_terms: msg`Accept the paid applications and payment terms in the store’s agreements section.`,
	restore_store_access: msg`Invite our access user back to the developer account with the app manager role.`,
}

const CHECK_TITLE: Record<string, MessageDescriptor> = {
	developer_account: msg`Developer account`,
	store_terms: msg`Store terms`,
	payment_terms: msg`Payment terms`,
	store_access: msg`Our access to the store account`,
}

function Field({
	label,
	children,
}: {
	label: string
	children: (id: string) => ReactNode
}) {
	const id = useId()
	return (
		<div className="flex flex-col gap-1">
			<Label htmlFor={id}>{label}</Label>
			{children(id)}
		</div>
	)
}

function Result({ result }: { result: CustomerAppAdminResult | undefined }) {
	const { _ } = useLingui()
	if (!result) return null
	if (!result.ok) {
		return (
			<p className="text-destructive text-sm" role="alert">
				{resultMessage(result, _)}
			</p>
		)
	}
	// A retry answers 200 with per-app outcomes: a refused one is a failure.
	const failedOutcome = result.outcomes?.find(
		(outcome) => !outcome.ok || (outcome.failedPlatforms?.length ?? 0) > 0,
	)
	if (failedOutcome) {
		return (
			<p className="text-destructive text-sm" role="alert">
				{failedOutcome.ok
					? platformsNotStarted(failedOutcome.failedPlatforms ?? [], _)
					: resultMessage(failedOutcome, _)}
			</p>
		)
	}
	if (result.failedPlatforms?.length) {
		return (
			<p className="text-destructive text-sm" role="alert">
				{platformsNotStarted(result.failedPlatforms, _)}{' '}
				<Trans>Retry it from the list below.</Trans>
			</p>
		)
	}
	return (
		<p className="text-muted-foreground text-sm" role="status">
			<Trans>Saved.</Trans>
		</p>
	)
}

function DetailsCard({
	app,
	organization,
}: {
	app: Data['app']
	organization: Data['organization']
}) {
	const { _ } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Details</Trans>
				</CardTitle>
				<CardDescription>
					{app.idsFrozen ? (
						<Trans>
							This app was published, so its bundle ids can no longer change.
						</Trans>
					) : (
						<Trans>Bundle ids are unique across all apps.</Trans>
					)}{' '}
					<Trans>
						The identity fields are the organization’s app identity, also shown
						on its Customer app page; the website serves its app link files from
						them.
					</Trans>
					{organization ? (
						<>
							{' '}
							<Link
								className="text-primary underline"
								to={`/organizations/${organization.id}/customer-app`}
							>
								<Trans>Open the organization’s Customer app page</Trans>
							</Link>
						</>
					) : null}
				</CardDescription>
			</CardHeader>
			<CardContent>
				<fetcher.Form method="post" className="grid gap-4 md:grid-cols-2">
					<input type="hidden" name="_action" value="update" />
					<input type="hidden" name="appId" value={app.id} />
					<Field label={_(msg`Display name`)}>
						{(id) => (
							<Input
								id={id}
								name="displayName"
								defaultValue={app.displayName}
								maxLength={30}
								required
							/>
						)}
					</Field>
					<Field label={_(msg`Version`)}>
						{(id) => (
							<Input
								id={id}
								name="marketingVersion"
								defaultValue={app.marketingVersion}
							/>
						)}
					</Field>
					<Field label={_(msg`iOS bundle id`)}>
						{(id) => (
							<Input
								id={id}
								name="iosBundleId"
								defaultValue={app.iosBundleId}
								readOnly={app.idsFrozen}
								required
							/>
						)}
					</Field>
					<Field label={_(msg`Android package`)}>
						{(id) => (
							<Input
								id={id}
								name="androidPackage"
								defaultValue={app.androidPackage}
								readOnly={app.idsFrozen}
								required
							/>
						)}
					</Field>
					<Field label={_(msg`Apple team id`)}>
						{(id) => (
							<Input
								id={id}
								name="appleTeamId"
								defaultValue={app.appleTeamId}
								maxLength={10}
							/>
						)}
					</Field>
					<Field label={_(msg`Android signing fingerprints (SHA-256)`)}>
						{(id) => (
							<Input
								id={id}
								name="androidSha256"
								defaultValue={app.androidSha256.join(', ')}
							/>
						)}
					</Field>
					<Field label={_(msg`Icon background`)}>
						{(id) => (
							<Input
								id={id}
								name="iconBackground"
								defaultValue={app.iconBackground}
							/>
						)}
					</Field>
					<Field label={_(msg`Published under`)}>
						{(id) => (
							<select
								id={id}
								name="publisher"
								defaultValue={app.publisher}
								className="border-input bg-background h-9 rounded-md border px-3 text-sm"
							>
								<option value="platform">
									{_(msg`Our developer account`)}
								</option>
								<option value="organization">
									{_(msg`The organization’s developer account`)}
								</option>
							</select>
						)}
					</Field>
					<Field label={_(msg`App Store link`)}>
						{(id) => (
							<Input
								id={id}
								name="appStoreUrl"
								defaultValue={app.storeUrls.app_store ?? ''}
								placeholder="https://apps.apple.com/app/…/id123456789"
							/>
						)}
					</Field>
					<Field label={_(msg`Google Play link`)}>
						{(id) => (
							<Input
								id={id}
								name="playStoreUrl"
								defaultValue={app.storeUrls.play_store ?? ''}
								placeholder="https://play.google.com/store/apps/details?id=…"
							/>
						)}
					</Field>
					<Field label={_(msg`Store subtitle`)}>
						{(id) => (
							<Input
								id={id}
								name="subtitle"
								defaultValue={app.listing.subtitle}
								maxLength={80}
							/>
						)}
					</Field>
					<div className="md:col-span-2">
						<Field label={_(msg`Store description`)}>
							{(id) => (
								<Textarea
									id={id}
									name="description"
									rows={4}
									defaultValue={app.listing.description}
									maxLength={4000}
								/>
							)}
						</Field>
					</div>
					<div className="flex items-center gap-3 md:col-span-2">
						<Button type="submit" disabled={fetcher.state !== 'idle'}>
							<Trans>Save</Trans>
						</Button>
						<Result result={fetcher.data} />
					</div>
				</fetcher.Form>
			</CardContent>
		</Card>
	)
}

function CredentialsCard({
	app,
	credentials,
}: {
	app: Data['app']
	credentials: Data['credentials']
}) {
	const { i18n, _ } = useLingui()
	const apns = useFetcher<CustomerAppAdminResult>()
	const fcm = useFetcher<CustomerAppAdminResult>()
	const other = useFetcher<CustomerAppAdminResult>()
	const label = (kind: 'apns' | 'fcm') =>
		kind === 'apns'
			? _(msg`APNs key (iOS)`)
			: _(msg`Firebase service account (Android)`)
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Push credentials</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Write-only. Once uploaded a credential is stored encrypted and can
						never be read again, only replaced or removed.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-6">
				{credentials.map((current) => {
					const kind = current.kind
					return (
						<div
							key={kind}
							className="flex flex-col gap-2"
							data-testid={`credential-${kind}`}
						>
							<div className="flex flex-wrap items-center gap-2">
								<span className="font-medium">{label(kind)}</span>
								{current.set ? (
									<Badge variant="success">
										{current.uploadedAt
											? (() => {
													const date = i18n.date(new Date(current.uploadedAt), {
														dateStyle: 'medium',
													})
													return _(msg`Set on ${date}`)
												})()
											: _(msg`Set`)}
									</Badge>
								) : (
									<Badge variant="outline">{_(msg`Not set`)}</Badge>
								)}
								{current.set ? (
									<>
										<other.Form method="post">
											<input
												type="hidden"
												name="_action"
												value="credential-check"
											/>
											<input type="hidden" name="appId" value={app.id} />
											<input type="hidden" name="kind" value={kind} />
											<Button type="submit" size="sm" variant="ghost">
												<Trans>Check it still works</Trans>
											</Button>
										</other.Form>
										<other.Form method="post">
											<input
												type="hidden"
												name="_action"
												value="credential-remove"
											/>
											<input type="hidden" name="appId" value={app.id} />
											<input type="hidden" name="kind" value={kind} />
											<Button type="submit" size="sm" variant="ghost">
												<Trans>Remove</Trans>
											</Button>
										</other.Form>
									</>
								) : null}
							</div>
							{kind === 'apns' ? (
								<apns.Form method="post" className="grid gap-3 md:grid-cols-2">
									<input type="hidden" name="_action" value="credential-apns" />
									<input type="hidden" name="appId" value={app.id} />
									<Field label={_(msg`Key id`)}>
										{(id) => (
											<Input
												id={id}
												name="keyId"
												autoComplete="off"
												required
												maxLength={20}
											/>
										)}
									</Field>
									<Field label={_(msg`Team id`)}>
										{(id) => (
											<Input
												id={id}
												name="teamId"
												autoComplete="off"
												required
												maxLength={20}
											/>
										)}
									</Field>
									<div className="md:col-span-2">
										<Field label={_(msg`Key file (.p8)`)}>
											{(id) => (
												<Textarea
													id={id}
													name="key"
													rows={4}
													autoComplete="off"
													required
													placeholder="-----BEGIN PRIVATE KEY-----"
												/>
											)}
										</Field>
									</div>
									<div className="flex items-center gap-3 md:col-span-2">
										<Button type="submit" disabled={apns.state !== 'idle'}>
											{current.set ? (
												<Trans>Replace the key</Trans>
											) : (
												<Trans>Upload the key</Trans>
											)}
										</Button>
										<Result result={apns.data} />
									</div>
								</apns.Form>
							) : (
								<fcm.Form method="post" className="flex flex-col gap-3">
									<input type="hidden" name="_action" value="credential-fcm" />
									<input type="hidden" name="appId" value={app.id} />
									<Field label={_(msg`Service account file (JSON)`)}>
										{(id) => (
											<Textarea
												id={id}
												name="serviceAccount"
												rows={4}
												autoComplete="off"
												required
											/>
										)}
									</Field>
									<div className="flex items-center gap-3">
										<Button type="submit" disabled={fcm.state !== 'idle'}>
											{current.set ? (
												<Trans>Replace the file</Trans>
											) : (
												<Trans>Upload the file</Trans>
											)}
										</Button>
										<Result result={fcm.data} />
									</div>
								</fcm.Form>
							)}
						</div>
					)
				})}
				{other.data && !other.data.ok ? <Result result={other.data} /> : null}
				{other.data?.ok && other.data.valid !== undefined ? (
					<p className="text-sm" role="status">
						{other.data.valid ? (
							<Trans>
								The stored credential decrypts and has the right shape.
							</Trans>
						) : (
							<Trans>
								The stored credential is missing or damaged. Upload it again.
							</Trans>
						)}
					</p>
				) : null}
			</CardContent>
		</Card>
	)
}

function BuildsCard({
	app,
	builds,
	rebuildRequired,
}: {
	app: Data['app']
	builds: Data['builds']
	rebuildRequired: boolean
}) {
	const { _, i18n } = useLingui()
	const start = useFetcher<CustomerAppAdminResult>()
	const retry = useFetcher<CustomerAppAdminResult>()
	const cancel = useFetcher<CustomerAppAdminResult>()
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Builds</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						A build is a recorded job. The pipeline reports its progress back
						here, and nothing is submitted to a store from this page.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-4">
				{rebuildRequired ? (
					<Alert>
						<AlertTitle>
							<Trans>A new build is required</Trans>
						</AlertTitle>
						<AlertDescription>
							<Trans>
								The organization moved to another data region after the last
								build.
							</Trans>
						</AlertDescription>
					</Alert>
				) : null}
				<start.Form method="post" className="flex flex-wrap items-end gap-3">
					<input type="hidden" name="_action" value="build" />
					<input type="hidden" name="appId" value={app.id} />
					<Field label={_(msg`Release name`)}>
						{(id) => (
							<Input
								id={id}
								name="release"
								required
								maxLength={40}
								placeholder="1.2.0-1"
							/>
						)}
					</Field>
					<Field label={_(msg`Platform`)}>
						{(id) => (
							<select
								id={id}
								name="platform"
								className="border-input bg-background h-9 rounded-md border px-3 text-sm"
							>
								<option value="both">{_(msg`iOS and Android`)}</option>
								<option value="ios">iOS</option>
								<option value="android">Android</option>
							</select>
						)}
					</Field>
					<Button
						type="submit"
						disabled={start.state !== 'idle' || app.status === 'archived'}
					>
						<Trans>Start a build</Trans>
					</Button>
				</start.Form>
				<Result result={start.data} />
				<Result result={retry.data} />
				<Result result={cancel.data} />
				{builds.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						<Trans>No builds yet.</Trans>
					</p>
				) : null}
				<ul className="flex flex-col gap-2">
					{builds.map((build) => (
						<li
							key={build.id}
							className="border-border flex flex-wrap items-center gap-3 rounded-md border p-2 text-sm"
						>
							<span className="font-medium">{build.release}</span>
							<span>{build.platform === 'ios' ? 'iOS' : 'Android'}</span>
							<BuildStatusBadge status={build.status} />
							<span className="text-muted-foreground text-xs">
								{i18n.date(new Date(build.createdAt), {
									dateStyle: 'medium',
									timeStyle: 'short',
								})}
								{build.attempts > 1
									? (() => {
											const attempt = build.attempts
											return ` · ${_(msg`attempt ${attempt}`)}`
										})()
									: ''}
								{build.error ? ` · ${build.error}` : ''}
							</span>
							{build.logUrl ? (
								<a
									className="text-primary underline"
									href={build.logUrl}
									target="_blank"
									rel="noopener noreferrer"
								>
									<Trans>Build log</Trans>
								</a>
							) : null}
							{build.status === 'queued' || build.status === 'running' ? (
								<cancel.Form method="post">
									<input type="hidden" name="_action" value="cancel" />
									<input type="hidden" name="appId" value={app.id} />
									<input type="hidden" name="buildId" value={build.id} />
									<Button
										type="submit"
										size="sm"
										variant="outline"
										title={_(
											msg`For a build that will never report back, for example after the pipeline token was revoked. Retry starts it again.`,
										)}
									>
										<Trans>Cancel build</Trans>
									</Button>
								</cancel.Form>
							) : null}
							{build.status === 'failed' || build.status === 'cancelled' ? (
								<retry.Form method="post">
									<input type="hidden" name="_action" value="retry" />
									<input type="hidden" name="appId" value={app.id} />
									<input type="hidden" name="release" value={build.release} />
									<Button type="submit" size="sm" variant="outline">
										<Trans>Retry</Trans>
									</Button>
								</retry.Form>
							) : null}
						</li>
					))}
				</ul>
			</CardContent>
		</Card>
	)
}

function AccountCard({ data }: { data: Data }) {
	const { _ } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	const snap = data.snapshot
	const tri = (value: boolean | null | undefined) =>
		value === null || value === undefined ? 'unknown' : value ? 'yes' : 'no'
	const expires = snap?.developerAccountExpiresAt
		? new Date(snap.developerAccountExpiresAt).toISOString().slice(0, 10)
		: ''
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Store account checks</Trans>
				</CardTitle>
				<CardDescription>
					{data.accountChecksVisibleToOrganization ? (
						<Trans>
							The organization publishes under its own developer account.
						</Trans>
					) : (
						<Trans>Published under our developer account.</Trans>
					)}
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-4">
				{data.checks.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						<Trans>Nothing has been recorded yet.</Trans>
					</p>
				) : null}
				<ul className="flex flex-col gap-3">
					{data.checks.map((check) => (
						<li
							key={check.kind}
							className="text-sm"
							data-testid={`check-${check.kind}`}
						>
							<div className="flex items-center gap-2">
								<Badge
									variant={
										check.status === 'pass'
											? 'success'
											: check.status === 'warn'
												? 'warning'
												: 'destructive'
									}
								>
									{check.status === 'pass'
										? _(msg`Pass`)
										: check.status === 'warn'
											? _(msg`Warning`)
											: _(msg`Fail`)}
								</Badge>
								<span className="font-medium">
									{CHECK_TITLE[check.kind] ? _(CHECK_TITLE[check.kind]!) : null}
								</span>
								{check.daysLeft !== null ? (
									<span className="text-muted-foreground">
										{check.daysLeft < 0
											? _(msg`expired`)
											: (() => {
													const days = check.daysLeft
													return _(msg`${days} days left`)
												})()}
									</span>
								) : null}
							</div>
							{check.steps.length > 0 ? (
								<ol className="text-muted-foreground ms-6 list-decimal">
									{check.steps.map((step) => (
										<li key={step}>
											{STEP_TEXT[step] ? _(STEP_TEXT[step]!) : step}
										</li>
									))}
								</ol>
							) : null}
						</li>
					))}
				</ul>
				<fetcher.Form method="post" className="grid gap-3 md:grid-cols-4">
					<input type="hidden" name="_action" value="account" />
					<input type="hidden" name="appId" value={data.app.id} />
					<Field label={_(msg`Developer account expires on`)}>
						{(id) => (
							<Input
								id={id}
								type="date"
								name="expiresOn"
								defaultValue={expires}
							/>
						)}
					</Field>
					{(
						[
							[
								'termsAccepted',
								_(msg`Store terms accepted`),
								snap?.termsAccepted,
							],
							[
								'paymentTermsAccepted',
								_(msg`Payment terms accepted`),
								snap?.paymentTermsAccepted,
							],
							['accessOk', _(msg`Our access works`), snap?.accessOk],
						] as const
					).map(([name, label, value]) => (
						<Field key={name} label={label}>
							{(id) => (
								<select
									id={id}
									name={name}
									defaultValue={tri(value)}
									className="border-input bg-background h-9 rounded-md border px-3 text-sm"
								>
									<option value="unknown">{_(msg`Not checked`)}</option>
									<option value="yes">{_(msg`Yes`)}</option>
									<option value="no">{_(msg`No`)}</option>
								</select>
							)}
						</Field>
					))}
					<div className="flex items-center gap-3 md:col-span-4">
						<Button type="submit" disabled={fetcher.state !== 'idle'}>
							<Trans>Record the account facts</Trans>
						</Button>
						<Result result={fetcher.data} />
					</div>
				</fetcher.Form>
			</CardContent>
		</Card>
	)
}

function StoresCard({ data }: { data: Data }) {
	const { _, i18n } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	const when = (iso: string | null) =>
		iso
			? i18n.date(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' })
			: _(msg`never`)
	const result = fetcher.data
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Stores</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Read once a day from the public store pages. A store that cannot be
						reached keeps its last known state. The first time a store whose
						link is on record lists the app, it is marked as published.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-4">
				<ul className="flex flex-col gap-3" data-testid="stores">
					{data.stores.map((store) => {
						const rating = formatRating(store.ratingX100)
						const version = store.version ?? ''
						const ratingCount = store.ratingCount
						const checkedAt = when(store.lastCheckedAt)
						const answeredAt = when(store.lastSuccessAt)
						const lastError = store.lastError ?? ''
						return (
							<li key={store.store} className="flex flex-col gap-1 text-sm">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium">{storeLabel(store.store)}</span>
									<StoreStatusBadge status={store.status} />
									{store.version ? (
										<span>{_(msg`Version ${version}`)}</span>
									) : null}
									{rating ? (
										<span className="text-muted-foreground">
											{_(msg`${rating} stars from ${ratingCount} ratings`)}
										</span>
									) : null}
								</div>
								<span className="text-muted-foreground text-xs">
									{_(
										msg`Last checked: ${checkedAt}. Last answer: ${answeredAt}.`,
									)}
								</span>
								{store.lastError ? (
									<span className="text-destructive text-xs">
										{_(
											msg`The last read failed (${lastError}); the values above are the last known ones.`,
										)}
									</span>
								) : null}
							</li>
						)
					})}
				</ul>
				<fetcher.Form method="post">
					<input type="hidden" name="_action" value="store-health" />
					<input type="hidden" name="appId" value={data.app.id} />
					<Button
						type="submit"
						size="sm"
						variant="outline"
						disabled={fetcher.state !== 'idle' || !data.app.hasIdentity}
					>
						<Trans>Check the stores now</Trans>
					</Button>
				</fetcher.Form>
				{result && !result.ok ? <Result result={result} /> : null}
				{result?.ok && result.storesChecked !== undefined ? (
					<p className="text-muted-foreground text-sm" role="status">
						{(() => {
							const checked = result.storesChecked
							const unreachable = result.storesUnreachable ?? 0
							return unreachable > 0
								? _(msg`${checked} stores read; ${unreachable} did not answer.`)
								: _(msg`${checked} stores read.`)
						})()}
					</p>
				) : null}
				<div className="flex flex-col gap-2">
					<h3 className="text-sm font-medium">
						<Trans>Latest reviews</Trans>
					</h3>
					{data.reviews.length === 0 ? (
						<p className="text-muted-foreground text-sm">
							<Trans>No reviews yet.</Trans>
						</p>
					) : (
						<ul className="flex flex-col gap-3" data-testid="reviews">
							{data.reviews.map((review) => {
								const stars = review.rating
								return (
									<li key={review.id} className="flex flex-col gap-1 text-sm">
										<div className="text-muted-foreground flex flex-wrap gap-2 text-xs">
											<span>{storeLabel(review.store)}</span>
											<span>{_(msg`${stars} of 5`)}</span>
											{review.appVersion ? (
												<span>{review.appVersion}</span>
											) : null}
											<span>
												{i18n.date(new Date(review.reviewedAt), {
													dateStyle: 'medium',
												})}
											</span>
										</div>
										{review.title ? (
											<span className="font-medium wrap-anywhere">
												{review.title}
											</span>
										) : null}
										<p className="wrap-anywhere whitespace-pre-line">
											{review.body}
										</p>
									</li>
								)
							})}
						</ul>
					)}
				</div>
			</CardContent>
		</Card>
	)
}

function LifecycleCard({ app }: { app: Data['app'] }) {
	const { _, i18n } = useLingui()
	const fetcher = useFetcher<CustomerAppAdminResult>()
	const archived = app.status === 'archived'
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Publish, archive or delete</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Mark the app as published once it is live in a store: its bundle ids
						are then frozen. An app can be deleted only before it was published.
						After that it can be archived: it stops building.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-wrap items-center gap-3">
				{app.publishedAt ? (
					<Badge variant="success">
						{(() => {
							const date = i18n.date(new Date(app.publishedAt), {
								dateStyle: 'medium',
							})
							return _(msg`Published on ${date}`)
						})()}
					</Badge>
				) : (
					<fetcher.Form method="post">
						<input type="hidden" name="_action" value="publish" />
						<input type="hidden" name="appId" value={app.id} />
						<Button type="submit" variant="outline" disabled={archived}>
							<Trans>Mark as published</Trans>
						</Button>
					</fetcher.Form>
				)}
				<fetcher.Form method="post">
					<input type="hidden" name="_action" value="archive" />
					<input type="hidden" name="appId" value={app.id} />
					<input
						type="hidden"
						name="archived"
						value={archived ? 'false' : 'true'}
					/>
					<Button type="submit" variant="outline">
						{archived ? (
							<Trans>Restore the app</Trans>
						) : (
							<Trans>Archive the app</Trans>
						)}
					</Button>
				</fetcher.Form>
				<AlertDialog>
					<AlertDialogTrigger
						render={<Button variant="destructive" disabled={app.locked} />}
					>
						<Trans>Delete the app</Trans>
					</AlertDialogTrigger>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>
								<Trans>Delete this app?</Trans>
							</AlertDialogTitle>
							<AlertDialogDescription>
								<Trans>
									Its builds and credentials are deleted with it. The
									organization’s app identity stays. This cannot be undone.
								</Trans>
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>{_(msg`Cancel`)}</AlertDialogCancel>
							<fetcher.Form method="post">
								<input type="hidden" name="_action" value="delete" />
								<input type="hidden" name="appId" value={app.id} />
								<Button type="submit" variant="destructive">
									<Trans>Delete</Trans>
								</Button>
							</fetcher.Form>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
				<Result result={fetcher.data} />
			</CardContent>
		</Card>
	)
}

export default function CustomerAppDetailRoute() {
	const { _ } = useLingui()
	const data = useLoaderData<typeof loader>()
	return (
		<div className="space-y-6">
			<PageHeader
				title={data.app.displayName}
				description={
					data.app.iosBundleId
						? `${data.organization?.name ?? ''} · ${data.app.iosBundleId}`
						: (data.organization?.name ?? '')
				}
			/>
			<p>
				<Link className="text-primary text-sm underline" to="/customer-apps">
					<Trans>All apps</Trans>
				</Link>
			</p>
			{!data.app.hasIdentity ? (
				<Alert>
					<AlertTitle>{_(msg`No app identity`)}</AlertTitle>
					<AlertDescription>
						<Trans>
							Enter the iOS bundle id and the Android package below before
							starting a build.
						</Trans>
					</AlertDescription>
				</Alert>
			) : null}
			<DetailsCard app={data.app} organization={data.organization} />
			<CredentialsCard app={data.app} credentials={data.credentials} />
			<BuildsCard
				app={data.app}
				builds={data.builds}
				rebuildRequired={data.rebuildRequired}
			/>
			<StoresCard data={data} />
			<AccountCard data={data} />
			<LifecycleCard app={data.app} />
		</div>
	)
}
