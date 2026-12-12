import { getFormProps, useForm } from '@conform-to/react'
import { getZodConstraint, parseWithZod } from '@conform-to/zod/v4'
import { type MessageDescriptor } from '@lingui/core'
import { msg, Trans } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import {
	formatRating,
	INVITE_BANNER_TEXT_MAX,
	INVITE_PLACEMENTS,
	type InvitePlacement,
} from '@repo/common/customer-app'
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
import { Switch } from '@repo/ui/switch'
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@repo/ui/table'
import {
	type ActionFunctionArgs,
	type LoaderFunctionArgs,
	useFetcher,
	useLoaderData,
} from 'react-router'
import { z } from 'zod'
import { requireCustomerAppAccess } from '#app/utils/customer-apps/access.server.ts'
import {
	accountCheckTitle,
	accountStepText,
} from '#app/utils/customer-apps/alerts.ts'
import { updateInviteSettings } from '#app/utils/customer-apps/invites.server.ts'
import { loadCustomerAppView } from '#app/utils/customer-apps/view.server.ts'

/**
 * Marketing, Customer app: the organization's branded app as its stores see
 * it (status, version, rating, when each store was last read), the developer
 * account checks when it publishes under its own account, and the "Get the
 * app" invitations on its website: switches, banner text and tap counts for
 * the last 30 days. Behind `customer_app.enabled`; reading needs
 * `read:settings:any`, changing needs `update:settings:any`. The platform
 * builds and publishes the app (Admin, Customer apps).
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
	const access = await requireCustomerAppAccess(request, params.orgSlug)
	const view = await loadCustomerAppView(access.organization.id)
	if (!view) throw new Response('Not Found', { status: 404 })
	return { view, canWrite: access.canWrite }
}

export async function action({ request, params }: ActionFunctionArgs) {
	const access = await requireCustomerAppAccess(request, params.orgSlug, {
		write: true,
	})
	const submission = parseWithZod(await request.formData(), {
		schema: InviteFormSchema,
	})
	if (submission.status !== 'success') {
		return { ok: false as const, result: submission.reply(), cachePurged: true }
	}
	const result = await updateInviteSettings({
		organizationId: access.organization.id,
		settings: submission.value,
	})
	if (!result.ok && result.code === 'not_found') {
		throw new Response('Not Found', { status: 404 })
	}
	if (!result.ok) {
		return {
			ok: false as const,
			result: submission.reply({ formErrors: [result.message] }),
			cachePurged: true,
		}
	}
	return {
		ok: true as const,
		result: submission.reply(),
		cachePurged: result.cachePurged,
	}
}

/** The invitation form: an unchecked switch sends nothing, an empty text is the default. */
const InviteFormSchema = z.object({
	banner: z.boolean().default(false),
	footer: z.boolean().default(false),
	bannerText: z.string().trim().max(INVITE_BANNER_TEXT_MAX).default(''),
})

const PLACEMENT_LABELS = {
	banner: msg`Phone banner`,
	footer: msg`Website footer`,
	block: msg`Page section`,
	print: msg`Printed QR code`,
} satisfies Record<InvitePlacement, MessageDescriptor>

function storeName(
	store: 'app_store' | 'play_store',
	_: (descriptor: MessageDescriptor) => string,
) {
	return store === 'app_store' ? _(msg`App Store`) : _(msg`Google Play`)
}

function StoresCard() {
	const { _, i18n } = useLingui()
	const { view } = useLoaderData<typeof loader>()
	const statusLabel = (status: 'live' | 'removed' | 'unknown') =>
		status === 'live'
			? _(msg`Live`)
			: status === 'removed'
				? _(msg`Removed`)
				: _(msg`Not live yet`)
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>In the stores</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Read from each store once a day. When a store cannot be reached, the
						last known state stays.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent>
				<ul className="flex flex-col gap-3" data-testid="customer-app-stores">
					{view.stores.map((store) => {
						const rating = formatRating(store.ratingX100)
						const version = store.version ?? ''
						const ratingCount = store.ratingCount
						const checkedAt = store.lastCheckedAt
							? i18n.date(new Date(store.lastCheckedAt), {
									dateStyle: 'medium',
									timeStyle: 'short',
								})
							: null
						return (
							<li
								key={store.store}
								className="flex flex-col gap-1 rounded-md border p-3"
							>
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium">
										{storeName(store.store, _)}
									</span>
									<Badge
										variant={store.status === 'live' ? 'success' : 'outline'}
									>
										{statusLabel(store.status)}
									</Badge>
									{store.version ? (
										<span className="text-muted-foreground text-sm">
											{_(msg`Version ${version}`)}
										</span>
									) : null}
									{rating ? (
										<span className="text-muted-foreground text-sm">
											{_(msg`${rating} stars from ${ratingCount} ratings`)}
										</span>
									) : null}
								</div>
								{checkedAt ? (
									<p className="text-muted-foreground text-xs">
										{_(msg`Last checked ${checkedAt}`)}
										{store.lastError ? (
											<>
												{' '}
												{store.lastError === 'not_found' ? (
													<Trans>
														The store did not list the app at the last check;
														this is the last known state.
													</Trans>
												) : (
													<Trans>
														The store could not be reached; this is the last
														known state.
													</Trans>
												)}
											</>
										) : null}
									</p>
								) : (
									<p className="text-muted-foreground text-xs">
										<Trans>Not checked yet.</Trans>
									</p>
								)}
								{store.status === 'live' && !store.url ? (
									<p className="text-muted-foreground text-xs">
										<Trans>
											The store link is not on record yet, so the website does
											not show this store.
										</Trans>
									</p>
								) : null}
								{store.url ? (
									<a
										className="text-primary text-sm underline"
										href={store.url}
										target="_blank"
										rel="noreferrer"
									>
										<Trans>Open the store page</Trans>
									</a>
								) : null}
							</li>
						)
					})}
				</ul>
			</CardContent>
		</Card>
	)
}

function AccountCard() {
	const { _ } = useLingui()
	const { view } = useLoaderData<typeof loader>()
	if (view.accountChecks === null) return null
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Developer account</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Your app is published under your own developer account. You get a
						notice 30 and 7 days before it expires.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent>
				{view.accountChecks.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						<Trans>Nothing has been checked yet.</Trans>
					</p>
				) : (
					<ul className="flex flex-col gap-3" data-testid="account-checks">
						{view.accountChecks.map((check) => {
							const daysLeft = check.daysLeft ?? 0
							return (
								<li key={check.kind} className="flex flex-col gap-1 text-sm">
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
										<span>{accountCheckTitle(check.kind, _)}</span>
										{check.kind === 'developer_account' &&
										check.daysLeft !== null &&
										check.status !== 'pass' ? (
											<span className="text-muted-foreground">
												{check.daysLeft < 0
													? _(msg`Expired`)
													: _(msg`${daysLeft} days left`)}
											</span>
										) : null}
									</div>
									{check.steps.length > 0 ? (
										<ol className="text-muted-foreground ms-6 list-decimal">
											{check.steps.map((step) => (
												<li key={step}>{accountStepText(step, _)}</li>
											))}
										</ol>
									) : null}
								</li>
							)
						})}
					</ul>
				)}
			</CardContent>
		</Card>
	)
}

function InviteCard() {
	const { _ } = useLingui()
	const { view, canWrite } = useLoaderData<typeof loader>()
	const fetcher = useFetcher<typeof action>()
	const [form, fields] = useForm({
		id: 'customer-app-invites',
		constraint: getZodConstraint(InviteFormSchema),
		lastResult: fetcher.data?.result,
		shouldRevalidate: 'onInput',
		onValidate({ formData }) {
			return parseWithZod(formData, { schema: InviteFormSchema })
		},
	})
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Invite website visitors</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						The banner shows on phones from the second visit, never inside the
						app, and a visitor can hide it for 30 days. You can also add a Get
						the app section to any page in Website, Pages.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent>
				<fetcher.Form
					method="post"
					className="flex flex-col gap-4"
					{...getFormProps(form)}
				>
					<div className="flex items-center justify-between gap-4">
						<Label htmlFor={fields.banner.id}>
							<Trans>Phone banner</Trans>
						</Label>
						<Switch
							id={fields.banner.id}
							name={fields.banner.name}
							defaultChecked={view.invite.banner}
							disabled={!canWrite}
						/>
					</div>
					<div className="flex items-center justify-between gap-4">
						<Label htmlFor={fields.footer.id}>
							<Trans>Website footer</Trans>
						</Label>
						<Switch
							id={fields.footer.id}
							name={fields.footer.name}
							defaultChecked={view.invite.footer}
							disabled={!canWrite}
						/>
					</div>
					<div className="flex flex-col gap-1">
						<Label htmlFor={fields.bannerText.id}>
							<Trans>Banner text</Trans>
						</Label>
						<Input
							id={fields.bannerText.id}
							name={fields.bannerText.name}
							defaultValue={view.invite.bannerText}
							maxLength={INVITE_BANNER_TEXT_MAX}
							placeholder={_(msg`Get our app`)}
							disabled={!canWrite}
							aria-invalid={fields.bannerText.errors ? true : undefined}
							aria-describedby={
								fields.bannerText.errors
									? fields.bannerText.errorId
									: fields.bannerText.descriptionId
							}
						/>
						<p
							id={fields.bannerText.descriptionId}
							className="text-muted-foreground text-xs"
						>
							<Trans>
								Leave empty to use the default text in each language.
							</Trans>
						</p>
						{fields.bannerText.errors ? (
							<p
								id={fields.bannerText.errorId}
								className="text-destructive text-xs"
								role="alert"
							>
								<Trans>Use at most {INVITE_BANNER_TEXT_MAX} characters.</Trans>
							</p>
						) : null}
					</div>
					{canWrite ? (
						<div className="flex items-center gap-3">
							<Button type="submit" disabled={fetcher.state !== 'idle'}>
								<Trans>Save</Trans>
							</Button>
							{fetcher.data?.ok && fetcher.data.cachePurged ? (
								<span className="text-muted-foreground text-sm" role="status">
									<Trans>Saved.</Trans>
								</span>
							) : null}
							{fetcher.data?.ok && !fetcher.data.cachePurged ? (
								<span className="text-muted-foreground text-sm" role="status">
									<Trans>
										Saved. Your website may show the previous setting for up to
										a day; save again to retry the refresh.
									</Trans>
								</span>
							) : null}
							{fetcher.data && !fetcher.data.ok ? (
								<span className="text-destructive text-sm" role="alert">
									<Trans>Check the values and try again.</Trans>
								</span>
							) : null}
						</div>
					) : null}
				</fetcher.Form>
			</CardContent>
		</Card>
	)
}

function TapsCard() {
	const { _ } = useLingui()
	const { view } = useLoaderData<typeof loader>()
	const total = (placement: string, store: string) =>
		view.taps.find(
			(entry) => entry.placement === placement && entry.store === store,
		)?.total ?? 0
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					<Trans>Taps in the last 30 days</Trans>
				</CardTitle>
				<CardDescription>
					<Trans>
						Counted per place and store, with nothing about the visitor. A
						printed QR code counts when it leads to /get-app?p=print on your
						site.
					</Trans>
				</CardDescription>
			</CardHeader>
			<CardContent>
				<Table data-testid="tap-counts">
					<TableHeader>
						<TableRow>
							<TableHead>{_(msg`Where`)}</TableHead>
							<TableHead className="text-end">
								{storeName('app_store', _)}
							</TableHead>
							<TableHead className="text-end">
								{storeName('play_store', _)}
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{INVITE_PLACEMENTS.map((placement) => (
							<TableRow key={placement}>
								<TableCell>{_(PLACEMENT_LABELS[placement])}</TableCell>
								<TableCell className="text-end tabular-nums">
									{total(placement, 'app_store')}
								</TableCell>
								<TableCell className="text-end tabular-nums">
									{total(placement, 'play_store')}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</CardContent>
		</Card>
	)
}

export default function CustomerAppPage() {
	const { _ } = useLingui()
	const { view } = useLoaderData<typeof loader>()
	const nothingLive = !view.stores.some((store) => store.live)
	const displayName = view.displayName
	return (
		<div className="flex flex-col gap-6">
			<PageHeader
				title={_(msg`Customer app`)}
				description={_(
					msg`${displayName}: your branded app for customers. Our team builds and publishes it.`,
				)}
			/>
			{nothingLive ? (
				<Alert>
					<AlertTitle>
						<Trans>Nothing shows on your website yet</Trans>
					</AlertTitle>
					<AlertDescription>
						<Trans>
							The invitations appear once your app is live in a store, and each
							one shows only the stores where it is live.
						</Trans>
					</AlertDescription>
				</Alert>
			) : null}
			<StoresCard />
			<AccountCard />
			<InviteCard />
			<TapsCard />
		</div>
	)
}
