/**
 * #717 on the D1 driver. Vitest runs on LibSQL, whose batch code differs from
 * D1's: drizzle's D1 `batch` reads `preparedQuery.stmt` for any statement with
 * parameters, which a raw `db.run` does not have. This file binds a fake D1
 * (over the same SQLite file, with atomic batches like the real one) so the
 * restore runs through drizzle's D1 driver, as it does on Cloudflare.
 */
import { createClient } from '@libsql/client'
import {
	bindCloudflareD1,
	db,
	eq,
	resolveSqliteFileUrl,
	sql,
	unbindCloudflareD1,
	WebsitePage,
	WebsitePageSection,
	WebsiteVersion,
} from '@repo/database'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { insertTestUser } from '#tests/dashboard-utils.ts'
import { createTestOrganization } from '#tests/test-utils.ts'
import { publishWebsitePage } from './publish-page.server.ts'
import { restoreVersion } from './version-actions.server.ts'
import {
	loadDraftSections,
	readDraftFingerprint,
	replaceDraftSectionsIfUnchanged,
	StaleDraftError,
} from './versions.server.ts'
import { hashSections } from './versions.ts'

type Args = unknown[]

/** The slice of Cloudflare's `D1Database` that drizzle's D1 driver uses. */
function fakeD1(url: string) {
	const client = createClient({ url, timeout: 5000 })
	const toObjects = (result: Awaited<ReturnType<typeof client.execute>>) =>
		result.rows.map((row) =>
			Object.fromEntries(result.columns.map((name, i) => [name, row[i]])),
		)
	const toArrays = (result: Awaited<ReturnType<typeof client.execute>>) =>
		result.rows.map((row) => result.columns.map((_name, i) => row[i]))
	const outcome = (result: Awaited<ReturnType<typeof client.execute>>) => ({
		success: true,
		results: toObjects(result),
		meta: {
			changes: result.rowsAffected,
			last_row_id: Number(result.lastInsertRowid ?? 0),
		},
	})
	const statement = (query: string, args: Args = []) => ({
		query,
		args,
		bind: (...bound: Args) => statement(query, bound),
		run: async () =>
			outcome(await client.execute({ sql: query, args } as never)),
		all: async () =>
			outcome(await client.execute({ sql: query, args } as never)),
		first: async () =>
			toObjects(await client.execute({ sql: query, args } as never))[0] ?? null,
		raw: async () =>
			toArrays(await client.execute({ sql: query, args } as never)),
	})
	return {
		prepare: (query: string) => statement(query),
		// One transaction: a failing statement rolls every statement back.
		batch: async (statements: Array<ReturnType<typeof statement>>) => {
			const results = await client.batch(
				statements.map((s) => ({ sql: s.query, args: s.args })) as never,
				'write',
			)
			return results.map(outcome)
		},
		exec: async (query: string) => {
			await client.execute(query)
			return { count: 1, duration: 0 }
		},
	}
}

beforeAll(() => {
	bindCloudflareD1(fakeD1(resolveSqliteFileUrl()) as never)
})

afterAll(() => {
	unbindCloudflareD1()
})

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

const texts = async (pageId: string) =>
	(await loadDraftSections(pageId)).map(
		(section) => (JSON.parse(section.config) as { text: string }).text,
	)

describe('restore on the D1 driver (#717)', () => {
	it('the harness reproduces D1: a raw db.run with parameters is not a batch item', async () => {
		await expect(
			db.batch([db.run(sql`SELECT ${1}`)] as never),
		).rejects.toBeInstanceOf(TypeError)
	})

	it('restores an unchanged draft', async () => {
		const { user, organization, pageId } = await setup()
		await publishWebsitePage(pageId, db, { publishedById: user.id })
		await db
			.update(WebsitePageSection)
			.set({ config: JSON.stringify({ text: 'Open 10 to 6' }) })
			.where(eq(WebsitePageSection.pageId, pageId))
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

	it('aborts without writes when a section is saved after the check', async () => {
		const { pageId } = await setup()
		const fingerprint = await readDraftFingerprint(pageId)
		await db
			.update(WebsitePageSection)
			.set({ config: JSON.stringify({ text: 'Saved in between' }) })
			.where(eq(WebsitePageSection.pageId, pageId))

		await expect(
			replaceDraftSectionsIfUnchanged(
				pageId,
				[{ type: 'text', config: JSON.stringify({ text: 'Restored' }) }],
				fingerprint,
			),
		).rejects.toBeInstanceOf(StaleDraftError)
		expect(await texts(pageId)).toEqual(['Saved in between'])
	})
})
