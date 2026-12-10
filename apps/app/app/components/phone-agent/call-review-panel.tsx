import { Trans, msg } from '@lingui/macro'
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
import { useId, useState } from 'react'
import { phoneCallsErrorMessage } from '#app/hooks/use-phone-calls.ts'
import {
	type CallReview,
	callReviewSchema,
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

/** Worst verdict among the reviews, as the call list shows it. */
export function reviewVerdictOf(reviews: CallReview[]) {
	if (reviews.some((review) => review.verdict === 'needs_improvement')) {
		return 'needs_improvement' as const
	}
	return reviews.length ? ('good' as const) : null
}

/**
 * The signed-in member's judgement of how the agent handled a call, plus what
 * the rest of the team said. Notes stay in the call's region; App never sees
 * them.
 */
export function CallReviewPanel({
	callId,
	reviews,
	canUpdate,
	request,
	onChanged,
}: {
	callId: string
	reviews: CallReview[]
	canUpdate: boolean
	request: CallsClient
	onChanged: (reviews: CallReview[]) => void
}) {
	const { _ } = useLingui()
	const noteId = useId()
	const mine = reviews.find((review) => review.mine)
	const others = reviews.filter((review) => !review.mine)
	const [draft, setDraft] = useState<Draft>(() => draftFrom(mine))
	const [pending, setPending] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [saved, setSaved] = useState(false)

	const stored = draftFrom(mine)
	const dirty =
		draft.verdict !== stored.verdict ||
		draft.note.trim() !== stored.note ||
		draft.reasons.length !== stored.reasons.length ||
		draft.reasons.some((reason) => !stored.reasons.includes(reason))
	const needsReason =
		draft.verdict === 'needs_improvement' && draft.reasons.length === 0
	const canSave = canUpdate && draft.verdict !== null && dirty && !needsReason

	const save = async () => {
		if (!draft.verdict) return
		setPending(true)
		setError(null)
		setSaved(false)
		try {
			const payload = (await request(`/${encodeURIComponent(callId)}/review`, {
				method: 'PUT',
				body: JSON.stringify({
					verdict: draft.verdict,
					reasons: draft.verdict === 'good' ? [] : draft.reasons,
					note: draft.note.trim() || null,
					transcriptOffset: mine?.transcriptOffset ?? null,
				}),
			})) as { review?: unknown }
			const review = callReviewSchema.parse(payload.review)
			setDraft(draftFrom(review))
			setSaved(true)
			onChanged([review, ...others])
		} catch (cause) {
			setError(
				phoneCallsErrorMessage(
					cause,
					_(msg`Could not save your review. Try again.`),
				),
			)
		} finally {
			setPending(false)
		}
	}

	const remove = async () => {
		setPending(true)
		setError(null)
		setSaved(false)
		try {
			await request(`/${encodeURIComponent(callId)}/review`, {
				method: 'DELETE',
			})
			setDraft(draftFrom(undefined))
			onChanged(others)
		} catch (cause) {
			setError(
				phoneCallsErrorMessage(
					cause,
					_(msg`Could not remove your review. Try again.`),
				),
			)
		} finally {
			setPending(false)
		}
	}

	const otherNeedsWork = others.filter(
		(review) => review.verdict === 'needs_improvement',
	).length
	const otherGood = others.length - otherNeedsWork
	const myVerdict = mine ? _(REVIEW_VERDICT_LABELS[mine.verdict]) : ''

	return (
		<section
			aria-labelledby={`${noteId}-heading`}
			className="flex flex-col gap-3 rounded-lg border p-4"
		>
			<div className="flex flex-col gap-1">
				<h3 id={`${noteId}-heading`} className="text-sm font-medium">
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
								setSaved(false)
								setDraft((current) => ({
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
											onClick={() => {
												setSaved(false)
												setDraft((current) => ({
													...current,
													reasons: active
														? current.reasons.filter((r) => r !== reason)
														: [...current.reasons, reason],
												}))
											}}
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
								disabled={pending}
								onChange={(event) => {
									setSaved(false)
									setDraft((current) => ({
										...current,
										note: event.target.value,
									}))
								}}
							/>
						</div>
					) : null}

					<div className="flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							disabled={!canSave || pending}
							onClick={() => void save()}
						>
							{mine ? <Trans>Update review</Trans> : <Trans>Save review</Trans>}
						</Button>
						{mine ? (
							<Button
								size="sm"
								variant="ghost"
								disabled={pending}
								onClick={() => void remove()}
							>
								<Trans>Remove my review</Trans>
							</Button>
						) : null}
						<span role="status" className="text-muted-foreground text-xs">
							{saved ? <Trans>Review saved.</Trans> : null}
						</span>
					</div>
				</>
			) : mine ? (
				<p className="text-sm">
					<Trans>You said: {myVerdict}</Trans>
				</p>
			) : null}

			{others.length ? (
				<div className="flex flex-col gap-2 border-t pt-3">
					<p className="text-muted-foreground text-xs">
						{otherNeedsWork && otherGood ? (
							<Trans>
								Others: {otherGood} handled well, {otherNeedsWork} needs work
							</Trans>
						) : otherNeedsWork ? (
							<Trans>Others: {otherNeedsWork} needs work</Trans>
						) : (
							<Trans>Others: {otherGood} handled well</Trans>
						)}
					</p>
					<ul className="flex flex-col gap-2">
						{others
							.filter((review) => review.reasons.length > 0 || review.note)
							.map((review) => (
								<li
									key={review.id}
									className="bg-muted flex flex-col gap-1 rounded-md px-3 py-2 text-sm"
								>
									{review.reasons.length ? (
										<span className="text-xs font-medium">
											{review.reasons
												.map((reason) => _(REVIEW_REASON_LABELS[reason]))
												.join(', ')}
										</span>
									) : null}
									{review.note ? (
										<span className="leading-relaxed whitespace-pre-wrap">
											{review.note}
										</span>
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
