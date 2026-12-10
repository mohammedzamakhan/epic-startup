/**
 * Restoring a version must never overwrite an edit saved after the draft was
 * checked (#717): the check and the replacement are one atomic batch.
 */
import {
	db,
	eq,
	WebsitePage,
	WebsitePageSection,
	WebsiteVersion,
} from '@repo/database'
import { entityKind } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { publishWebsitePage } from './publish-page.server.ts'
import { restoreVersion } from './version-actions.server.ts'
import {
	loadDraftSections,
	draftGuardStatement,
	readDraftFingerprint,
	replaceDraftSectionsIfUnchanged,
	StaleDraftError,
} from './versions.server.ts'
import { hashSections } from './versions.ts'

async function setup() {
	const user = await insertTestUser()
	const organization = await createTestOrganization(user.id, 'admin')
	const [page] = await db
		.insert(WebsitePage)
		.values({
			organizationId: organization.id,
			createdById: user.id,
			title: 'Hours',
			slug: 'hours',
		})
		.returning({ id: WebsitePage.id })
	await db.insert(WebsitePageSection).values({
		pageId: page!.id,
		type: 'text',
		position: 0,
		config: JSON.stringify({ text: 'Open 9 to 5' }),
	})
	return { user, organization, pageId: page!.id }
}

async function saveText(pageId: string, text: string) {
	await db
		.update(WebsitePageSection)
		.set({ config: JSON.stringify({ text }) })
		.where(eq(WebsitePageSection.pageId, pageId))
}

async function texts(pageId: string) {
	return (await loadDraftSections(pageId)).map(
		(section) => (JSON.parse(section.config) as { text: string }).text,
	)
}

describe('restoreVersion (#717)', () => {
	it('puts the version content into the draft', async () => {
		const { user, organization, pageId } = await setup()
		await publishWebsitePage(pageId, db, { publishedById: user.id })
		await saveText(pageId, 'Open 10 to 6')
		const [version] = await db
			.select({ id: WebsiteVersion.id })
			.from(WebsiteVersion)
			.where(eq(WebsiteVersion.pageId, pageId))
		const result = await restoreVersion({
			organizationId: organization.id,
			pageId,
			versionId: version!.id,
			expectedDraftHash: await hashSections(await loadDraftSections(pageId)),
		})
		expect(result).toMatchObject({ ok: true, kind: 'page' })
		expect(await texts(pageId)).toEqual(['Open 9 to 5'])
	})

	it('refuses with stale_version when the draft is not the one the operator saw', async () => {
		const { user, organization, pageId } = await setup()
		await publishWebsitePage(pageId, db, { publishedById: user.id })
		const seen = await hashSections(await loadDraftSections(pageId))
		await saveText(pageId, 'Edited by someone else')
		const [version] = await db
			.select({ id: WebsiteVersion.id })
			.from(WebsiteVersion)
			.where(eq(WebsiteVersion.pageId, pageId))
		const result = await restoreVersion({
			organizationId: organization.id,
			pageId,
			versionId: version!.id,
			expectedDraftHash: seen,
		})
		expect(result).toEqual({ ok: false, error: 'stale_version' })
		expect(await texts(pageId)).toEqual(['Edited by someone else'])
	})
})

describe('replaceDraftSectionsIfUnchanged (#717)', () => {
	it('replaces the draft while it is unchanged', async () => {
		const { pageId } = await setup()
		const fingerprint = await readDraftFingerprint(pageId)
		await replaceDraftSectionsIfUnchanged(
			pageId,
			[{ type: 'text', config: JSON.stringify({ text: 'Restored' }) }],
			fingerprint,
		)
		expect(await texts(pageId)).toEqual(['Restored'])
	})

	it('throws and writes nothing when a section is saved after the check', async () => {
		const { pageId } = await setup()
		const fingerprint = await readDraftFingerprint(pageId)
		// An edit lands between the check and the replacement.
		await saveText(pageId, 'Saved in between')
		await expect(
			replaceDraftSectionsIfUnchanged(
				pageId,
				[{ type: 'text', config: JSON.stringify({ text: 'Restored' }) }],
				fingerprint,
			),
		).rejects.toBeInstanceOf(StaleDraftError)
		expect(await texts(pageId)).toEqual(['Saved in between'])
	})

	it('throws when a section is added or removed after the check', async () => {
		const { pageId } = await setup()
		const fingerprint = await readDraftFingerprint(pageId)
		await db.insert(WebsitePageSection).values({
			pageId,
			type: 'text',
			position: 1,
			config: JSON.stringify({ text: 'Added in between' }),
		})
		await expect(
			replaceDraftSectionsIfUnchanged(pageId, [], fingerprint),
		).rejects.toBeInstanceOf(StaleDraftError)
		expect(await texts(pageId)).toHaveLength(2)
	})
})

describe('draftGuardStatement (#717)', () => {
	it('is a query builder, which D1 can prepare inside a batch (a raw db.run cannot be)', async () => {
		const { pageId } = await setup()
		const guard = draftGuardStatement(
			pageId,
			await readDraftFingerprint(pageId),
		)
		expect(
			(guard.constructor as unknown as Record<symbol, string>)[entityKind],
		).not.toBe('SQLiteRaw')
		// D1 reads `_prepare().stmt` for any statement with parameters.
		expect(typeof (guard as unknown as { _prepare: unknown })._prepare).toBe(
			'function',
		)
		expect(guard.getSQL().queryChunks.length).toBeGreaterThan(0)
	})

	it('inserts nothing while the draft matches', async () => {
		const { pageId } = await setup()
		const before = await loadDraftSections(pageId)
		await draftGuardStatement(pageId, await readDraftFingerprint(pageId))
		expect(await loadDraftSections(pageId)).toEqual(before)
	})
})
