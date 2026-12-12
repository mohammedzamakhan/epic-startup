import { afterEach, describe, expect, it, vi } from 'vitest'
import { PHOTO_QUALITY_JOB_TIMEOUT_MS } from '@repo/common/photo-quality'
import {
	BATCH_TIMEOUT_MS,
	PHOTO_QUALITY_FINAL_PASS_DELAY_MS,
	PHOTO_QUALITY_JOB_PATH,
	PHOTO_QUALITY_MAX_BATCHES,
	PHOTO_QUALITY_WINDOW_MS,
	PhotoQualityWorkflow,
} from './photo-quality-workflow'

vi.mock('cloudflare:workers', () => ({
	WorkflowEntrypoint: class {
		env: unknown
		constructor(_ctx: unknown, env: unknown) {
			this.env = env
		}
	},
}))

describe('PhotoQualityWorkflow', () => {
	const env = {
		APP_BASE_URL: 'https://app.example.com/',
		INTERNAL_COMMAND_TOKEN: 'secret-token',
	}
	afterEach(() => vi.unstubAllGlobals())

	const answer = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status })

	const created = new Date('2026-12-12T10:03:00.000Z')
	const run = (fetchMock: ReturnType<typeof vi.fn>) => {
		vi.stubGlobal('fetch', fetchMock)
		const stepDo = vi.fn(
			async (_name: string, _opts: unknown, fn: () => Promise<unknown>) => fn(),
		)
		const stepSleep = vi.fn(
			async (_name: string, _duration: string) => undefined,
		)
		const stepSleepUntil = vi.fn(
			async (_name: string, _until: Date) => undefined,
		)
		const result = new PhotoQualityWorkflow({} as never, env).run(
			{
				payload: { organizationId: 'org1234567890' },
				timestamp: created,
				instanceId: 'i',
				workflowName: 'photo-quality',
			},
			{ do: stepDo, sleep: stepSleep, sleepUntil: stepSleepUntil } as never,
		)
		return { result, stepDo, stepSleep, stepSleepUntil }
	}

	it('waits for a batch exactly as long as the App allows one to run', () => {
		expect(BATCH_TIMEOUT_MS).toBe(PHOTO_QUALITY_JOB_TIMEOUT_MS)
	})

	it('wakes the App with the organization id only, with the internal token', async () => {
		const fetchMock = vi
			.fn()
			.mockImplementation(async () =>
				answer({ processed: 5, remaining: 0, limited: false }),
			)
		await run(fetchMock).result
		const [url, init] = fetchMock.mock.calls[0]!
		expect(url).toBe(`https://app.example.com${PHOTO_QUALITY_JOB_PATH}`)
		expect(init.method).toBe('POST')
		expect(init.headers.Authorization).toBe('Bearer secret-token')
		expect(JSON.parse(init.body)).toEqual({ organizationId: 'org1234567890' })
		expect(init.signal).toBeInstanceOf(AbortSignal)
	})

	it('keeps going with a pause between batches until nothing remains', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				answer({ processed: 10, remaining: 20, limited: false }),
			)
			.mockResolvedValueOnce(
				answer({ processed: 10, remaining: 10, limited: false }),
			)
			.mockResolvedValueOnce(
				answer({ processed: 10, remaining: 0, limited: false }),
			)
			.mockImplementation(async () =>
				answer({ processed: 0, remaining: 0, limited: false }),
			)
		const { result, stepDo, stepSleep } = run(fetchMock)
		await result
		// Three batches, then the final pass after the window closes.
		expect(fetchMock).toHaveBeenCalledTimes(4)
		expect(stepDo.mock.calls.map(([name]) => name)).toEqual([
			'batch-0',
			'batch-1',
			'batch-2',
			'batch-3',
		])
		expect(stepSleep.mock.calls).toEqual([
			['pause-0', '20 seconds'],
			['pause-1', '20 seconds'],
		])
	})

	it('keeps going past the daily limit while photos that need no model remain', async () => {
		// The budget is used up, but `remaining` counts only photos judged
		// without the model: the workflow drains them.
		const fetchMock = vi
			.fn()
			.mockImplementationOnce(async () =>
				answer({ processed: 6, remaining: 7, limited: true }),
			)
			.mockImplementationOnce(async () =>
				answer({ processed: 6, remaining: 1, limited: true }),
			)
			.mockImplementationOnce(async () =>
				answer({ processed: 1, remaining: 0, limited: true }),
			)
			.mockImplementation(async () =>
				answer({ processed: 0, remaining: 0, limited: true }),
			)
		const { result, stepSleep, stepSleepUntil } = run(fetchMock)
		const outcome = await result
		// Three batches drain the queue, then the final pass.
		expect(fetchMock).toHaveBeenCalledTimes(4)
		expect(stepSleep).toHaveBeenCalledTimes(2)
		expect(stepSleepUntil).toHaveBeenCalledTimes(1)
		expect(outcome).not.toHaveProperty('stopped')
	})

	it('at the daily limit with nothing left that needs no model, goes straight to the final pass', async () => {
		const fetchMock = vi
			.fn()
			.mockImplementation(async () =>
				answer({ processed: 4, remaining: 0, limited: true }),
			)
		const { result, stepSleep, stepSleepUntil } = run(fetchMock)
		await result
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(stepSleep).not.toHaveBeenCalled()
		expect(stepSleepUntil).toHaveBeenCalledTimes(1)
	})

	it('stops when a batch makes no progress, after one final pass', async () => {
		const fetchMock = vi
			.fn()
			.mockImplementation(async () =>
				answer({ processed: 0, remaining: 7, limited: false }),
			)
		const { result, stepSleep } = run(fetchMock)
		await result
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(stepSleep).not.toHaveBeenCalled()
	})

	it('fails the step, so it is retried, on an unreadable answer', async () => {
		await expect(
			run(vi.fn().mockResolvedValue(new Response('{"processed": 3'))).result,
		).rejects.toThrow()
		for (const body of [
			{},
			{ processed: 1, remaining: 0 },
			{ processed: -1, remaining: 0, limited: false },
			{ processed: 1.5, remaining: 0, limited: false },
			{ processed: 1, remaining: '0', limited: false },
		]) {
			await expect(
				run(vi.fn().mockImplementation(async () => answer(body))).result,
			).rejects.toThrow(/unreadable batch/)
		}
	})

	it('scores an upload its finished instance absorbed: one more pass when the window closes', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				answer({ processed: 2, remaining: 0, limited: false }),
			)
			// A photo uploaded later in the same window: its start joined this
			// instance, and the final pass finds it.
			.mockResolvedValueOnce(
				answer({ processed: 1, remaining: 0, limited: false }),
			)
		const { result, stepSleepUntil } = run(fetchMock)
		const outcome = await result
		expect(fetchMock).toHaveBeenCalledTimes(2)
		const windowEnd =
			(Math.floor(created.getTime() / PHOTO_QUALITY_WINDOW_MS) + 1) *
			PHOTO_QUALITY_WINDOW_MS
		expect(stepSleepUntil).toHaveBeenCalledTimes(1)
		expect(stepSleepUntil).toHaveBeenCalledWith(
			'final-pass',
			new Date(windowEnd + PHOTO_QUALITY_FINAL_PASS_DELAY_MS),
		)
		expect(outcome).toMatchObject({ batches: 2, processed: 1 })
	})

	it('never runs more than the batch cap, with unique step names', async () => {
		const fetchMock = vi.fn(async () =>
			answer({ processed: 1, remaining: 999, limited: false }),
		)
		const { result, stepDo, stepSleep } = run(fetchMock)
		await result
		expect(fetchMock).toHaveBeenCalledTimes(PHOTO_QUALITY_MAX_BATCHES)
		const names = [
			...stepDo.mock.calls.map(([name]) => name),
			...stepSleep.mock.calls.map(([name]) => name),
		]
		expect(new Set(names).size).toBe(names.length)
	})

	it('keeps the last batch for the final pass, even when the last normal batch empties the queue', async () => {
		const normal = PHOTO_QUALITY_MAX_BATCHES - 1
		let call = 0
		const fetchMock = vi.fn(async () => {
			call += 1
			// Every normal batch has work; the last one empties the queue.
			if (call < normal)
				return answer({ processed: 6, remaining: 6, limited: false })
			if (call === normal)
				return answer({ processed: 6, remaining: 0, limited: false })
			// An upload landed after that batch, while the workflow slept: its
			// start joined this instance, and the final pass scores it.
			return answer({ processed: 1, remaining: 0, limited: false })
		})
		const { result, stepDo, stepSleepUntil } = run(fetchMock)
		const outcome = await result
		expect(fetchMock).toHaveBeenCalledTimes(PHOTO_QUALITY_MAX_BATCHES)
		expect(stepSleepUntil).toHaveBeenCalledTimes(1)
		// The final pass runs after the window closes.
		const sleepIndex = stepSleepUntil.mock.invocationCallOrder[0]!
		const lastBatch = stepDo.mock.invocationCallOrder.at(-1)!
		expect(lastBatch).toBeGreaterThan(sleepIndex)
		expect(outcome).toMatchObject({
			batches: PHOTO_QUALITY_MAX_BATCHES,
			processed: 1,
			remaining: 0,
		})
	})

	it('still runs the final pass when the normal batches stop at the cap', async () => {
		const fetchMock = vi.fn(async () =>
			answer({ processed: 1, remaining: 999, limited: false }),
		)
		const { result, stepSleepUntil } = run(fetchMock)
		const outcome = await result
		expect(stepSleepUntil).toHaveBeenCalledTimes(1)
		expect(fetchMock).toHaveBeenCalledTimes(PHOTO_QUALITY_MAX_BATCHES)
		// The rest of a big backlog is the hourly sweep's.
		expect(outcome).toMatchObject({ stopped: 'batch_cap' })
	})

	it('retries each batch step with a backoff', async () => {
		const { result, stepDo } = run(
			vi
				.fn()
				.mockImplementation(async () =>
					answer({ processed: 1, remaining: 0, limited: false }),
				),
		)
		await result
		expect(stepDo.mock.calls[0]![1]).toEqual({
			retries: { limit: 2, delay: '60 seconds', backoff: 'exponential' },
		})
	})

	it('fails the step, so it is retried, when the App refuses', async () => {
		await expect(
			run(vi.fn().mockResolvedValue(new Response('no', { status: 502 })))
				.result,
		).rejects.toThrow(/photo-quality failed: 502/)
	})

	it('fails the step when the App cannot be reached', async () => {
		await expect(
			run(vi.fn().mockRejectedValue(new Error('network down'))).result,
		).rejects.toThrow('network down')
	})
})
