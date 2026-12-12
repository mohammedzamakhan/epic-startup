import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from 'cloudflare:workers'

export interface PhotoQualityWorkflowEnv {
	APP_BASE_URL: string
	INTERNAL_COMMAND_TOKEN: string
}

export type PhotoQualityWorkflowParams = {
	organizationId: string
}

export const PHOTO_QUALITY_JOB_PATH = '/resources/jobs/photo-quality'
/**
 * How long one batch may take. Must equal `PHOTO_QUALITY_JOB_TIMEOUT_MS` in
 * `@repo/common/photo-quality`, which keeps it above the batch's worst case
 * and far below the claim on its photos (a test checks both).
 */
export const BATCH_TIMEOUT_MS = 120_000
export const PHOTO_QUALITY_MAX_BATCHES = 24
/**
 * One instance per organization and window (`photo-quality-<id>-<window>`):
 * a start inside the window joins this instance, even after it finished.
 */
export const PHOTO_QUALITY_WINDOW_MS = 600_000
/** The final pass runs this long after the window closes. */
export const PHOTO_QUALITY_FINAL_PASS_DELAY_MS = 5_000
export const PHOTO_QUALITY_PAUSE = '20 seconds'

type PhotoQualityBatchResult = {
	processed: number
	remaining: number
	limited: boolean
}

/**
 * Reads the App's answer strictly: counts must be non-negative integers and
 * `limited` a boolean. Anything else (a cut-off body, a missing field) throws,
 * so the step fails and is retried instead of ending the workflow as if
 * nothing were left. (jobs-cron has no runtime dependencies, so this is a
 * hand-written check rather than a Zod schema.)
 */
export function readBatchResult(value: unknown): PhotoQualityBatchResult {
	const record =
		value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null
	const count = (input: unknown) =>
		typeof input === 'number' && Number.isInteger(input) && input >= 0
	if (
		!record ||
		!count(record.processed) ||
		!count(record.remaining) ||
		typeof record.limited !== 'boolean'
	) {
		throw new Error(`${PHOTO_QUALITY_JOB_PATH} answered an unreadable batch`)
	}
	return {
		processed: record.processed as number,
		remaining: record.remaining as number,
		limited: record.limited,
	}
}

/**
 * Scores the media library photos of one organization in the background
 * (flag `media.photo_quality`). The App does the work (it holds the photos
 * and the vision model) in small batches; this Workflow only wakes it with
 * the organization id, pauses between batches and retries when it is
 * unreachable. It stops when nothing is left that can progress (once the
 * daily limit is reached, only photos judged without the model count; the
 * hourly sweep resumes the rest the next day) or when a batch makes no
 * progress. No cron slot is used. The
 * payload is an id: no photo, no organization data.
 *
 * A start inside the same window is absorbed by this instance, even once it
 * has finished, so a photo uploaded after the last batch would wait for the
 * hourly sweep. Instead, when the work runs out the workflow sleeps until its
 * window closes and runs one more pass: every upload whose start this
 * instance absorbed is scored then, and a later upload starts a new instance.
 */
export class PhotoQualityWorkflow extends WorkflowEntrypoint<
	PhotoQualityWorkflowEnv,
	PhotoQualityWorkflowParams
> {
	async run(
		event: WorkflowEvent<PhotoQualityWorkflowParams>,
		step: WorkflowStep,
	) {
		// The window this instance's id covers; `event.timestamp` is when it was
		// created, so the time is the same on every replay.
		const windowEnd =
			(Math.floor(event.timestamp.getTime() / PHOTO_QUALITY_WINDOW_MS) + 1) *
			PHOTO_QUALITY_WINDOW_MS
		const runBatch = (name: string) =>
			step.do(
				name,
				{ retries: { limit: 2, delay: '60 seconds', backoff: 'exponential' } },
				async () => {
					const response = await fetch(
						`${this.env.APP_BASE_URL.replace(/\/$/, '')}${PHOTO_QUALITY_JOB_PATH}`,
						{
							method: 'POST',
							headers: {
								Authorization: `Bearer ${this.env.INTERNAL_COMMAND_TOKEN}`,
								'Content-Type': 'application/json',
							},
							body: JSON.stringify({
								organizationId: event.payload.organizationId,
							}),
							signal: AbortSignal.timeout(BATCH_TIMEOUT_MS),
						},
					)
					if (!response.ok) {
						throw new Error(
							`${PHOTO_QUALITY_JOB_PATH} failed: ${response.status} ${response.statusText}`,
						)
					}
					return readBatchResult(await response.json())
				},
			)

		// The last allowed batch is always kept for the final pass, so a start
		// that joins this instance while it sleeps is still served.
		const mainBatches = PHOTO_QUALITY_MAX_BATCHES - 1
		let batches = 0
		for (let index = 0; index < mainBatches; index += 1) {
			const result = await runBatch(`batch-${index}`)
			batches += 1
			// `limited` alone never stops it: once the daily budget is used up,
			// `remaining` counts only photos judged without the model, so a
			// batch that made progress with more of those left keeps going.
			if (result.remaining === 0 || result.processed === 0) break
			if (index < mainBatches - 1) {
				await step.sleep(`pause-${index}`, PHOTO_QUALITY_PAUSE)
			}
		}

		// The final pass: once this instance's window has closed, every start
		// that joined it has happened. What is still left after it (a backlog
		// beyond the batch cap) is the hourly sweep's.
		await step.sleepUntil(
			'final-pass',
			new Date(windowEnd + PHOTO_QUALITY_FINAL_PASS_DELAY_MS),
		)
		const last = await runBatch(`batch-${batches}`)
		batches += 1
		return last.remaining > 0
			? { batches, ...last, stopped: 'batch_cap' }
			: { batches, ...last }
	}
}
