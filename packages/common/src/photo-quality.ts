/**
 * Photo quality scores for media library images. Pure: the App runs the
 * model and stores the result; this module fixes the vocabulary, the numbers
 * and how a model answer is trusted.
 *
 * - A score is 0 to 100 and advisory: it never blocks saving or publishing.
 * - Issues come from a fixed list; anything else a model says is dropped.
 * - A short side under 800 px is `low_resolution` on its own, without a model.
 * - A model answer that does not parse is no answer: the photo stays unscored
 *   (no penalty) and the job retries once.
 *
 * The vocabulary is generic on purpose. A fork for one kind of business can
 * add its own keys here (and their labels in the App) without touching the
 * job, the routes or the workflow.
 */

import { z } from 'zod'

export const PHOTO_QUALITY_ISSUE_KEYS = [
	'too_dark',
	'blurry',
	'subject_cut_off',
	'low_resolution',
] as const
export type PhotoQualityIssue = (typeof PHOTO_QUALITY_ISSUE_KEYS)[number]

/** Under this short side (px) a photo is flagged without any model. */
export const PHOTO_MIN_SHORT_SIDE = 800
/** A photo that scores under this needs a better one. */
export const WEAK_PHOTO_SCORE = 50
/** A failed analysis is retried once: two attempts in all. */
export const PHOTO_QUALITY_MAX_ATTEMPTS = 2
/** Analyses one organization may use per rolling day. */
export const PHOTO_QUALITY_DAILY_LIMIT = 200
/** Backfill of existing images: at most this many photos per job call. */
export const PHOTO_QUALITY_BATCH_SIZE = 6
/** Photos of one batch read and scored at the same time. */
export const PHOTO_QUALITY_CONCURRENCY = 3
/** Reading one stored photo gives up after this long. */
export const PHOTO_QUALITY_READ_TIMEOUT_MS = 15_000
/** One model call gives up after this long (the photo is retried once). */
export const PHOTO_QUALITY_MODEL_TIMEOUT_MS = 25_000
/**
 * The longest one batch can take: rounds of `CONCURRENCY` photos, each a read
 * and a model call at their timeouts, plus 10 seconds for the database.
 */
export const PHOTO_QUALITY_BATCH_WORST_CASE_MS =
	Math.ceil(PHOTO_QUALITY_BATCH_SIZE / PHOTO_QUALITY_CONCURRENCY) *
		(PHOTO_QUALITY_READ_TIMEOUT_MS + PHOTO_QUALITY_MODEL_TIMEOUT_MS) +
	10_000
/**
 * How long the jobs-cron workflow waits for one batch (`BATCH_TIMEOUT_MS` in
 * `apps/jobs-cron/src/photo-quality-workflow.ts` must equal it). Above the
 * batch's worst case, so a retry never races a batch that is still working.
 */
export const PHOTO_QUALITY_JOB_TIMEOUT_MS = 120_000
/**
 * A batch's claim on its photos. Far above the job timeout, so a claim never
 * expires while its batch is still working and a second batch never takes
 * (and pays for) the same photos.
 */
export const PHOTO_QUALITY_CLAIM_TTL_MS = 10 * 60 * 1000

export function isPhotoQualityIssue(
	value: unknown,
): value is PhotoQualityIssue {
	return (
		typeof value === 'string' &&
		(PHOTO_QUALITY_ISSUE_KEYS as readonly string[]).includes(value)
	)
}

function knownIssues(values: readonly unknown[]): PhotoQualityIssue[] {
	const issues: PhotoQualityIssue[] = []
	for (const entry of values) {
		if (isPhotoQualityIssue(entry) && !issues.includes(entry)) {
			issues.push(entry)
		}
	}
	return issues
}

/** The issue keys of a stored JSON array; unknown keys are dropped. */
export function parsePhotoQualityIssues(raw: unknown): PhotoQualityIssue[] {
	let value = raw
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw)
		} catch {
			return []
		}
	}
	return Array.isArray(value) ? knownIssues(value) : []
}

export function hasLowResolution(
	width: number | null | undefined,
	height: number | null | undefined,
): boolean {
	if (!width || !height) return false
	return Math.min(width, height) < PHOTO_MIN_SHORT_SIDE
}

/** Why a photo without a score is still waiting (see the details panel). */
export type PhotoWaitReason = 'queued' | 'no_model' | 'limited'

/**
 * The wait reason of one photo. The organization's reason (no model set up,
 * or today's budget used up) only holds a photo that needs the model: a small
 * one is judged without it, so it is simply in the queue.
 */
export function photoWaitReason(
	organizationReason: PhotoWaitReason,
	size: { width: number | null; height: number | null },
): PhotoWaitReason {
	return hasLowResolution(size.width, size.height)
		? 'queued'
		: organizationReason
}

const ModelOutputSchema = z.object({
	score: z.number().finite(),
	issues: z.array(z.string()).max(20).default([]),
})

/**
 * Reads what the vision model said (text or an already parsed object).
 * Returns `null` for anything malformed, so the caller leaves the photo
 * unscored instead of guessing.
 */
export function parsePhotoQualityModelOutput(
	raw: unknown,
): { score: number; issues: PhotoQualityIssue[] } | null {
	let value = raw
	if (typeof raw === 'string') {
		const start = raw.indexOf('{')
		const end = raw.lastIndexOf('}')
		if (start === -1 || end <= start) return null
		try {
			value = JSON.parse(raw.slice(start, end + 1))
		} catch {
			return null
		}
	}
	const parsed = ModelOutputSchema.safeParse(value)
	if (!parsed.success) return null
	return {
		score: Math.round(Math.min(100, Math.max(0, parsed.data.score))),
		issues: knownIssues(parsed.data.issues),
	}
}

export type PhotoQualityResult = {
	/** `null` when no model answered: the photo is unscored. */
	score: number | null
	issues: PhotoQualityIssue[]
}

/**
 * Joins the model's answer (if any) with the facts that need no model. A
 * small photo always carries `low_resolution` and can never score 50 or more;
 * without a model answer the score stays `null`.
 */
export function combinePhotoQuality(input: {
	width: number | null | undefined
	height: number | null | undefined
	model: { score: number; issues: PhotoQualityIssue[] } | null
}): PhotoQualityResult {
	const issues = new Set<PhotoQualityIssue>(input.model?.issues ?? [])
	const small = hasLowResolution(input.width, input.height)
	if (small) issues.add('low_resolution')
	let score = input.model ? input.model.score : null
	if (score !== null && small) score = Math.min(score, WEAK_PHOTO_SCORE - 1)
	return {
		score,
		issues: PHOTO_QUALITY_ISSUE_KEYS.filter((key) => issues.has(key)),
	}
}

/**
 * A weak photo: scored under 50, or too small (which needs no score). An
 * unscored photo with no known issue is never weak.
 */
export function isWeakPhoto(input: {
	score: number | null | undefined
	issues: readonly PhotoQualityIssue[]
}): boolean {
	if (input.issues.includes('low_resolution')) return true
	return typeof input.score === 'number' && input.score < WEAK_PHOTO_SCORE
}

/** The `?issues=` value the photo studio opens with. */
export function formatStudioIssues(
	issues: readonly PhotoQualityIssue[],
): string {
	return issues.join(',')
}

/** Reads the studio's `?issues=` value; unknown keys are dropped. */
export function parseStudioIssues(
	value: string | null | undefined,
): PhotoQualityIssue[] {
	if (!value) return []
	return knownIssues(value.split(',').map((entry) => entry.trim()))
}

const STUDIO_ISSUE_DIRECTIONS: Record<PhotoQualityIssue, string> = {
	too_dark: 'Brighten the photo with soft, even light.',
	blurry: 'Make the subject sharp and in focus.',
	subject_cut_off:
		'Show the whole subject inside the frame with some space around it.',
	low_resolution:
		'Give the photo fine detail and a clean, high-resolution look.',
}

/**
 * The studio's "Extra direction" text for the issues found. It goes to the
 * image model, so it stays English; the operator can edit it. At most 500
 * characters, the studio's own limit.
 */
export function studioInstructionsForIssues(
	issues: readonly PhotoQualityIssue[],
): string {
	return issues
		.map((issue) => STUDIO_ISSUE_DIRECTIONS[issue])
		.join(' ')
		.slice(0, 500)
}
