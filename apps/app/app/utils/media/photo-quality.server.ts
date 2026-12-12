import { generateStructured } from '@repo/ai/server'
import { getFeatureFlag } from '@repo/common/feature-flags'
import {
	combinePhotoQuality,
	hasLowResolution,
	parsePhotoQualityModelOutput,
	PHOTO_MIN_SHORT_SIDE,
	PHOTO_QUALITY_BATCH_SIZE,
	PHOTO_QUALITY_CLAIM_TTL_MS,
	PHOTO_QUALITY_CONCURRENCY,
	PHOTO_QUALITY_DAILY_LIMIT,
	PHOTO_QUALITY_ISSUE_KEYS,
	PHOTO_QUALITY_MAX_ATTEMPTS,
	PHOTO_QUALITY_MODEL_TIMEOUT_MS,
	PHOTO_QUALITY_READ_TIMEOUT_MS,
	type PhotoQualityIssue,
} from '@repo/common/photo-quality'
import {
	and,
	asc,
	db,
	eq,
	ConfigFlag,
	inArray,
	isNull,
	lt,
	or,
	OrganizationMediaAsset,
	RateLimitEntry,
	sql,
} from '@repo/database'
import { isLocalUrl } from '@repo/security/local-host'
import { detectRasterImage } from '@repo/storage'
import { ENV } from 'varlock/env'
import { z } from 'zod'
import { readLiveEnv } from '#app/utils/env.server.ts'
import { withTimeout } from '#app/utils/phone-agent/faq-generate.server.ts'
import {
	checkRateLimit,
	peekRateLimit,
	rateLimitKeyId,
	type RateLimitConfig,
} from '#app/utils/rate-limit.server.ts'
import { isMediaFlagOn, MEDIA_FLAG_KEYS } from './media-flags.ts'
import { readStoredMediaImage } from './photo-studio.server.ts'

/**
 * Photo quality scores (flag `media.photo_quality`). A background job gives
 * each library image a 0 to 100 score and plain issues from a fixed list.
 * Advisory only: nothing here blocks saving or publishing. Business media in
 * the control plane; no customer data is read.
 *
 * - Resolution under 800 px on the short side is an issue on its own, found
 *   from the stored dimensions (or the file header) without any model, and
 *   such a photo is not sent to the model.
 * - A model answer that does not parse is no answer: the photo stays unscored
 *   (no penalty) and is tried once more.
 * - 200 model analyses per organization per day; a backfill of old images is
 *   paced by the batch size and the workflow's pauses.
 */

/** Sources a person put in the library on purpose. */
export const PHOTO_QUALITY_SOURCES = ['library', 'ai-studio'] as const

type ModelImageType = 'image/jpeg' | 'image/png' | 'image/webp'

export type PhotoQualityAnalyzer = {
	name: 'model' | 'mock'
	/** `null` when no usable answer came back. */
	analyze(image: {
		data: Uint8Array
		mediaType: ModelImageType
	}): Promise<{ score: number; issues: PhotoQualityIssue[] } | null>
}

const ModelResultSchema = z.object({
	score: z.number().min(0).max(100),
	issues: z.array(z.enum(PHOTO_QUALITY_ISSUE_KEYS)).max(5),
})

const SYSTEM_PROMPT = [
	'You judge photos a business uses on its website, in marketing and in its app.',
	'Give a score from 0 to 100 for how well the photo presents its subject: good light, sharp focus, the whole subject in frame, clean and inviting.',
	'List only the problems that really apply, from this fixed list: too_dark (underexposed), blurry (out of focus or motion blur), subject_cut_off (the main subject is cropped at the edge of the frame), low_resolution (visibly pixelated).',
	'Answer with JSON only.',
].join(' ')

const TRUE_VALUES = ['1', 'true', 'on', 'yes']

/** The local emulator: on with PHOTO_QUALITY_MOCK or MOCKS, local BASE_URL only. */
export function isPhotoQualityMock(): boolean {
	return (
		(TRUE_VALUES.includes(readLiveEnv('PHOTO_QUALITY_MOCK').toLowerCase()) ||
			TRUE_VALUES.includes(readLiveEnv('MOCKS').toLowerCase())) &&
		isLocalUrl(readLiveEnv('BASE_URL'))
	)
}

/**
 * A deterministic emulator: no model, no network. The score follows the file
 * size so tests and local runs see a spread; `mode` forces an outcome.
 */
export function createMockPhotoQualityAnalyzer(
	mode: { fail?: boolean; score?: number; issues?: PhotoQualityIssue[] } = {},
): PhotoQualityAnalyzer & { calls: number } {
	const analyzer = {
		name: 'mock' as const,
		calls: 0,
		async analyze(image: { data: Uint8Array }) {
			analyzer.calls += 1
			if (mode.fail) return null
			if (typeof mode.score === 'number') {
				return { score: mode.score, issues: mode.issues ?? [] }
			}
			return {
				score: 40 + (image.data.byteLength % 60),
				issues: mode.issues ?? [],
			}
		},
	}
	return analyzer
}

function createModelPhotoQualityAnalyzer(): PhotoQualityAnalyzer {
	return {
		name: 'model',
		async analyze(image) {
			try {
				const result = await generateStructured({
					schema: ModelResultSchema,
					system: SYSTEM_PROMPT,
					prompt: 'Score this photo.',
					files: [{ data: image.data, mediaType: image.mediaType }],
					abortSignal: AbortSignal.timeout(PHOTO_QUALITY_MODEL_TIMEOUT_MS),
					// One request per daily analysis spent: a failed call is retried
					// by the job, which spends another first.
					maxRetries: 0,
				})
				// The model's own answer is parsed again, strictly: anything that is
				// not a score and known issue keys is no answer.
				return parsePhotoQualityModelOutput(result)
			} catch (error) {
				console.error('Photo quality analysis failed:', {
					error: error instanceof Error ? error.message : 'unknown',
				})
				return null
			}
		},
	}
}

/** The analyzer to use, or null when no model is set up. */
export function getPhotoQualityAnalyzer(): PhotoQualityAnalyzer | null {
	if (isPhotoQualityMock()) return createMockPhotoQualityAnalyzer()
	if (!readLiveEnv('GOOGLE_GENERATIVE_AI_API_KEY')) return null
	return createModelPhotoQualityAnalyzer()
}

export async function isPhotoQualityEnabled(organizationId: string) {
	return isMediaFlagOn(
		await getFeatureFlag(MEDIA_FLAG_KEYS.photoQuality, { organizationId }),
	)
}

/**
 * Asks jobs-cron to run `PhotoQualityWorkflow` for one organization. Best
 * effort: the hourly sweep re-drives. Sends the organization id only.
 */
export async function wakePhotoQualityWorkflow(
	organizationId: string,
): Promise<boolean> {
	const workerUrl =
		typeof ENV.JOBS_CRON_WORKER_URL === 'string'
			? ENV.JOBS_CRON_WORKER_URL.trim()
			: ''
	if (!workerUrl) return false
	try {
		const response = await fetch(
			`${workerUrl.replace(/\/$/, '')}/workflows/photo-quality/start`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${ENV.INTERNAL_COMMAND_TOKEN}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ organizationId }),
				signal: AbortSignal.timeout(5_000),
			},
		)
		return response.ok
	} catch {
		return false
	}
}

/** A replaced or edited image is a different picture: its score starts over. */
export const RESET_PHOTO_QUALITY = {
	qualityScore: null,
	qualityIssues: null,
	qualityAttempts: 0,
	analyzedAt: null,
	qualityClaimedAt: null,
} as const

/** The organization's daily model budget (spent before each model call). */
export const PHOTO_QUALITY_RATE_LIMIT: RateLimitConfig = {
	scope: 'photo-quality',
	maxRequests: PHOTO_QUALITY_DAILY_LIMIT,
	windowMs: 24 * 60 * 60 * 1000,
}

/** Waiting images, whatever the organization: ready, unscored, ours to read. */
const WAITING = () => [
	isNull(OrganizationMediaAsset.analyzedAt),
	lt(OrganizationMediaAsset.qualityAttempts, PHOTO_QUALITY_MAX_ATTEMPTS),
	isNull(OrganizationMediaAsset.archivedAt),
	eq(OrganizationMediaAsset.status, 'ready'),
	inArray(OrganizationMediaAsset.source, [...PHOTO_QUALITY_SOURCES]),
	sql`substr(${OrganizationMediaAsset.mimeType}, 1, 6) = 'image/'`,
]

/** Not claimed by a batch that is still working on it. */
const unclaimed = (now: Date) =>
	or(
		isNull(OrganizationMediaAsset.qualityClaimedAt),
		lt(
			OrganizationMediaAsset.qualityClaimedAt,
			new Date(now.getTime() - PHOTO_QUALITY_CLAIM_TTL_MS),
		),
	)

/**
 * Photos whose stored size cannot already rule out `low_resolution`: the only
 * ones a batch without a model (or over its daily budget) can still judge.
 */
const resolvableWithoutModel = () =>
	sql`(${OrganizationMediaAsset.width} IS NULL OR ${OrganizationMediaAsset.height} IS NULL OR min(${OrganizationMediaAsset.width}, ${OrganizationMediaAsset.height}) < ${PHOTO_MIN_SHORT_SIDE})`

const PENDING = (
	organizationId: string,
	options: { now: Date; withoutModel: boolean },
) =>
	and(
		eq(OrganizationMediaAsset.organizationId, organizationId),
		...WAITING(),
		unclaimed(options.now),
		// Without a model only the resolution can be judged: leave out photos
		// whose stored size already says they are big enough, so they never sit
		// at the front of the batch.
		options.withoutModel ? resolvableWithoutModel() : undefined,
	)

export type PhotoQualityDeps = {
	analyzer?: PhotoQualityAnalyzer | null
	readImage?: typeof readStoredMediaImage
	now?: () => Date
	/** Spends one of the organization's daily analyses; false when used up. */
	spend?: (organizationId: string) => Promise<boolean>
	/** Whether a daily analysis is left, without spending one. */
	peek?: (organizationId: string) => Promise<boolean>
	flagOn?: (organizationId: string) => Promise<boolean>
	/** Runs between the candidate read and the claim (tests: a race there). */
	beforeClaim?: () => Promise<void>
}

async function peekAnalysis(organizationId: string) {
	const limit = await peekRateLimit(
		{ type: 'org', value: organizationId },
		PHOTO_QUALITY_RATE_LIMIT,
	)
	return limit.allowed
}

async function spendAnalysis(organizationId: string) {
	const limit = await checkRateLimit(
		{ type: 'org', value: organizationId },
		PHOTO_QUALITY_RATE_LIMIT,
	)
	return limit.allowed
}

/**
 * Why a photo that is not scored yet is still waiting, for the details panel:
 * no model is set up (only small photos are judged), or today's budget is
 * used up, or it is simply in the queue.
 */
export async function photoQualityWaitReason(
	organizationId: string,
): Promise<'queued' | 'no_model' | 'limited'> {
	if (!getPhotoQualityAnalyzer()) return 'no_model'
	return (await peekAnalysis(organizationId)) ? 'queued' : 'limited'
}

export type PhotoQualityBatch = {
	processed: number
	remaining: number
	limited: boolean
}

function isModelImageType(value: string): value is ModelImageType {
	return (
		value === 'image/jpeg' || value === 'image/png' || value === 'image/webp'
	)
}

/**
 * Analyzes up to `PHOTO_QUALITY_BATCH_SIZE` pending images of one
 * organization, `PHOTO_QUALITY_CONCURRENCY` at a time, each read and model
 * call under its own timeout, so a batch always ends within
 * `PHOTO_QUALITY_BATCH_WORST_CASE_MS`. Safe to run twice at once: each batch
 * claims its rows first, and a photo is only ever written with the facts it
 * was read with.
 */
export async function processPhotoQualityForOrganization(
	organizationId: string,
	deps: PhotoQualityDeps = {},
): Promise<PhotoQualityBatch> {
	const now = deps.now ?? (() => new Date())
	const flagOn = deps.flagOn ?? isPhotoQualityEnabled
	if (!(await flagOn(organizationId))) {
		return { processed: 0, remaining: 0, limited: false }
	}
	const analyzer =
		deps.analyzer === undefined ? getPhotoQualityAnalyzer() : deps.analyzer
	const readImage = deps.readImage ?? readStoredMediaImage
	const spend = deps.spend ?? spendAnalysis
	const peek = deps.peek ?? peekAnalysis
	// With today's budget already used up the model is as good as missing:
	// claim only the photos that can be judged without it, so the small ones
	// are scored instead of waiting behind big ones that cannot be.
	let budgetGone = Boolean(analyzer) && !(await peek(organizationId))
	const withoutModel = !analyzer || budgetGone

	const startedAt = now()
	const candidates = await db
		.select({
			id: OrganizationMediaAsset.id,
			objectKey: OrganizationMediaAsset.objectKey,
			storageScope: OrganizationMediaAsset.storageScope,
			organizationId: OrganizationMediaAsset.organizationId,
			width: OrganizationMediaAsset.width,
			height: OrganizationMediaAsset.height,
			attempts: OrganizationMediaAsset.qualityAttempts,
		})
		.from(OrganizationMediaAsset)
		.where(PENDING(organizationId, { now: startedAt, withoutModel }))
		.orderBy(asc(OrganizationMediaAsset.createdAt))
		.limit(PHOTO_QUALITY_BATCH_SIZE)

	await deps.beforeClaim?.()
	// Claim the rows, so a second batch running at the same time (two workflow
	// instances) skips them instead of paying the model for the same photo.
	// Only the rows this update returns are ours, and only on the file we
	// selected: a photo replaced since then is left for the next batch, so no
	// daily analysis is spent on a file that is already gone. The claim also
	// returns the current failure count, which another batch may have raised
	// since we read it.
	const claimed = candidates.length
		? await db
				.update(OrganizationMediaAsset)
				.set({ qualityClaimedAt: startedAt })
				.where(
					and(
						or(
							...candidates.map((row) =>
								and(
									eq(OrganizationMediaAsset.id, row.id),
									eq(OrganizationMediaAsset.objectKey, row.objectKey),
								),
							),
						),
						eq(OrganizationMediaAsset.organizationId, organizationId),
						isNull(OrganizationMediaAsset.analyzedAt),
						lt(
							OrganizationMediaAsset.qualityAttempts,
							PHOTO_QUALITY_MAX_ATTEMPTS,
						),
						unclaimed(startedAt),
					),
				)
				.returning({
					id: OrganizationMediaAsset.id,
					attempts: OrganizationMediaAsset.qualityAttempts,
				})
		: []
	const attemptsNow = new Map(claimed.map((row) => [row.id, row.attempts]))
	const rows = candidates.flatMap((row) => {
		const attempts = attemptsNow.get(row.id)
		return attempts === undefined ? [] : [{ ...row, attempts }]
	})
	const settled = new Set<string>()

	/** Our own claim, still on the same file. */
	const stillOurs = (row: (typeof rows)[number]) =>
		and(
			eq(OrganizationMediaAsset.id, row.id),
			eq(OrganizationMediaAsset.organizationId, organizationId),
			isNull(OrganizationMediaAsset.analyzedAt),
			// The file is the one we read: a replace in between starts over.
			eq(OrganizationMediaAsset.objectKey, row.objectKey),
			eq(OrganizationMediaAsset.qualityClaimedAt, startedAt),
		)

	let processed = 0

	async function processRow(row: (typeof rows)[number]) {
		let width = row.width
		let height = row.height
		let model: Awaited<ReturnType<PhotoQualityAnalyzer['analyze']>> = null
		let failed = false

		const knownSmall = hasLowResolution(width, height)
		// A photo whose stored size already says it needs the model, once the
		// budget ran out in this batch: not even read, its claim goes back.
		if (budgetGone && !knownSmall && width !== null && height !== null) {
			return
		}
		let image: Awaited<ReturnType<typeof readStoredMediaImage>> | null = null
		if (!knownSmall || width === null || height === null) {
			try {
				// Abort the read at the deadline, so a hung request does not keep
				// running past the pool's limit; the race still ends a reader
				// that ignores the signal.
				const controller = new AbortController()
				const deadline = setTimeout(
					() => controller.abort(new Error('Image read timed out.')),
					PHOTO_QUALITY_READ_TIMEOUT_MS,
				)
				try {
					image = await withTimeout(
						readImage(row, { signal: controller.signal }),
						PHOTO_QUALITY_READ_TIMEOUT_MS,
					)
				} finally {
					clearTimeout(deadline)
				}
				if (width === null || height === null) {
					const bytes = image.data
					const detected = detectRasterImage(
						bytes.buffer.slice(
							bytes.byteOffset,
							bytes.byteOffset + bytes.byteLength,
						) as ArrayBuffer,
					)
					if (detected) {
						width = detected.width
						height = detected.height
					}
				}
			} catch (error) {
				// A format the model cannot read (GIF, AVIF), a file we cannot load
				// or a read that timed out: the dimensions still say whether it is
				// small, but there is no score.
				console.error('Photo quality could not read an image:', {
					assetId: row.id,
					error: error instanceof Error ? error.message : 'unknown',
				})
				failed = true
			}
		}

		const small = hasLowResolution(width, height)
		// A photo that needs the model when there is none (no key, or today's
		// budget is used up) stays waiting: a key added later, or tomorrow's
		// budget, scores it, instead of it being closed as "analyzed" with no
		// score. A failed read is not deferred: it counts as a failed attempt
		// below, so a file that cannot be read stops being picked after the cap.
		if ((!analyzer || budgetGone) && !small && !failed) {
			// Remember the size we just learned, so this photo drops out of the
			// next batch instead of being read again. The claim goes back too.
			const remembered = await db
				.update(OrganizationMediaAsset)
				.set({ width, height, qualityClaimedAt: null })
				.where(stillOurs(row))
				.returning({ id: OrganizationMediaAsset.id })
			if (remembered.length > 0) settled.add(row.id)
			return
		}
		// A small photo is flagged without the model; spend a daily analysis only
		// on a photo the model will actually see.
		if (image && analyzer && !small && isModelImageType(image.mediaType)) {
			if (budgetGone || !(await spend(organizationId))) {
				// Out of budget: this photo waits for tomorrow, but the rest of the
				// batch goes on, since a small photo needs no model.
				budgetGone = true
				const remembered = await db
					.update(OrganizationMediaAsset)
					.set({ width, height, qualityClaimedAt: null })
					.where(stillOurs(row))
					.returning({ id: OrganizationMediaAsset.id })
				if (remembered.length > 0) settled.add(row.id)
				return
			}
			// The analyzer has its own timeout; this one only guards a mock or a
			// provider that ignores the abort signal.
			model = await withTimeout(
				analyzer.analyze({ data: image.data, mediaType: image.mediaType }),
				PHOTO_QUALITY_MODEL_TIMEOUT_MS,
			).catch(() => null)
			if (!model) failed = true
		}

		const result = combinePhotoQuality({ width, height, model })
		const attempts = row.attempts + (failed ? 1 : 0)
		// A failed model call leaves the photo unscored and is retried once; a
		// photo that cannot be scored at all ends the same way after that.
		const done = !failed || attempts >= PHOTO_QUALITY_MAX_ATTEMPTS
		const written = await db
			.update(OrganizationMediaAsset)
			.set({
				width,
				height,
				qualityScore: result.score,
				qualityIssues: JSON.stringify(result.issues),
				qualityAttempts: attempts,
				analyzedAt: done ? now() : null,
				qualityClaimedAt: null,
			})
			.where(stillOurs(row))
			.returning({ id: OrganizationMediaAsset.id })
		// A row replaced or taken over in between was not written: not counted,
		// and its claim (if still ours) is given back below.
		if (written.length > 0) {
			settled.add(row.id)
			processed += 1
		}
	}

	// A small pool: at most `PHOTO_QUALITY_CONCURRENCY` photos at once. Running
	// out of budget does not stop it: the small photos left are still judged.
	let next = 0
	await Promise.all(
		Array.from(
			{ length: Math.min(PHOTO_QUALITY_CONCURRENCY, rows.length) },
			async () => {
				while (next < rows.length) {
					const row = rows[next]!
					next += 1
					await processRow(row)
				}
			},
		),
	)

	// Give back the claims of rows this batch did not settle: the daily limit
	// left them for tomorrow, or a guarded write matched nothing because the file was
	// replaced (a replace that landed between the select and the claim leaves
	// the new file under this batch's claim). Only claims this run still holds,
	// so another run's claim is never cleared.
	const unfinished = rows.filter((row) => !settled.has(row.id))
	if (unfinished.length > 0) {
		await db
			.update(OrganizationMediaAsset)
			.set({ qualityClaimedAt: null })
			.where(
				and(
					inArray(
						OrganizationMediaAsset.id,
						unfinished.map((row) => row.id),
					),
					eq(OrganizationMediaAsset.organizationId, organizationId),
					eq(OrganizationMediaAsset.qualityClaimedAt, startedAt),
				),
			)
	}

	const [remaining] = await db
		.select({ n: sql<number>`count(*)` })
		.from(OrganizationMediaAsset)
		// What is left that can make progress now: once the budget is gone,
		// only the photos judged without the model.
		.where(
			PENDING(organizationId, {
				now: now(),
				withoutModel: !analyzer || budgetGone,
			}),
		)
	return {
		processed,
		remaining: Number(remaining?.n ?? 0),
		limited: Boolean(analyzer) && budgetGone,
	}
}

/** Organizations the hourly sweep wakes per call. */
const SWEEP_ORGANIZATIONS = 25
/** Organizations the sweep scores itself when jobs-cron cannot be reached. */
const SWEEP_INLINE_ORGANIZATIONS = 1

/**
 * The hourly sweep: organizations with the flag on and a photo that can make
 * progress right now, oldest such photo first. Bounded work per call; the
 * next hour continues.
 */
export async function sweepPhotoQuality(
	deps: PhotoQualityDeps & {
		wake?: (organizationId: string) => Promise<boolean>
	} = {},
) {
	const now = (deps.now ?? (() => new Date()))()
	const analyzer =
		deps.analyzer === undefined ? getPhotoQualityAnalyzer() : deps.analyzer
	// The flag is checked in SQL first (an organization row that is on, or the
	// system row on and no organization row turning it off), so the window is
	// never filled by organizations that cannot be scored: the flag defaults
	// off. `getFeatureFlag` still decides for each one.
	// Every value `isMediaFlagOn` accepts, stored as JSON (`true`, `"on"`, ...).
	const on = sql`IN ('true', '1', 'on', 'yes')`
	const flagIsOn = sql`(EXISTS (SELECT 1 FROM ${ConfigFlag} WHERE ${ConfigFlag.key} = ${MEDIA_FLAG_KEYS.photoQuality} AND ${ConfigFlag.level} = 'organization' AND ${ConfigFlag.organizationId} = ${OrganizationMediaAsset.organizationId} AND lower(trim(${ConfigFlag.value}, '" ')) ${on}) OR (EXISTS (SELECT 1 FROM ${ConfigFlag} WHERE ${ConfigFlag.key} = ${MEDIA_FLAG_KEYS.photoQuality} AND ${ConfigFlag.level} = 'system' AND lower(trim(${ConfigFlag.value}, '" ')) ${on}) AND NOT EXISTS (SELECT 1 FROM ${ConfigFlag} WHERE ${ConfigFlag.key} = ${MEDIA_FLAG_KEYS.photoQuality} AND ${ConfigFlag.level} = 'organization' AND ${ConfigFlag.organizationId} = ${OrganizationMediaAsset.organizationId})))`
	// Under today's model budget: the same rows `checkRateLimit` counts.
	const windowStart = now.getTime() - PHOTO_QUALITY_RATE_LIMIT.windowMs
	const keyPrefix = rateLimitKeyId(
		{ type: 'org', value: '' },
		PHOTO_QUALITY_RATE_LIMIT,
	)
	const underBudget = sql`(SELECT count(*) FROM ${RateLimitEntry} WHERE ${RateLimitEntry.keyId} = ${keyPrefix} || ${OrganizationMediaAsset.organizationId} AND ${RateLimitEntry.createdAt} >= ${windowStart}) < ${PHOTO_QUALITY_RATE_LIMIT.maxRequests}`
	// A photo can make progress now when nobody holds it and either it can be
	// judged without the model, or a model is set up and the budget is left.
	// Organizations whose photos are all stuck (no key and only big photos, the
	// budget used up, every photo claimed) never take a slot.
	const canProgress = analyzer
		? or(resolvableWithoutModel(), underBudget)!
		: resolvableWithoutModel()
	const rows = await db
		.select({ organizationId: OrganizationMediaAsset.organizationId })
		.from(OrganizationMediaAsset)
		.where(and(...WAITING(), unclaimed(now), canProgress, flagIsOn))
		.groupBy(OrganizationMediaAsset.organizationId)
		.orderBy(sql`min(${OrganizationMediaAsset.createdAt})`)
		.limit(SWEEP_ORGANIZATIONS)
	const flagOn = deps.flagOn ?? isPhotoQualityEnabled
	const wake = deps.wake ?? wakePhotoQualityWorkflow
	let woken = 0
	let inline = 0
	for (const { organizationId } of rows) {
		if (!(await flagOn(organizationId))) continue
		if (await wake(organizationId)) {
			woken += 1
			continue
		}
		// The workflow does the paced work. When it cannot be reached, score one
		// organization here so the sweep alone still makes progress, but never
		// more: a cron request must stay well inside the Worker's limits.
		if (inline < SWEEP_INLINE_ORGANIZATIONS) {
			inline += 1
			await processPhotoQualityForOrganization(organizationId, deps)
		}
	}
	return { organizations: rows.length, woken, inline }
}
