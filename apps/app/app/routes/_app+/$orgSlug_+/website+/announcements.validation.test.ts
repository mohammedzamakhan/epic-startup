/**
 * #716 and #721: the announcement form's validation messages come back in the
 * active UI language from both the browser schema and the server action, and
 * saving without touching the show window keeps the stored instants.
 */
import { parseWithZod } from '@conform-to/zod/v4'
import { i18n } from '@lingui/core'
import { msg } from '@lingui/macro'
import { serializeLocalizedString } from '@repo/common/site-locales'
import { db, eq, Organization, OrganizationAnnouncement } from '@repo/database'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAnnouncementSchema } from '#app/components/settings/cards/organization/announcement-sheet.tsx'
import { createRequestI18n } from '#app/modules/lingui/lingui.server.ts'
import { loadCatalog } from '#app/modules/lingui/lingui.ts'
import type * as KvCacheModule from '#app/utils/sites/kv-cache.server.ts'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import {
	createAuthenticatedRequest,
	createTestOrganization,
	createTestSession,
} from '#tests/test-utils.ts'
import { action } from './announcements.tsx'

vi.mock('#app/utils/sites/kv-cache.server.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof KvCacheModule>()
	return { ...actual, purgeOrganizationSiteCache: vi.fn(async () => true) }
})

const base = {
	intent: 'create-announcement',
	contentJson: serializeLocalizedString({ en: 'Closed for Eid' }),
	defaultLocale: 'en',
	type: 'info',
	isEnabled: 'true',
}

type Messages = {
	english: string
	arabic: string
	fields: Record<string, string>
	field: string
}

// One bad input per validation rule, with its message in each language.
const CASES: Record<string, Messages> = {
	'a show window that is not a date': {
		field: 'startsAtLocal',
		fields: { startsAtLocal: 'tomorrow' },
		english: 'Enter a valid date and time',
		arabic: 'أدخل تاريخًا ووقتًا صالحين',
	},
	'a show window that ends before it starts': {
		field: 'endsAtLocal',
		fields: {
			startsAtLocal: '2026-12-10T10:00',
			endsAtLocal: '2026-12-10T09:00',
		},
		english: 'Show until must be after Show from',
		arabic: 'يجب أن يكون وقت «العرض حتى» بعد وقت «العرض من»',
	},
	'empty content in the default language': {
		field: 'contentJson',
		fields: { contentJson: serializeLocalizedString({ en: '  ' }) },
		english: 'Content is required in the default language',
		arabic: 'المحتوى مطلوب باللغة الافتراضية',
	},
	'content that is too long': {
		field: 'contentJson',
		fields: { contentJson: serializeLocalizedString({ en: 'x'.repeat(501) }) },
		english: 'Content for en must be 500 characters or less',
		arabic: 'يجب ألا يتجاوز المحتوى بلغة en 500 حرف',
	},
	'a link without a URL': {
		field: 'linkUrl',
		fields: { addLink: 'on', linkUrl: '' },
		english: 'Link URL is required when a link is enabled',
		arabic: 'رابط URL مطلوب عند تفعيل الرابط',
	},
	'an unsafe link': {
		field: 'linkUrl',
		fields: { addLink: 'on', linkUrl: 'javascript:alert(1)' },
		english: 'Enter an http(s) URL or a path starting with /',
		arabic: 'أدخل رابط http(s) أو مسارًا يبدأ بـ /',
	},
	'a link label that is too long': {
		field: 'linkLabelJson',
		fields: {
			addLink: 'on',
			linkUrl: '/menu',
			linkLabelJson: serializeLocalizedString({ en: 'x'.repeat(81) }),
		},
		english: 'Link label for en is too long',
		arabic: 'نص الرابط بلغة en طويل جدًا',
	},
}

function errorsOf(reply: unknown, field: string): string[] {
	const error = (reply as { error?: Record<string, string[] | null> }).error
	return error?.[field] ?? []
}

function formOf(fields: Record<string, string>) {
	const formData = new FormData()
	for (const [key, value] of Object.entries({ ...base, ...fields })) {
		formData.set(key, value)
	}
	return formData
}

describe('browser validation (#716)', () => {
	beforeAll(async () => {
		await loadCatalog('ar')
	})
	afterAll(async () => {
		await loadCatalog('en')
	})

	describe.each(Object.entries(CASES))('%s', (_name, testCase) => {
		it('is reported in English', async () => {
			await loadCatalog('en')
			const submission = parseWithZod(formOf(testCase.fields), {
				schema: createAnnouncementSchema((d) => i18n._(d)),
			})
			expect(errorsOf(submission.reply(), testCase.field)).toContain(
				testCase.english,
			)
		})

		it('is reported in Arabic', async () => {
			await loadCatalog('ar')
			const submission = parseWithZod(formOf(testCase.fields), {
				schema: createAnnouncementSchema((d) => i18n._(d)),
			})
			expect(errorsOf(submission.reply(), testCase.field)).toContain(
				testCase.arabic,
			)
		})
	})
})

async function setup(timeZone?: string) {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id, 'admin')
	if (timeZone) {
		await db
			.update(Organization)
			.set({ staffingTimeZone: timeZone })
			.where(eq(Organization.id, organization.id))
	}
	const { cookie } = await createTestSession(user.id)
	return { organization, cookie }
}
type Ctx = Awaited<ReturnType<typeof setup>>

async function post(
	ctx: Ctx,
	fields: Record<string, string>,
	language: 'en' | 'ar' = 'en',
) {
	const response = (await action({
		request: createAuthenticatedRequest(
			`http://localhost:3000/${ctx.organization.slug}/website/announcements?lng=${language}`,
			{
				method: 'POST',
				body: new URLSearchParams({ ...base, ...fields }),
			},
			ctx.cookie,
		),
		params: { orgSlug: ctx.organization.slug },
		context: {},
	} as never)) as Response
	return {
		status: response.status,
		body: (await response.json()) as {
			status: string
			result?: unknown
		},
	}
}

const rows = (ctx: Ctx) =>
	db
		.select()
		.from(OrganizationAnnouncement)
		.where(eq(OrganizationAnnouncement.organizationId, ctx.organization.id))

describe('server validation (#716)', () => {
	describe.each(Object.entries(CASES))('%s', (_name, testCase) => {
		it.each([
			['en', testCase.english],
			['ar', testCase.arabic],
		] as const)('is reported in %s', async (language, message) => {
			const ctx = await setup()
			const { body } = await post(ctx, testCase.fields, language)
			expect(body.status).toBe('error')
			expect(errorsOf(body.result, testCase.field)).toContain(message)
			expect(await rows(ctx)).toHaveLength(0)
		})
	})

	it.each([
		['en', 'That time does not exist in your time zone'],
		['ar', 'هذا الوقت غير موجود في منطقتك الزمنية'],
	] as const)(
		'reports a wall time skipped by daylight saving in %s',
		async (language, message) => {
			const ctx = await setup('America/New_York')
			// 02:30 on 2026-03-08 does not exist in New York.
			const { status, body } = await post(
				ctx,
				{ startsAtLocal: '2026-03-08T02:30' },
				language,
			)
			expect(status).toBe(400)
			expect(errorsOf(body.result, 'startsAtLocal')).toContain(message)
			expect(await rows(ctx)).toHaveLength(0)
		},
	)

	it('reports a window that ends before it starts after the zone conversion', async () => {
		const ctx = await setup('America/New_York')
		// Text order says "after" but the repeated hour makes the end earlier:
		// the stored start is the second 01:30, the end is the first 01:45.
		const { status, body } = await post(
			ctx,
			{
				intent: 'create-announcement',
				startsAtLocal: '2026-11-01T01:30',
				startsAtIso: '2026-11-01T06:30:00.000Z',
				endsAtLocal: '2026-11-01T01:45',
				endsAtIso: '2026-11-01T05:45:00.000Z',
			},
			'ar',
		)
		expect(status).toBe(400)
		expect(errorsOf(body.result, 'endsAtLocal')).toContain(
			'يجب أن يكون وقت «العرض حتى» بعد وقت «العرض من»',
		)
	})

	it('reports an unknown announcement on update in the active language', async () => {
		const ctx = await setup()
		const { status, body } = await post(
			ctx,
			{ intent: 'update-announcement', id: 'missing' },
			'ar',
		)
		expect(status).toBe(404)
		expect(
			((body.result as { error?: { '': string[] } }).error ?? {})[''],
		).toContain('لم يتم العثور على الإعلان')
	})
})

describe('saving without editing the show window (#721)', () => {
	it('keeps the stored instant of the repeated daylight-saving hour', async () => {
		const ctx = await setup('America/New_York')
		const secondPass = '2026-11-01T06:30:00.000Z' // 01:30 EST, the second 01:30
		const created = await post(ctx, {
			startsAtLocal: '2026-11-01T01:30',
			startsAtIso: secondPass,
		})
		expect(created.body.status).toBe('success')
		const [row] = await rows(ctx)
		expect(row!.startsAt?.toISOString()).toBe(secondPass)

		// Later, only the text changes: the displayed wall time is sent again
		// with the stored instant and the start does not move an hour.
		const updated = await post(ctx, {
			intent: 'update-announcement',
			id: row!.id,
			contentJson: serializeLocalizedString({ en: 'Closed for the holiday' }),
			startsAtLocal: '2026-11-01T01:30',
			startsAtIso: secondPass,
		})
		expect(updated.body.status).toBe('success')
		const [after] = await rows(ctx)
		expect(after!.startsAt?.toISOString()).toBe(secondPass)
	})

	it('converts the wall time when the start was edited', async () => {
		const ctx = await setup('America/New_York')
		const { body } = await post(ctx, {
			startsAtLocal: '2026-07-04T18:00',
			// A stale instant for another time must not win over the edit.
			startsAtIso: '2026-11-01T06:30:00.000Z',
		})
		expect(body.status).toBe('success')
		const [row] = await rows(ctx)
		expect(row!.startsAt?.toISOString()).toBe('2026-07-04T22:00:00.000Z')
	})
})

describe('a window stored before the site zone changed (#721)', () => {
	it('saves content-only edits whose wall times read backwards in the new zone', async () => {
		// Created while the zone was UTC: 05:45Z to 06:30Z (45 minutes). In New
		// York that reads 01:45 (EDT) to 01:30 (EST), which text order refuses.
		const ctx = await setup('America/New_York')
		const [row] = await db
			.insert(OrganizationAnnouncement)
			.values({
				organizationId: ctx.organization.id,
				content: serializeLocalizedString({ en: 'Closed' }),
				type: 'info',
				isEnabled: true,
				position: 1,
				startsAt: new Date('2026-11-01T05:45:00Z'),
				endsAt: new Date('2026-11-01T06:30:00Z'),
			})
			.returning()
		const { status, body } = await post(ctx, {
			intent: 'update-announcement',
			id: row!.id,
			contentJson: serializeLocalizedString({ en: 'Closed for the holiday' }),
			startsAtLocal: '2026-11-01T01:45',
			startsAtIso: '2026-11-01T05:45:00.000Z',
			endsAtLocal: '2026-11-01T01:30',
			endsAtIso: '2026-11-01T06:30:00.000Z',
		})
		expect(status).toBe(200)
		expect(body.status).toBe('success')
		const [after] = await rows(ctx)
		expect(after!.startsAt?.toISOString()).toBe('2026-11-01T05:45:00.000Z')
		expect(after!.endsAt?.toISOString()).toBe('2026-11-01T06:30:00.000Z')
	})

	it('still refuses an edited window that ends before it starts', async () => {
		const ctx = await setup('America/New_York')
		const { body } = await post(ctx, {
			startsAtLocal: '2026-12-10T10:00',
			endsAtLocal: '2026-12-10T09:00',
		})
		expect(body.status).toBe('error')
		expect(await rows(ctx)).toHaveLength(0)
	})
})

describe('per-request language (#716)', () => {
	it('keeps two concurrent requests in their own language and leaves the shared i18n alone', async () => {
		await loadCatalog('en')
		const url = 'http://localhost:3000/x/website/announcements'
		const [english, arabic] = await Promise.all([
			createRequestI18n(new Request(`${url}?lng=en`)),
			createRequestI18n(new Request(`${url}?lng=ar`)),
		])
		const descriptor = msg`Content is required`
		expect(english._(descriptor)).toBe('Content is required')
		expect(arabic._(descriptor)).toBe('المحتوى مطلوب')
		// The isolate-wide instance did not move.
		expect(i18n.locale).toBe('en')
	})
})
