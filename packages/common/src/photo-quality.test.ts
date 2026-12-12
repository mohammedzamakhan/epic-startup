import { describe, expect, it } from 'vitest'
import {
	photoWaitReason,
	combinePhotoQuality,
	formatStudioIssues,
	hasLowResolution,
	isWeakPhoto,
	parsePhotoQualityIssues,
	parsePhotoQualityModelOutput,
	parseStudioIssues,
	PHOTO_QUALITY_BATCH_WORST_CASE_MS,
	PHOTO_QUALITY_CLAIM_TTL_MS,
	PHOTO_QUALITY_ISSUE_KEYS,
	PHOTO_QUALITY_JOB_TIMEOUT_MS,
	studioInstructionsForIssues,
} from './photo-quality.ts'

describe('batch timing', () => {
	it('a batch always ends before the workflow stops waiting, and long before its claim expires', () => {
		expect(PHOTO_QUALITY_BATCH_WORST_CASE_MS).toBeLessThan(
			PHOTO_QUALITY_JOB_TIMEOUT_MS,
		)
		expect(PHOTO_QUALITY_CLAIM_TTL_MS).toBeGreaterThanOrEqual(
			PHOTO_QUALITY_JOB_TIMEOUT_MS * 3,
		)
	})
})

describe('parsePhotoQualityModelOutput', () => {
	it('reads a clean answer', () => {
		expect(
			parsePhotoQualityModelOutput('{"score": 42.4, "issues": ["too_dark"]}'),
		).toEqual({ score: 42, issues: ['too_dark'] })
	})
	it('finds the object inside chatter and code fences', () => {
		expect(
			parsePhotoQualityModelOutput(
				'Here you go:\n```json\n{"score": 80, "issues": []}\n```',
			),
		).toEqual({ score: 80, issues: [] })
	})
	it('drops unknown issue keys and clamps the score', () => {
		expect(
			parsePhotoQualityModelOutput({
				score: 400,
				issues: ['blurry', 'ugly_background', 'blurry'],
			}),
		).toEqual({ score: 100, issues: ['blurry'] })
		expect(parsePhotoQualityModelOutput({ score: -5, issues: [] })).toEqual({
			score: 0,
			issues: [],
		})
	})
	it('is safe on malformed output', () => {
		for (const bad of [
			'',
			'not json',
			'{"score": "high"}',
			'{"issues": []}',
			'[1,2]',
			'}{',
			null,
			undefined,
			42,
			'{"score": NaN}',
			{ score: Number.POSITIVE_INFINITY },
		]) {
			expect(parsePhotoQualityModelOutput(bad)).toBeNull()
		}
	})
})

describe('vocabulary', () => {
	it('stays generic: no business-type words in the issue keys', () => {
		for (const key of PHOTO_QUALITY_ISSUE_KEYS) {
			expect(key).not.toMatch(/dish|food|menu|plate|drink/)
		}
	})
})

describe('resolution without the model', () => {
	it('flags a short side under 800 px', () => {
		expect(hasLowResolution(799, 4000)).toBe(true)
		expect(hasLowResolution(800, 800)).toBe(false)
		expect(hasLowResolution(null, 500)).toBe(false)
	})
	it('adds low_resolution and caps the score; leaves no model answer unscored', () => {
		expect(
			combinePhotoQuality({ width: 600, height: 900, model: null }),
		).toEqual({ score: null, issues: ['low_resolution'] })
		expect(
			combinePhotoQuality({
				width: 600,
				height: 900,
				model: { score: 90, issues: ['blurry'] },
			}),
		).toEqual({ score: 49, issues: ['blurry', 'low_resolution'] })
	})
	it('does not penalize a big photo the model could not read', () => {
		expect(
			combinePhotoQuality({ width: 2000, height: 1500, model: null }),
		).toEqual({ score: null, issues: [] })
	})
})

describe('isWeakPhoto', () => {
	it('is weak under 50 or when too small, never when unscored and clean', () => {
		expect(isWeakPhoto({ score: 49, issues: [] })).toBe(true)
		expect(isWeakPhoto({ score: 50, issues: [] })).toBe(false)
		expect(isWeakPhoto({ score: null, issues: [] })).toBe(false)
		expect(isWeakPhoto({ score: null, issues: ['low_resolution'] })).toBe(true)
	})
})

describe('stored values and studio link', () => {
	it('parses stored JSON and drops junk', () => {
		expect(parsePhotoQualityIssues('["too_dark","x"]')).toEqual(['too_dark'])
		expect(parsePhotoQualityIssues('{')).toEqual([])
		expect(parsePhotoQualityIssues(null)).toEqual([])
	})
	it('round-trips the studio issues query', () => {
		const value = formatStudioIssues(['too_dark', 'blurry'])
		expect(value).toBe('too_dark,blurry')
		expect(parseStudioIssues(value)).toEqual(['too_dark', 'blurry'])
		expect(parseStudioIssues('too_dark,<script>')).toEqual(['too_dark'])
		expect(parseStudioIssues(null)).toEqual([])
	})
})

describe('studioInstructionsForIssues', () => {
	it('turns issues into direction', () => {
		const text = studioInstructionsForIssues(['too_dark', 'blurry'])
		expect(text).toContain('Brighten')
		expect(text).toContain('sharp')
		expect(studioInstructionsForIssues([])).toBe('')
		expect(
			studioInstructionsForIssues([...PHOTO_QUALITY_ISSUE_KEYS]).length,
		).toBeLessThanOrEqual(500)
	})
})

describe('photoWaitReason', () => {
	it('a small photo is judged without the model, so it is only queued', () => {
		expect(photoWaitReason('limited', { width: 640, height: 480 })).toBe(
			'queued',
		)
		expect(photoWaitReason('no_model', { width: 640, height: 480 })).toBe(
			'queued',
		)
	})

	it('a big or unmeasured photo keeps the reason of its organization', () => {
		expect(photoWaitReason('limited', { width: 1600, height: 1200 })).toBe(
			'limited',
		)
		expect(photoWaitReason('no_model', { width: null, height: null })).toBe(
			'no_model',
		)
		expect(photoWaitReason('queued', { width: 1600, height: 1200 })).toBe(
			'queued',
		)
	})
})
