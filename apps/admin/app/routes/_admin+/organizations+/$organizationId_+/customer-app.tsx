import { Trans } from '@lingui/macro'
import { MAX_ANDROID_FINGERPRINTS } from '@repo/common/customer-app'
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
import { StatusButton } from '@repo/ui/status-button'
import { Textarea } from '@repo/ui/textarea'
import {
	Form,
	Link,
	useActionData,
	useLoaderData,
	useNavigation,
} from 'react-router'
import { action, loader, type CustomerAppField } from './customer-app.server.ts'

export { action, loader }

const ERROR_ID: Record<CustomerAppField, string> = {
	appleTeamId: 'customer-app-team-error',
	iosBundleId: 'customer-app-bundle-error',
	androidPackage: 'customer-app-package-error',
	androidSha256: 'customer-app-fingerprint-error',
}

export default function CustomerAppPage() {
	const { organization, binding, unreadable } = useLoaderData<typeof loader>()
	const actionData = useActionData<typeof action>()
	const navigation = useNavigation()
	const pending = navigation.state !== 'idle'
	const organizationName = organization.name
	const failed = actionData?.field ?? null
	const fieldProps = (field: CustomerAppField, hint?: string) => ({
		'aria-invalid': failed === field ? true : undefined,
		'aria-describedby':
			[hint, failed === field ? ERROR_ID[field] : null]
				.filter(Boolean)
				.join(' ') || undefined,
		disabled: pending,
	})
	const reason = actionData?.reason ?? null
	const errorFor = (field: CustomerAppField, message: React.ReactNode) =>
		failed === field ? (
			<p id={ERROR_ID[field]} role="alert" className="text-destructive text-sm">
				{reason === 'locked' ? (
					<Trans>
						The app was published, so its bundle ID and package can no longer
						change.
					</Trans>
				) : reason === 'taken' ? (
					<Trans>Another organization’s app already uses this ID.</Trans>
				) : reason === 'changed' ? (
					<Trans>These values changed while you were saving. Try again.</Trans>
				) : (
					message
				)}
			</p>
		) : null

	return (
		<div className="space-y-6">
			<Button
				variant="outline"
				size="sm"
				role="link"
				render={
					<Link to={`/organizations/${organization.id}`}>
						<Trans>Back to organization</Trans>
					</Link>
				}
			/>
			<header className="space-y-1">
				<h1 className="text-2xl font-semibold tracking-tight">
					<Trans>Customer app</Trans>
				</h1>
				<p className="text-muted-foreground text-sm">
					<Trans>
						Links to the {organizationName} site open its app when it is
						installed.
					</Trans>
				</p>
			</header>
			<Card>
				<CardHeader>
					<CardTitle>
						<Trans>App link files</Trans>
					</CardTitle>
					<CardDescription>
						<Trans>
							The site serves apple-app-site-association and assetlinks.json
							from these values. Use the identity of the white-label build the
							platform publishes for this organization. Leave every field empty
							to stop serving the files. Once the app is published in Customer
							apps, its bundle ID and package can no longer be changed or
							cleared. Each file is still served only while its platform’s
							signing details are set: the Apple team ID for iOS, the signing
							fingerprints for Android.
						</Trans>
					</CardDescription>
				</CardHeader>
				<CardContent>
					{unreadable ? (
						<p role="alert" className="text-destructive mb-4 text-sm">
							<Trans>
								The saved values cannot be read, so the site serves no app link
								files. Save new values or clear them.
							</Trans>
						</p>
					) : null}
					<Form method="POST" className="space-y-4">
						<div className="max-w-md space-y-2">
							<Label htmlFor="appleTeamId">
								<Trans>Apple team ID</Trans>
							</Label>
							<Input
								id="appleTeamId"
								name="appleTeamId"
								defaultValue={binding?.appleTeamId ?? ''}
								autoComplete="off"
								spellCheck={false}
								{...fieldProps('appleTeamId', 'appleTeamId-hint')}
							/>
							<p
								id="appleTeamId-hint"
								className="text-muted-foreground text-sm"
							>
								<Trans>
									10 letters and digits. Empty: no iOS file is served.
								</Trans>
							</p>
							{errorFor(
								'appleTeamId',
								<Trans>Enter the 10-character Apple team ID.</Trans>,
							)}
						</div>
						<div className="max-w-md space-y-2">
							<Label htmlFor="iosBundleId">
								<Trans>iOS bundle ID</Trans>
							</Label>
							<Input
								id="iosBundleId"
								name="iosBundleId"
								defaultValue={binding?.iosBundleId ?? ''}
								placeholder="com.example.app"
								autoComplete="off"
								spellCheck={false}
								{...fieldProps('iosBundleId')}
							/>
							{errorFor(
								'iosBundleId',
								<Trans>Enter a bundle ID such as com.example.app.</Trans>,
							)}
						</div>
						<div className="max-w-md space-y-2">
							<Label htmlFor="androidPackage">
								<Trans>Android package</Trans>
							</Label>
							<Input
								id="androidPackage"
								name="androidPackage"
								defaultValue={binding?.androidPackage ?? ''}
								autoComplete="off"
								spellCheck={false}
								{...fieldProps('androidPackage', 'androidPackage-hint')}
							/>
							<p
								id="androidPackage-hint"
								className="text-muted-foreground text-sm"
							>
								<Trans>Empty: the same as the iOS bundle ID.</Trans>
							</p>
							{errorFor(
								'androidPackage',
								<Trans>Enter a package name such as com.example.app.</Trans>,
							)}
						</div>
						<div className="max-w-xl space-y-2">
							<Label htmlFor="androidSha256">
								<Trans>Android signing certificate fingerprints</Trans>
							</Label>
							<Textarea
								id="androidSha256"
								name="androidSha256"
								rows={3}
								defaultValue={binding?.androidSha256.join('\n') ?? ''}
								spellCheck={false}
								className="font-mono text-sm"
								{...fieldProps('androidSha256', 'androidSha256-hint')}
							/>
							<p
								id="androidSha256-hint"
								className="text-muted-foreground text-sm"
							>
								<Trans>
									SHA-256, one per line, up to {MAX_ANDROID_FINGERPRINTS}.
									Include the Play app signing key. Empty: no Android file is
									served.
								</Trans>
							</p>
							{errorFor(
								'androidSha256',
								<Trans>
									Enter each fingerprint as 32 pairs of hex digits separated by
									colons.
								</Trans>,
							)}
						</div>
						<StatusButton
							type="submit"
							status={pending ? 'pending' : 'idle'}
							disabled={pending}
						>
							<Trans>Save customer app</Trans>
						</StatusButton>
					</Form>
				</CardContent>
			</Card>
		</div>
	)
}
