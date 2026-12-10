import { msg } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import {
	checkBroadcast,
	type BroadcastProblem,
} from '@repo/common/broadcast-checks'
import { parseEmailBlocks, type EmailBlock } from '@repo/common/email-blocks'
import { cn } from '@repo/ui'
import { Button } from '@repo/ui/button'
import { Input } from '@repo/ui/input'
import { Label } from '@repo/ui/label'
import { Textarea } from '@repo/ui/textarea'
import { Icon } from '@repo/ui/icon'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { BroadcastCheckDialog } from './broadcast-check-dialog.tsx'
import { useCampaignLabels } from '../i18n/campaign-labels.ts'
import { type CampaignChannel } from '../types/campaign.ts'

export interface CampaignFormProps {
	error?: string | null
	isSubmitting?: boolean
	cancelTo?: string
	showSmsProBadge?: boolean
	audienceField?: ReactNode
	/** Replaces the message textarea when the email channel is selected. */
	emailDesigner?: ReactNode
	submitLabel?: string
	submittingLabel?: string
	/** Prefills the form, for editing a saved broadcast. */
	defaults?: {
		name?: string
		channel?: CampaignChannel
		subject?: string | null
		content?: string
		/** A push only: the site page it opens. */
		pushPath?: string | null
	}
	/** The channels offered (default email and SMS; organizations add push). */
	channels?: readonly CampaignChannel[]
	/** The channel cannot change (editing a saved broadcast). */
	lockChannel?: boolean
	/** Rendered before the main submit button, e.g. a second submit. */
	secondaryAction?: ReactNode
	/**
	 * Check the message when the main button is pressed and show what is wrong
	 * before it posts (default on). A submit button with an `intent` (save
	 * draft, preview) is never checked.
	 */
	checkBeforeSend?: boolean
	/** Offer "Send a test" (email only): posts `intent=test_send`. */
	canTestSend?: boolean
	/** What the last test send said. */
	testResult?: { ok: boolean; message: string } | null
}

export function CampaignForm({
	error,
	isSubmitting = false,
	cancelTo,
	showSmsProBadge = true,
	audienceField,
	emailDesigner,
	submitLabel,
	submittingLabel,
	defaults,
	channels: offeredChannels = ['email', 'sms'],
	lockChannel = false,
	secondaryAction,
	checkBeforeSend = true,
	canTestSend = false,
	testResult,
}: CampaignFormProps) {
	const { _ } = useLingui()
	const { channelLabel } = useCampaignLabels()
	const [channel, setChannel] = useState<CampaignChannel>(
		defaults?.channel ?? 'email',
	)
	const [smsContent, setSmsContent] = useState(
		defaults?.channel === 'sms' ? (defaults.content ?? '') : '',
	)
	const [emailContent, setEmailContent] = useState(
		defaults?.channel === 'email' ? (defaults.content ?? '') : '',
	)
	const [pushTitle, setPushTitle] = useState(
		defaults?.channel === 'push' ? (defaults.subject ?? '') : '',
	)
	const [pushContent, setPushContent] = useState(
		defaults?.channel === 'push' ? (defaults.content ?? '') : '',
	)
	// Kept here, not in the field: switching channel unmounts the push fields.
	const [pushPath, setPushPath] = useState(defaults?.pushPath ?? '')

	const rootRef = useRef<HTMLDivElement>(null)
	const bypassRef = useRef(false)
	const submitRef = useRef<HTMLButtonElement>(null)
	const [problems, setProblems] = useState<BroadcastProblem[]>([])
	const [checkedBlocks, setCheckedBlocks] = useState<EmailBlock[]>([])
	const [checkOpen, setCheckOpen] = useState(false)

	useEffect(() => {
		const form = rootRef.current?.closest('form')
		if (!form || !checkBeforeSend) return
		const onSubmit = (event: SubmitEvent) => {
			if (bypassRef.current) {
				bypassRef.current = false
				return
			}
			const submitter = event.submitter as HTMLButtonElement | null
			if (submitter?.name === 'intent') return
			const data = new FormData(form)
			const field = (name: string) => {
				const value = data.get(name)
				return typeof value === 'string' ? value : ''
			}
			const rawChannel = field('channel')
			const formChannel =
				rawChannel === 'sms' || rawChannel === 'push' ? rawChannel : 'email'
			let blocks: EmailBlock[] = []
			const raw = field('blocks')
			if (formChannel === 'email' && raw) {
				blocks = parseEmailBlocks(raw)
			}
			const found = checkBroadcast({
				channel: formChannel,
				subject: field('subject'),
				content: field('content'),
				blocks,
				hasOffer: false,
				usesCouponTag: false,
				audienceCount: null,
			})
			if (found.length === 0) return
			event.preventDefault()
			setProblems(found)
			setCheckedBlocks(blocks)
			setCheckOpen(true)
		}
		form.addEventListener('submit', onSubmit)
		return () => form.removeEventListener('submit', onSubmit)
	}, [checkBeforeSend])

	const channelIcons = {
		email: 'mail',
		sms: 'smartphone',
		push: 'bell',
	} as const
	const channels = offeredChannels.map((value) => ({
		value,
		icon: channelIcons[value],
	}))

	const resolvedSubmitLabel = submitLabel ?? _(msg`Send now`)
	const resolvedSubmittingLabel = submittingLabel ?? _(msg`Sending...`)

	return (
		<div ref={rootRef} className="space-y-6">
			{/* The first submit button in the form is the one Enter presses. It
			    is this hidden one, which posts the main action (no intent), so the
			    visible Save draft and Send a test buttons can keep their natural
			    tab order. */}
			<button
				type="submit"
				hidden
				tabIndex={-1}
				aria-hidden="true"
				disabled={isSubmitting}
			/>
			<BroadcastCheckDialog
				open={checkOpen}
				onOpenChange={setCheckOpen}
				problems={problems}
				blocks={checkedBlocks}
				onSendAnyway={() => {
					setCheckOpen(false)
					bypassRef.current = true
					rootRef.current
						?.closest('form')
						?.requestSubmit(submitRef.current ?? undefined)
				}}
			/>
			{error ? <p className="text-destructive text-sm">{error}</p> : null}
			{testResult ? (
				<p
					role="status"
					className={
						testResult.ok ? 'text-success text-sm' : 'text-destructive text-sm'
					}
				>
					{testResult.message}
				</p>
			) : null}

			<div className="space-y-2">
				<Label>{_(msg`Channel`)}</Label>
				<input type="hidden" name="channel" value={channel} />
				<div className="inline-flex rounded-lg border p-1">
					{channels.map((option) => (
						<button
							key={option.value}
							type="button"
							disabled={lockChannel && option.value !== channel}
							onClick={() => setChannel(option.value)}
							className={cn(
								'flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
								channel === option.value
									? 'bg-muted text-foreground'
									: 'text-muted-foreground hover:text-foreground',
							)}
						>
							<Icon name={option.icon} className="size-4" />
							<span>{channelLabel(option.value)}</span>
							{showSmsProBadge && option.value === 'sms' ? (
								<span className="text-muted-foreground text-[10px] font-normal tracking-wide uppercase">
									{_(msg`Pro`)}
								</span>
							) : null}
						</button>
					))}
				</div>
			</div>

			<div className="space-y-5 rounded-lg border p-5">
				{audienceField}

				<div className="space-y-2">
					<Label htmlFor="name">{_(msg`Campaign name`)}</Label>
					<Input
						id="name"
						name="name"
						defaultValue={defaults?.name}
						placeholder={_(msg`Summer promo`)}
						required
					/>
				</div>

				{channel === 'email' ? (
					<div className="space-y-2">
						<Label htmlFor="subject">{_(msg`Subject`)}</Label>
						<Input
							id="subject"
							name="subject"
							defaultValue={defaults?.subject ?? undefined}
							placeholder={_(msg`Check out our new summer menu`)}
							required
						/>
					</div>
				) : null}

				{channel === 'push' ? (
					<PushFields
						title={pushTitle}
						onTitleChange={setPushTitle}
						content={pushContent}
						onContentChange={setPushContent}
						path={pushPath}
						onPathChange={setPushPath}
					/>
				) : channel === 'email' && emailDesigner ? (
					<div className="space-y-2">
						<Label>{_(msg`Email design`)}</Label>
						{emailDesigner}
					</div>
				) : (
					<div className="space-y-2">
						<div className="flex items-center justify-between gap-4">
							<Label htmlFor="content">{_(msg`Message`)}</Label>
							{channel === 'sms' ? (
								<span className="text-muted-foreground text-xs">
									{smsContent.length} / 1600
								</span>
							) : (
								<span className="text-muted-foreground text-xs">
									{'{{name}}'} {_(msg`supported`)}
								</span>
							)}
						</div>
						{channel === 'sms' ? (
							<Textarea
								id="content"
								name="content"
								value={smsContent}
								onChange={(e) => setSmsContent(e.target.value.slice(0, 1600))}
								maxLength={1600}
								placeholder={_(msg`Write your text message`)}
								className="min-h-45 resize-y"
								required
							/>
						) : (
							<Textarea
								id="content"
								name="content"
								value={emailContent}
								onChange={(e) => setEmailContent(e.target.value)}
								placeholder={_(
									msg`Write your email. Use {{name}} to personalize.`,
								)}
								className="min-h-45 resize-y"
								required
							/>
						)}
					</div>
				)}
			</div>

			<div className="flex items-center justify-between gap-3">
				{cancelTo ? (
					<Button
						type="button"
						variant="ghost"
						render={<Link to={cancelTo} />}
						disabled={isSubmitting}
					>
						{_(msg`Cancel`)}
					</Button>
				) : (
					<span />
				)}
				<div className="flex items-center gap-2">
					{secondaryAction}
					{canTestSend && channel === 'email' ? (
						<Button
							type="submit"
							name="intent"
							value="test_send"
							variant="outline"
							disabled={isSubmitting}
						>
							{_(msg`Send a test`)}
						</Button>
					) : null}
					<Button
						ref={submitRef}
						type="submit"
						disabled={isSubmitting}
						className="gap-2"
					>
						{isSubmitting ? (
							<>
								<Icon name="loader" className="size-4 animate-spin" />
								{resolvedSubmittingLabel}
							</>
						) : (
							<>
								<Icon name="send" className="size-4" />
								{resolvedSubmitLabel}
							</>
						)}
					</Button>
				</div>
			</div>
		</div>
	)
}

/**
 * A push: the title travels as `subject`, the message as `content`. Both are
 * sent exactly as written, so the form says merge tags are not allowed (the
 * pre-send check refuses them).
 */
function PushFields({
	title,
	onTitleChange,
	content,
	onContentChange,
	path,
	onPathChange,
}: {
	title: string
	onTitleChange: (value: string) => void
	content: string
	onContentChange: (value: string) => void
	path: string
	onPathChange: (value: string) => void
}) {
	const { _ } = useLingui()
	return (
		<>
			<p className="text-muted-foreground text-sm">
				{_(
					msg`Goes to the phones of customers who turned on marketing notifications in your app. The text is sent exactly as written: notifications pass through Apple and Google, so merge tags such as names are not allowed.`,
				)}
			</p>
			<div className="space-y-2">
				<div className="flex items-center justify-between gap-4">
					<Label htmlFor="subject">{_(msg`Title`)}</Label>
					<span id="subject-count" className="text-muted-foreground text-xs">
						{title.length} / 80
					</span>
				</div>
				<Input
					id="subject"
					name="subject"
					value={title}
					onChange={(e) => onTitleChange(e.target.value.slice(0, 80))}
					maxLength={80}
					aria-describedby="subject-count"
					placeholder={_(msg`Something new for you`)}
					required
				/>
			</div>
			<div className="space-y-2">
				<div className="flex items-center justify-between gap-4">
					<Label htmlFor="content">{_(msg`Message`)}</Label>
					<span id="content-count" className="text-muted-foreground text-xs">
						{content.length} / 240
					</span>
				</div>
				<Textarea
					id="content"
					name="content"
					value={content}
					onChange={(e) => onContentChange(e.target.value.slice(0, 240))}
					maxLength={240}
					aria-describedby="content-count"
					placeholder={_(msg`Open the app to see what's new.`)}
					className="min-h-24 resize-y"
					required
				/>
			</div>
			<div className="space-y-2">
				<Label htmlFor="pushPath">{_(msg`Opens page (optional)`)}</Label>
				<Input
					id="pushPath"
					name="pushPath"
					value={path}
					onChange={(e) => onPathChange(e.target.value)}
					placeholder="/menu"
					dir="ltr"
					autoComplete="off"
					spellCheck={false}
					aria-describedby="pushPath-help"
					className="font-mono"
				/>
				<p id="pushPath-help" className="text-muted-foreground text-xs">
					{_(
						msg`A page of your site, such as /menu. Leave it empty to open the app.`,
					)}
				</p>
			</div>
		</>
	)
}
