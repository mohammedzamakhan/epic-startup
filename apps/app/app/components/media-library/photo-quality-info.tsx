import { msg, Trans } from '@lingui/macro'
import { useLingui } from '@lingui/react'
import {
	isWeakPhoto,
	type PhotoQualityIssue,
	type PhotoWaitReason,
} from '@repo/common/photo-quality'
import { Badge } from '@repo/ui/badge'
import { Button } from '@repo/ui/button'
import { Label } from '@repo/ui/label'

export const QUALITY_ISSUE_LABELS = {
	too_dark: msg`Too dark`,
	blurry: msg`Blurry`,
	subject_cut_off: msg`Subject cut off`,
	low_resolution: msg`Low resolution`,
} as const satisfies Record<PhotoQualityIssue, ReturnType<typeof msg>>

export type PhotoQuality = {
	qualityScore: number | null
	qualityIssues: PhotoQualityIssue[]
	analyzed: boolean
}

/**
 * Why a photo without a score is still waiting: in the queue, no model is
 * set up (only small photos are judged), or today's checks are used up.
 */
export type PhotoQualityWaitReason = PhotoWaitReason

/** Whether the library should flag this photo as needing a better one. */
export function needsBetterPhoto(photo: PhotoQuality) {
	return isWeakPhoto({ score: photo.qualityScore, issues: photo.qualityIssues })
}

/**
 * The score on a library card: advisory, never blocks anything. The number
 * alone means little to a screen reader, so it carries a full description;
 * the opaque backing keeps it readable on any photo.
 */
export function QualityBadge({ photo }: { photo: PhotoQuality }) {
	const { _ } = useLingui()
	if (photo.qualityScore === null && photo.qualityIssues.length === 0) {
		return null
	}
	const weak = needsBetterPhoto(photo)
	const issues = photo.qualityIssues
		.map((issue) => _(QUALITY_ISSUE_LABELS[issue]))
		.join(', ')
	const score = photo.qualityScore
	const summary =
		score !== null
			? weak
				? _(msg`Photo quality ${score} out of 100, needs a better photo`)
				: _(msg`Photo quality ${score} out of 100`)
			: _(msg`Needs a better photo`)
	return (
		<span className="bg-background inline-flex rounded-sm shadow-sm">
			<Badge
				variant={weak ? 'warning' : 'secondary'}
				title={issues || undefined}
			>
				<span aria-hidden>
					{score !== null ? (
						<span className="tabular-nums">{score}</span>
					) : (
						<Trans>Needs a better photo</Trans>
					)}
				</span>
				<span className="sr-only">
					{issues ? `${summary}: ${issues}` : summary}
				</span>
			</Badge>
		</span>
	)
}

/** Details dialog: the score, the plain issues, and the way to fix them. */
export function PhotoQualityInfo({
	photo,
	waitReason = 'queued',
	canFix,
	onFix,
}: {
	photo: PhotoQuality
	waitReason?: PhotoQualityWaitReason
	canFix: boolean
	onFix: () => void
}) {
	const { _ } = useLingui()
	const weak = needsBetterPhoto(photo)
	const score = photo.qualityScore
	return (
		<div className="space-y-1.5" data-testid="photo-quality-info">
			<Label className="text-xs font-medium">
				<Trans>Photo quality</Trans>
			</Label>
			{!photo.analyzed &&
			photo.qualityScore === null &&
			photo.qualityIssues.length === 0 ? (
				<p className="text-muted-foreground text-xs">
					{waitReason === 'no_model' ? (
						<Trans>
							Photo scoring is not set up, so only small photos are checked.
						</Trans>
					) : waitReason === 'limited' ? (
						<Trans>
							Today's photo checks are used up. This photo is checked within a
							day.
						</Trans>
					) : (
						<Trans>
							Checking this photo. A score appears in a few minutes.
						</Trans>
					)}
				</p>
			) : photo.qualityScore === null && photo.qualityIssues.length === 0 ? (
				<p className="text-muted-foreground text-xs">
					<Trans>No score for this photo.</Trans>
				</p>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					{photo.qualityScore !== null ? (
						<span className="text-sm font-medium tabular-nums">
							<Trans>{score} out of 100</Trans>
						</span>
					) : null}
					{photo.qualityIssues.map((issue) => (
						<Badge key={issue} variant="warning">
							{_(QUALITY_ISSUE_LABELS[issue])}
						</Badge>
					))}
				</div>
			)}
			{weak && canFix ? (
				<Button type="button" size="xs" variant="outline" onClick={onFix}>
					<Trans>Fix in photo studio</Trans>
				</Button>
			) : null}
		</div>
	)
}
