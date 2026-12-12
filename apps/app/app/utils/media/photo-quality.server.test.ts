/**
 * Photo quality scores. The model and storage are the external boundaries (a
 * mock analyzer, a stubbed reader); records, rules and limits are real.
 */
import {
	PHOTO_QUALITY_BATCH_SIZE,
	PHOTO_QUALITY_CLAIM_TTL_MS,
	PHOTO_QUALITY_CONCURRENCY,
	PHOTO_QUALITY_DAILY_LIMIT,
	PHOTO_QUALITY_READ_TIMEOUT_MS,
} from '@repo/common/photo-quality'
import {
	and,
	ConfigFlag,
	db,
	eq,
	inArray,
	OrganizationMediaAsset,
	RateLimitEntry,
} from '@repo/database'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setOrgFlag, setupSeoOrganization } from '#tests/seo-utils.ts'
import {
	createMockPhotoQualityAnalyzer,
	processPhotoQualityForOrganization,
	type PhotoQualityAnalyzer,
	sweepPhotoQuality,
} from './photo-quality.server.ts'

async function setup(flag = true) {
	const ctx = await setupSeoOrganization()
	if (flag) await setOrgFlag(ctx.organization.id, 'media.photo_quality', true)
	return ctx
}

/** Every photo a test made: archived after it, so none is left waiting. */
const madePhotos: string[] = []

afterEach(async () => {
	// The sweep reads every organization in the worker's database: a photo
	// one test leaves waiting (or the system flag a test turns on) would take
	// a slot in the next test's sweep.
	const ids = madePhotos.splice(0)
	for (let i = 0; i < ids.length; i += 90) {
		await db
			.update(OrganizationMediaAsset)
			.set({ archivedAt: new Date() })
			.where(inArray(OrganizationMediaAsset.id, ids.slice(i, i + 90)))
	}
})

async function photo(
	organizationId: string,
	values: Partial<typeof OrganizationMediaAsset.$inferInsert> = {},
) {
	const [row] = await db
		.insert(OrganizationMediaAsset)
		.values({
			organizationId,
			objectKey: `orgs/${organizationId}/media/images/${crypto.randomUUID()}.jpg`,
			mimeType: 'image/jpeg',
			width: 1600,
			height: 1200,
			source: 'library',
			...values,
		})
		.returning()
	madePhotos.push(row!.id)
	return row!
}

const readImage = vi.fn(async () => ({
	data: new Uint8Array(1234),
	mediaType: 'image/jpeg' as const,
}))

async function reload(id: string) {
	const [row] = await db
		.select()
		.from(OrganizationMediaAsset)
		.where(eq(OrganizationMediaAsset.id, id))
	return row!
}

describe('photo quality job', () => {
	it('gives a new upload a score and issues', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({
			score: 38,
			issues: ['too_dark', 'blurry'],
		})
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
		})
		expect(result).toEqual({ processed: 1, remaining: 0, limited: false })
		const row = await reload(asset.id)
		expect(row.qualityScore).toBe(38)
		expect(JSON.parse(row.qualityIssues!)).toEqual(['too_dark', 'blurry'])
		expect(row.analyzedAt).toBeInstanceOf(Date)
	})

	it('flags a short side under 800 px without the model', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id, { width: 640, height: 480 })
		const analyzer = createMockPhotoQualityAnalyzer({ score: 90 })
		await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
		})
		expect(analyzer.calls).toBe(0)
		const row = await reload(asset.id)
		expect(JSON.parse(row.qualityIssues!)).toContain('low_resolution')
		expect(row.qualityScore).toBeNull()
		expect(row.analyzedAt).toBeInstanceOf(Date)
	})

	it('leaves a failed analysis unscored and tries once more, then gives up', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const failing = createMockPhotoQualityAnalyzer({ fail: true })
		await processPhotoQualityForOrganization(organization.id, {
			analyzer: failing,
			readImage: readImage as never,
		})
		let row = await reload(asset.id)
		expect(row.qualityScore).toBeNull()
		expect(row.qualityAttempts).toBe(1)
		expect(row.analyzedAt).toBeNull()

		const second = await processPhotoQualityForOrganization(organization.id, {
			analyzer: failing,
			readImage: readImage as never,
		})
		row = await reload(asset.id)
		expect(row.qualityAttempts).toBe(2)
		expect(row.qualityScore).toBeNull()
		expect(row.analyzedAt).toBeInstanceOf(Date)
		expect(second.remaining).toBe(0)
		// No third try.
		const third = await processPhotoQualityForOrganization(organization.id, {
			analyzer: failing,
			readImage: readImage as never,
		})
		expect(third.processed).toBe(0)
		expect(failing.calls).toBe(2)
	})

	it('without a model leaves photos waiting, and only flags the small ones', async () => {
		const { organization } = await setup()
		const big = await photo(organization.id)
		const small = await photo(organization.id, { width: 500, height: 400 })
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: null,
			readImage: readImage as never,
		})
		// The big photo is not offered to a batch without a model, and it is not
		// closed as analyzed either: a key added later still scores it.
		expect(result.remaining).toBe(0)
		expect((await reload(big.id)).analyzedAt).toBeNull()
		expect(JSON.parse((await reload(small.id)).qualityIssues!)).toContain(
			'low_resolution',
		)
	})

	it('two batches at once never analyze the same photo twice', async () => {
		const { organization } = await setup()
		for (let i = 0; i < 6; i += 1) await photo(organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const deps = {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		}
		const [a, b] = await Promise.all([
			processPhotoQualityForOrganization(organization.id, deps),
			processPhotoQualityForOrganization(organization.id, deps),
		])
		expect(a.processed + b.processed).toBe(6)
		expect(analyzer.calls).toBe(6)
	})

	it('a batch gives back the claims of photos it did not finish', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => false,
		})
		expect((await reload(asset.id)).qualityClaimedAt).toBeNull()
		const next = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(next.processed).toBe(1)
	})

	it('without a model, big photos never hold up the small ones behind them', async () => {
		const { organization } = await setup()
		for (let i = 0; i < 12; i += 1) await photo(organization.id)
		const small = await photo(organization.id, { width: 500, height: 400 })
		const reader = vi.fn(async () => ({
			data: new Uint8Array(10),
			mediaType: 'image/jpeg' as const,
		}))
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: null,
			readImage: reader as never,
		})
		expect(JSON.parse((await reload(small.id)).qualityIssues!)).toContain(
			'low_resolution',
		)
		// The 12 big photos were not even read, and are not counted as waiting.
		expect(reader).not.toHaveBeenCalled()
		expect(result.remaining).toBe(0)
	})

	it('the sweep is not filled by organizations that cannot be scored', async () => {
		// Older waiting images belong to organizations with the flag off; the one
		// with the flag on still gets its turn.
		const unflagged = await Promise.all(
			Array.from({ length: 30 }, () => setup(false)),
		)
		for (const ctx of unflagged) {
			await photo(ctx.organization.id, { createdAt: new Date('1990-01-01') })
		}
		const flagged = await setup(true)
		await photo(flagged.organization.id, { createdAt: new Date('1995-01-01') })
		const wake = vi.fn(async (_id: string) => true)
		await sweepPhotoQuality({
			wake,
			analyzer: createMockPhotoQualityAnalyzer(),
		})
		const woken = wake.mock.calls.map((call) => call[0])
		expect(woken).toContain(flagged.organization.id)
		for (const ctx of unflagged) {
			expect(woken).not.toContain(ctx.organization.id)
		}
	})

	it('only reads photos a person put in the library, never attachments', async () => {
		const { organization } = await setup()
		const note = await photo(organization.id, { source: 'note' })
		const chat = await photo(organization.id, { source: 'chat' })
		const studio = await photo(organization.id, { source: 'ai-studio' })
		const analyzer = createMockPhotoQualityAnalyzer({ score: 80 })
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(result).toEqual({ processed: 1, remaining: 0, limited: false })
		expect((await reload(studio.id)).qualityScore).toBe(80)
		expect((await reload(note.id)).analyzedAt).toBeNull()
		expect((await reload(chat.id)).analyzedAt).toBeNull()
	})

	it('does not write a score for a photo replaced while it was being read', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const replacingReader = vi.fn(async () => {
			await db
				.update(OrganizationMediaAsset)
				.set({
					objectKey: `orgs/${organization.id}/media/images/replaced.jpg`,
					analyzedAt: null,
					qualityClaimedAt: null,
				})
				.where(eq(OrganizationMediaAsset.id, asset.id))
			return { data: new Uint8Array(1234), mediaType: 'image/jpeg' as const }
		})
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 12 }),
			readImage: replacingReader as never,
			spend: async () => true,
		})
		expect(result.processed).toBe(0)
		const row = await reload(asset.id)
		expect(row.qualityScore).toBeNull()
		expect(row.analyzedAt).toBeNull()
		// The new file is still waiting to be scored.
		expect(result.remaining).toBe(1)
	})

	it('a replace that lands before the claim leaves the new file free for the run it woke', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const newKey = `orgs/${organization.id}/media/images/replaced.jpg`
		// The replace commits after this batch selected the old file but before
		// it claimed the row: the row now holds the new file and this batch's
		// claim. The batch still reads the old file it selected.
		const raceReader = vi.fn(async () => {
			await db
				.update(OrganizationMediaAsset)
				.set({ objectKey: newKey, analyzedAt: null })
				.where(eq(OrganizationMediaAsset.id, asset.id))
			return { data: new Uint8Array(1234), mediaType: 'image/jpeg' as const }
		})
		const first = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 12 }),
			readImage: raceReader as never,
			spend: async () => true,
		})
		expect(first.processed).toBe(0)
		const after = await reload(asset.id)
		expect(after.qualityScore).toBeNull()
		// The batch gave its claim back instead of holding the new file for ten
		// minutes.
		expect(after.qualityClaimedAt).toBeNull()

		// The workflow the replace woke scores the new file at once.
		const woken = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 77 }),
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(woken.processed).toBe(1)
		const scored = await reload(asset.id)
		expect(scored.objectKey).toBe(newKey)
		expect(scored.qualityScore).toBe(77)
	})

	it("never clears another run's claim", async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		// A fixed clock: the other run's claim is always a different instant
		// from this run's, however long the setup takes.
		const startedAt = new Date()
		const otherClaim = new Date(startedAt.getTime() + 1)
		// Another run takes the row over (its own claim) while this one works.
		const takeover = vi.fn(async () => {
			await db
				.update(OrganizationMediaAsset)
				.set({ qualityClaimedAt: otherClaim })
				.where(eq(OrganizationMediaAsset.id, asset.id))
			return { data: new Uint8Array(1234), mediaType: 'image/jpeg' as const }
		})
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 50 }),
			readImage: takeover as never,
			spend: async () => true,
			now: () => startedAt,
		})
		expect(result.processed).toBe(0)
		const row = await reload(asset.id)
		expect(row.qualityScore).toBeNull()
		expect(row.qualityClaimedAt?.getTime()).toBe(otherClaim.getTime())
	})

	it('a batch whose claim expired mid-run never overwrites the newer batch that took the photo over', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		let resume!: () => void
		const stalled = new Promise<void>((resolve) => (resume = resolve))
		let started!: () => void
		const inModel = new Promise<void>((resolve) => (started = resolve))
		// The first batch stalls in its model call past the claim's lease.
		const slow: PhotoQualityAnalyzer = {
			name: 'mock',
			async analyze() {
				started()
				await stalled
				return { score: 20, issues: ['blurry'] }
			},
		}
		const first = processPhotoQualityForOrganization(organization.id, {
			analyzer: slow,
			readImage: readImage as never,
			spend: async () => true,
		})
		await inModel
		// A later batch finds the lease expired, claims the photo and scores it.
		const later = new Date(Date.now() + PHOTO_QUALITY_CLAIM_TTL_MS + 1000)
		const second = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 90 }),
			readImage: readImage as never,
			spend: async () => true,
			now: () => later,
		})
		expect(second.processed).toBe(1)
		resume()
		expect((await first).processed).toBe(0)
		const row = await reload(asset.id)
		expect(row.qualityScore).toBe(90)
		expect(JSON.parse(row.qualityIssues!)).toEqual([])
	})

	it('spends nothing on a file replaced between the read and the claim', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const spend = vi.fn(async () => true)
		const reader = vi.fn(async () => ({
			data: new Uint8Array(1234),
			mediaType: 'image/jpeg' as const,
		}))
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 40 }),
			readImage: reader as never,
			spend,
			beforeClaim: async () => {
				await db
					.update(OrganizationMediaAsset)
					.set({ objectKey: `orgs/${organization.id}/media/images/new.jpg` })
					.where(eq(OrganizationMediaAsset.id, asset.id))
			},
		})
		expect(result.processed).toBe(0)
		expect(spend).not.toHaveBeenCalled()
		expect(reader).not.toHaveBeenCalled()
		const row = await reload(asset.id)
		expect(row.qualityClaimedAt).toBeNull()
		expect(result.remaining).toBe(1)
	})

	it('counts a failure from the claimed row, so a photo never gets a third try', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const failing = createMockPhotoQualityAnalyzer({ fail: true })
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer: failing,
			readImage: readImage as never,
			spend: async () => true,
			// Another batch failed this photo once after we read it.
			beforeClaim: async () => {
				await db
					.update(OrganizationMediaAsset)
					.set({ qualityAttempts: 1 })
					.where(eq(OrganizationMediaAsset.id, asset.id))
			},
		})
		expect(result.processed).toBe(1)
		const row = await reload(asset.id)
		expect(row.qualityAttempts).toBe(2)
		expect(row.analyzedAt).toBeInstanceOf(Date)
	})

	it('the sweep accepts every true-like flag value an organization can store', async () => {
		const ctx = await setup(false)
		await setOrgFlag(ctx.organization.id, 'media.photo_quality', 'on')
		await photo(ctx.organization.id)
		const wake = vi.fn(async (_id: string) => true)
		await sweepPhotoQuality({
			wake,
			analyzer: createMockPhotoQualityAnalyzer(),
		})
		expect(wake.mock.calls.map((call) => call[0])).toContain(
			ctx.organization.id,
		)
	})

	it('skips archived, draft and non-image media', async () => {
		const { organization } = await setup()
		await photo(organization.id, { archivedAt: new Date() })
		await photo(organization.id, { status: 'draft' })
		await photo(organization.id, { mimeType: 'video/mp4' })
		const analyzer = createMockPhotoQualityAnalyzer({ score: 80 })
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
		})
		expect(result).toEqual({ processed: 0, remaining: 0, limited: false })
		expect(analyzer.calls).toBe(0)
	})

	it('does nothing while the flag is off and never touches another organization', async () => {
		const off = await setup(false)
		const on = await setup(true)
		const offAsset = await photo(off.organization.id)
		const otherAsset = await photo(on.organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const offResult = await processPhotoQualityForOrganization(
			off.organization.id,
			{ analyzer, readImage: readImage as never },
		)
		expect(offResult.processed).toBe(0)
		expect((await reload(offAsset.id)).analyzedAt).toBeNull()
		await processPhotoQualityForOrganization(on.organization.id, {
			analyzer,
			readImage: readImage as never,
		})
		expect((await reload(otherAsset.id)).qualityScore).toBe(70)
		expect((await reload(offAsset.id)).qualityScore).toBeNull()
	})

	it('stops at the daily limit and resumes later', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 60 })
		const spend = vi.fn(async () => false)
		const limited = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend,
		})
		// Nothing else can make progress today: the big photo needs the model.
		expect(limited).toEqual({ processed: 0, remaining: 0, limited: true })
		expect((await reload(asset.id)).analyzedAt).toBeNull()
		const resumed = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(resumed.processed).toBe(1)
	})

	it('with the daily budget used up, scores every small photo and leaves the big ones waiting', async () => {
		const { organization } = await setup()
		// The big photos are the oldest, so they would fill the batch first.
		const big = []
		for (let i = 0; i < 4; i += 1) {
			big.push(
				await photo(organization.id, {
					createdAt: new Date(Date.now() - (60 - i) * 1000),
				}),
			)
		}
		const small = []
		for (let i = 0; i < 4; i += 1) {
			small.push(
				await photo(organization.id, {
					width: 640,
					height: 480,
					createdAt: new Date(Date.now() - (30 - i) * 1000),
				}),
			)
		}
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const spend = vi.fn(async () => false)
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend,
			peek: async () => false,
		})
		expect(result).toEqual({ processed: 4, remaining: 0, limited: true })
		expect(analyzer.calls).toBe(0)
		expect(spend).not.toHaveBeenCalled()
		for (const asset of small) {
			const row = await reload(asset.id)
			expect(row.analyzedAt).not.toBeNull()
			expect(JSON.parse(row.qualityIssues!)).toContain('low_resolution')
		}
		for (const asset of big) {
			const row = await reload(asset.id)
			expect(row.analyzedAt).toBeNull()
			expect(row.qualityClaimedAt).toBeNull()
			expect(row.qualityAttempts).toBe(0)
		}
	})

	it('a spend that fails on one big photo does not stop the small photos in the batch', async () => {
		const { organization } = await setup()
		const at = (second: number) => new Date(Date.now() - (60 - second) * 1000)
		const big = [
			await photo(organization.id, { createdAt: at(0) }),
			await photo(organization.id, { createdAt: at(2) }),
			await photo(organization.id, { createdAt: at(4) }),
		]
		const small = [
			await photo(organization.id, {
				width: 640,
				height: 480,
				createdAt: at(1),
			}),
			await photo(organization.id, {
				width: 500,
				height: 900,
				createdAt: at(3),
			}),
			await photo(organization.id, {
				width: 300,
				height: 300,
				createdAt: at(5),
			}),
		]
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => false,
			peek: async () => true,
		})
		expect(result).toEqual({ processed: 3, remaining: 0, limited: true })
		expect(analyzer.calls).toBe(0)
		for (const asset of small) {
			expect((await reload(asset.id)).analyzedAt).not.toBeNull()
		}
		for (const asset of big) {
			const row = await reload(asset.id)
			expect(row.analyzedAt).toBeNull()
			expect(row.qualityClaimedAt).toBeNull()
			expect(row.qualityAttempts).toBe(0)
		}
	})

	it('paces a backfill: one batch of six photos per call', async () => {
		const { organization } = await setup()
		for (let i = 0; i < 9; i += 1) await photo(organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 60 })
		const first = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(first).toEqual({
			processed: PHOTO_QUALITY_BATCH_SIZE,
			remaining: 9 - PHOTO_QUALITY_BATCH_SIZE,
			limited: false,
		})
	})

	it('scores at most three photos at once', async () => {
		const { organization } = await setup()
		for (let i = 0; i < 6; i += 1) await photo(organization.id)
		let running = 0
		let peak = 0
		const analyzer: PhotoQualityAnalyzer = {
			name: 'mock',
			async analyze() {
				running += 1
				peak = Math.max(peak, running)
				await new Promise((resolve) => setTimeout(resolve, 5))
				running -= 1
				return { score: 70, issues: [] }
			},
		}
		const result = await processPhotoQualityForOrganization(organization.id, {
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(result.processed).toBe(6)
		expect(peak).toBe(PHOTO_QUALITY_CONCURRENCY)
	})

	it('a read that hangs times out, so the batch ends and the photo is tried again later', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			const { organization } = await setup()
			const asset = await photo(organization.id)
			let signal: AbortSignal | undefined
			const hanging = vi.fn(
				(_asset: unknown, options?: { signal?: AbortSignal }) => {
					signal = options?.signal
					return new Promise<never>(() => {})
				},
			)
			const pending = processPhotoQualityForOrganization(organization.id, {
				analyzer: createMockPhotoQualityAnalyzer({ score: 70 }),
				readImage: hanging as never,
				spend: async () => true,
			})
			await vi.advanceTimersByTimeAsync(PHOTO_QUALITY_READ_TIMEOUT_MS + 1)
			const result = await pending
			// The read itself is cancelled at the deadline, not just abandoned.
			expect(signal?.aborted).toBe(true)
			expect(result.processed).toBe(1)
			const row = await reload(asset.id)
			expect(row.qualityAttempts).toBe(1)
			expect(row.analyzedAt).toBeNull()
			expect(row.qualityClaimedAt).toBeNull()
		} finally {
			vi.useRealTimers()
			consoleError.mockRestore()
		}
	})

	it('the sweep is not starved by more than 25 organizations that cannot progress', async () => {
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const old = new Date('1990-01-01')
		// 10 organizations over today's budget, 10 whose only photo another
		// batch holds, and 10 flagged twice over (organization row off, system
		// row on): all with older photos than the one that can progress.
		const stuck: string[] = []
		for (let i = 0; i < 10; i += 1) {
			const ctx = await setup()
			await photo(ctx.organization.id, { createdAt: old })
			const now = Date.now()
			await db.insert(RateLimitEntry).values(
				Array.from({ length: PHOTO_QUALITY_DAILY_LIMIT }, (_, n) => ({
					keyId: `photo-quality:org:${ctx.organization.id}`,
					keyType: 'org',
					keyValue: ctx.organization.id,
					createdAt: new Date(now - n),
				})),
			)
			stuck.push(ctx.organization.id)
		}
		for (let i = 0; i < 10; i += 1) {
			const ctx = await setup()
			await photo(ctx.organization.id, {
				createdAt: old,
				qualityClaimedAt: new Date(),
			})
			stuck.push(ctx.organization.id)
		}
		for (let i = 0; i < 10; i += 1) {
			const ctx = await setup(false)
			await setOrgFlag(ctx.organization.id, 'media.photo_quality', false)
			await photo(ctx.organization.id, { createdAt: old })
			stuck.push(ctx.organization.id)
		}
		await db
			.update(ConfigFlag)
			.set({ value: true })
			.where(
				and(
					eq(ConfigFlag.key, 'media.photo_quality'),
					eq(ConfigFlag.level, 'system'),
				),
			)
		try {
			// Older than anything other test files leave waiting (they use the
			// current time), younger than the stuck.
			const ready = await setup()
			await photo(ready.organization.id, { createdAt: new Date('1995-01-01') })
			const wake = vi.fn(async (_id: string) => true)
			await sweepPhotoQuality({ wake, analyzer })
			const woken = wake.mock.calls.map((call) => call[0])
			expect(woken).toContain(ready.organization.id)
			for (const id of stuck) expect(woken).not.toContain(id)
		} finally {
			await db
				.update(ConfigFlag)
				.set({ value: false })
				.where(
					and(
						eq(ConfigFlag.key, 'media.photo_quality'),
						eq(ConfigFlag.level, 'system'),
					),
				)
		}
	})

	it('without a model, photos whose reads keep failing stop holding sweep slots', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			// More than a sweep's window of organizations, older than anything
			// else waiting, each with an unmeasured photo that can never be read.
			const stuck: string[] = []
			for (let i = 0; i < 26; i += 1) {
				const ctx = await setup()
				await photo(ctx.organization.id, {
					width: null,
					height: null,
					createdAt: new Date('1990-01-01'),
				})
				stuck.push(ctx.organization.id)
			}
			const ready = await setup()
			const small = await photo(ready.organization.id, {
				width: 640,
				height: 480,
				createdAt: new Date('1995-01-01'),
			})
			const unreadable = vi.fn(async () => {
				throw new Error('gone')
			})
			const deps = { analyzer: null, readImage: unreadable as never }
			// The workflow a wake starts, run in place.
			const wake = vi.fn(async (id: string) => {
				await processPhotoQualityForOrganization(id, deps)
				return true
			})
			// Two failed reads reach the cap. 26 organizations fill a window of
			// 25, so the last one reaches it two sweeps later: four sweeps close
			// every stuck photo, and the ready organization gets a slot in them.
			for (let run = 0; run < 4; run += 1) {
				await sweepPhotoQuality({ ...deps, wake })
			}
			for (const id of stuck) {
				const [row] = await db
					.select({ analyzedAt: OrganizationMediaAsset.analyzedAt })
					.from(OrganizationMediaAsset)
					.where(eq(OrganizationMediaAsset.organizationId, id))
				expect(row?.analyzedAt).not.toBeNull()
			}
			expect(wake.mock.calls.map((call) => call[0])).toContain(
				ready.organization.id,
			)
			expect((await reload(small.id)).analyzedAt).not.toBeNull()
		} finally {
			consoleError.mockRestore()
		}
	})

	it('without a model, a big photo that was read stays waiting for a key', async () => {
		const { organization } = await setup()
		const asset = await photo(organization.id, { width: null, height: null })
		const big = vi.fn(async () => ({
			data: new Uint8Array(1234),
			mediaType: 'image/jpeg' as const,
		}))
		for (let i = 0; i < 3; i += 1) {
			await processPhotoQualityForOrganization(organization.id, {
				analyzer: null,
				readImage: big as never,
			})
		}
		const row = await reload(asset.id)
		expect(row.qualityAttempts).toBe(0)
		expect(row.analyzedAt).toBeNull()
		const scored = await processPhotoQualityForOrganization(organization.id, {
			analyzer: createMockPhotoQualityAnalyzer({ score: 80 }),
			readImage: big as never,
			spend: async () => true,
		})
		expect(scored.processed).toBe(1)
		expect((await reload(asset.id)).qualityScore).toBe(80)
	})

	it('without a model, the sweep leaves out organizations with only big photos', async () => {
		const big = await setup()
		await photo(big.organization.id, { createdAt: new Date('1990-01-01') })
		const small = await setup()
		await photo(small.organization.id, {
			width: 500,
			height: 400,
			createdAt: new Date('1995-01-01'),
		})
		const wake = vi.fn(async (_id: string) => true)
		await sweepPhotoQuality({ wake, analyzer: null })
		const woken = wake.mock.calls.map((call) => call[0])
		expect(woken).toContain(small.organization.id)
		expect(woken).not.toContain(big.organization.id)
	})

	it('scores at most one organization itself when the workflow cannot be reached', async () => {
		const orgs = [await setup(), await setup(), await setup()]
		for (const ctx of orgs) await photo(ctx.organization.id)
		const analyzer = createMockPhotoQualityAnalyzer({ score: 70 })
		const result = await sweepPhotoQuality({
			wake: async () => false,
			analyzer,
			readImage: readImage as never,
			spend: async () => true,
		})
		expect(result.inline).toBe(1)
		expect(analyzer.calls).toBe(1)
	})

	it('the sweep wakes the workflow for flagged organizations with waiting images', async () => {
		const flagged = await setup(true)
		const unflagged = await setup(false)
		await photo(flagged.organization.id, { createdAt: new Date('1995-01-01') })
		await photo(unflagged.organization.id, {
			createdAt: new Date('1990-01-01'),
		})
		const wake = vi.fn(async () => true)
		const result = await sweepPhotoQuality({
			wake,
			analyzer: createMockPhotoQualityAnalyzer(),
		})
		expect(wake).toHaveBeenCalledWith(flagged.organization.id)
		expect(wake).not.toHaveBeenCalledWith(unflagged.organization.id)
		expect(result.woken).toBeGreaterThanOrEqual(1)
	})
})
