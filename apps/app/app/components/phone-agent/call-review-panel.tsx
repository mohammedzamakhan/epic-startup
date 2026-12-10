import { Trans, msg, plural } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import {
	CALL_REVIEW_NOTE_MAX,
	CALL_REVIEW_REASONS,
	type CallReviewReason,
	type CallReviewVerdict,
} from '@repo/phone-agent'
import { Button } from '@repo/ui/button'
import { Icon } from '@repo/ui/icon'
import { Textarea } from '@repo/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@repo/ui/toggle-group'
import { useId, useRef, useState } from 'react'
import { phoneCallsErrorMessage } from '#app/hooks/use-phone-calls.ts'
import {
	type CallReview,
	type CallReviewSet,
	callReviewSetSchema,
	REVIEW_REASON_LABELS,
	REVIEW_VERDICT_LABELS,
} from './call-data.ts'

type CallsClient = (path: string, init?: RequestInit) => Promise<unknown>

type Draft = {
	verdict: CallReviewVerdict | null
	reasons: CallReviewReason[]
	note: string
}

function draftFrom(review: CallReview | undefined): Draft {
	return {
		verdict: review?.verdict ?? null,
		reasons: review?.reasons ?? [],
		note: review?.note ?? '',
	}
}

/**
 * The signed-in member's judgement of how the agent handled a call, plus what
 * the rest of the team said. Notes stay in the call's region; App never sees
 * them. Members who can delete calls may remove anyone's review (a member who
 * left cannot clear their own).
 */
export function CallReviewPanel({
	callId,
	reviews,
	canUpdate,
	canDelete = false,
	request,
	onChanged,
}: {
	callId: string
	reviews: CallReview[]
	canUpdate: boolean
	canDelete?: boolean
	request: CallsClient
	/** The current reviews and rollup from tenant-api; `removedReviewId` when someone else's was removed. */
	onChanged: (set: CallReviewSet, removedReviewId?: string) => void
}) {
	const { _, i18n } = useLingui()
	const noteId = useId()
	const headingRef = useRef<HTMLHeadingElement>(null)
	const mine = reviews.find((review) => review.mine)
	const others = reviews.filter((review) => !review.mine)
	const [draft, setDraft] = useState<Draft>(() => draftFrom(mine))
	const [pending, setPending] = useState(false)
	// Blocks a second request before React re-renders with `pending`.
	const inFlight = useRef(false)
	const [error, setError] = useState<string | null>(null)
	const [status, setStatus] = useState<string | null>(null)

	const stored = draftFrom(mine)
	const dirty =
		draft.verdict !== stored.verdict ||
		draft.note.trim() !== stored.note ||
		draft.reasons.length !== stored.reasons.length ||
		draft.reasons.some((reason) => !stored.reasons.includes(reason))
	const needsReason =
		draft.verdict === 'needs_improvement' && draft.reasons.length === 0
	const canSave = canUpdate && draft.verdict !== null && dirty && !needsReason

	const edit = (change: (current: Draft) => Draft) => {
		setStatus(null)
		setDraft(change)
	}

	const send = async (
		path: string,
		init: RequestInit,
		failure: string,
	): Promise<CallReviewSet | null> => {
		if (inFlight.current) return null
		inFlight.current = true
		setPending(true)
		setError(null)
		setStatus(null)
		try {
			return callReviewSetSchema.parse(await request(path, init))
		} catch (cause) {
			setError(phoneCallsErrorMessage(cause, failure))
			return null
		} finally {
			inFlight.current = false
			setPending(false)
		}
	}

	const save = async () => {
		if (!canSave || pending || !draft.verdict) return
		const set = await send(
			`/${encodeURIComponent(callId)}/review`,
			{
				method: 'PUT',
				body: JSON.stringify({
					verdict: draft.verdict,
					reasons: draft.verdict === 'good' ? [] : draft.reasons,
					note: draft.note.trim() || null,
					transcriptOffset: mine?.transcriptOffset ?? null,
				}),
			},
			_(msg`Could not save your review. Try again.`),
		)
		if (!set) return
		setDraft(draftFrom(set.reviews.find((review) => review.mine)))
		setStatus(_(msg`Review saved.`))
		onChanged(set)
	}

	const remove = async () => {
		if (pending) return
		const set = await send(
			`/${encodeURIComponent(callId)}/review`,
			{ method: 'DELETE' },
			_(msg`Could not remove your review. Try again.`),
		)
		if (!set) return
		setDraft(draftFrom(undefined))
		setStatus(_(msg`Review removed.`))
		onChanged(set)
		// The button that had focus is gone; keep keyboard users in the panel.
		headingRef.current?.focus()
	}

	const removeOther = async (reviewId: string) => {
		if (pending) return
		const set = await send(
			`/${encodeURIComponent(callId)}/reviews/${encodeURIComponent(reviewId)}`,
			{ method: 'DELETE' },
			_(msg`Could not remove that review. Try again.`),
		)
		if (!set) return
		setStatus(_(msg`Review removed.`))
		onChanged(set, reviewId)
		headingRef.current?.focus()
	}

	const otherNeedsWork = others.filter(
		(review) => review.verdict === 'needs_improvement',
	).length
	const otherGood = others.length - otherNeedsWork
	const othersSummary = new Intl.ListFormat(i18n.locale, {
		type: 'conjunction',
	}).format(
		[
			otherGood
				? _(
						plural(otherGood, {
							one: '# said it was handled well',
							other: '# said it was handled well',
						}),
					)
				: null,
			otherNeedsWork
				? _(
						plural(otherNeedsWork, {
							one: '# said it needs work',
							other: '# said it needs work',
						}),
					)
				: null,
		].filter((part): part is string => part !== null),
	)
	const myVerdict = mine ? _(REVIEW_VERDICT_LABELS[mine.verdict]) : ''

	return (
		<section
			aria-labelledby={`${noteId}-heading`}
			className="flex flex-col gap-3 rounded-lg border p-4"
		>
			<div className="flex flex-col gap-1">
				<h3
					id={`${noteId}-heading`}
					ref={headingRef}
					tabIndex={-1}
					className="focus-visible:ring-ring rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
				>
					<Trans>How did the agent do?</Trans>
				</h3>
				<p className="text-muted-foreground text-xs">
					<Trans>
						Your review helps the team see which calls to learn from. Only your
						team sees it.
					</Trans>
				</p>
			</div>

			{canUpdate ? (
				<>
					<ToggleGroup
						aria-label={_(msg`Your verdict`)}
						value={draft.verdict ? [draft.verdict] : []}
						onValueChange={(next) => {
							const picked = next[0]
							if (picked === 'good' || picked === 'needs_improvement') {
								edit((current) => ({
									...current,
									verdict: picked,
									reasons: picked === 'good' ? [] : current.reasons,
								}))
							}
						}}
						variant="segmented"
						disabled={pending}
					>
						<ToggleGroupItem value="good">
							<Icon name="smile" />
							{_(REVIEW_VERDICT_LABELS.good)}
						</ToggleGroupItem>
						<ToggleGroupItem value="needs_improvement">
							<Icon name="frown" />
							{_(REVIEW_VERDICT_LABELS.needs_improvement)}
						</ToggleGroupItem>
					</ToggleGroup>

					{draft.verdict === 'needs_improvement' ? (
						<fieldset className="flex flex-col gap-2">
							<legend className="mb-2 text-xs font-medium">
								<Trans>What went wrong?</Trans>
							</legend>
							<div className="flex flex-wrap gap-2">
								{CALL_REVIEW_REASONS.map((reason) => {
									const active = draft.reasons.includes(reason)
									return (
										<Button
											key={reason}
											type="button"
											size="sm"
											variant={active ? 'secondary' : 'outline'}
											aria-pressed={active}
											disabled={pending}
											onClick={() =>
												edit((current) => ({
													...current,
													reasons: active
														? current.reasons.filter((r) => r !== reason)
														: [...current.reasons, reason],
												}))
											}
										>
											{active ? <Icon name="check" /> : null}
											{_(REVIEW_REASON_LABELS[reason])}
										</Button>
									)
								})}
							</div>
							{needsReason ? (
								<p className="text-muted-foreground text-xs">
									<Trans>Choose at least one reason.</Trans>
								</p>
							) : null}
						</fieldset>
					) : null}

					{draft.verdict ? (
						<div className="flex flex-col gap-1.5">
							<label htmlFor={noteId} className="text-xs font-medium">
								<Trans>Note (optional)</Trans>
							</label>
							<Textarea
								id={noteId}
								value={draft.note}
								maxLength={CALL_REVIEW_NOTE_MAX}
								rows={3}
								// Read-only, not disabled, so a focused note keeps focus
								// while the review saves; edits wait for the answer.
								readOnly={pending}
								onChange={(event) => {
									const note = event.target.value
									edit((current) => ({ ...current, note }))
								}}
							/>
						</div>
					) : null}

					<div className="flex flex-wrap items-center gap-2">
						{/* aria-disabled keeps focus on the button while a request runs. */}
						<Button
							size="sm"
							aria-disabled={!canSave || pending}
							onClick={() => void save()}
						>
							{mine ? <Trans>Update review</Trans> : <Trans>Save review</Trans>}
						</Button>
						{mine ? (
							<Button
								size="sm"
								variant="ghost"
								aria-disabled={pending}
								onClick={() => void remove()}
							>
								<Trans>Remove my review</Trans>
							</Button>
						) : null}
					</div>
				</>
			) : mine ? (
				<p className="text-sm">
					<Trans>You said: {myVerdict}</Trans>
				</p>
			) : null}

			<p role="status" className="text-muted-foreground text-xs empty:hidden">
				{status}
			</p>

			{others.length ? (
				<div className="flex flex-col gap-2 border-t pt-3">
					<p className="text-muted-foreground text-xs">
						<Trans>Others: {othersSummary}</Trans>
					</p>
					<ul className="flex flex-col gap-2">
						{others
							.filter(
								(review) =>
									canDelete || review.reasons.length > 0 || review.note,
							)
							.map((review) => (
								<li
									key={review.id}
									className="bg-muted flex items-start justify-between gap-2 rounded-md px-3 py-2 text-sm"
								>
									<div className="flex min-w-0 flex-col gap-1">
										<span className="text-xs font-medium">
											{review.reasons.length
												? review.reasons
														.map((reason) => _(REVIEW_REASON_LABELS[reason]))
														.join(', ')
												: _(REVIEW_VERDICT_LABELS[review.verdict])}
										</span>
										{review.note ? (
											<span className="leading-relaxed whitespace-pre-wrap">
												{review.note}
											</span>
										) : null}
									</div>
									{canDelete ? (
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label={_(msg`Remove this review`)}
											aria-disabled={pending}
											onClick={() => void removeOther(review.id)}
										>
											<Icon name="trash-2" />
										</Button>
									) : null}
								</li>
							))}
					</ul>
				</div>
			) : null}

			{error ? (
				<p role="alert" className="text-destructive text-sm">
					{error}
				</p>
			) : null}
		</section>
	)
}
