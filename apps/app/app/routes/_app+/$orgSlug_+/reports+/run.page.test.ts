import { createReportDefinition } from '@repo/reports'
import { describe, expect, it } from 'vitest'
import {
	createAuthenticatedRequest,
	createTestNote,
	createTestSession,
	setupTestOrgWithUser,
} from '#tests/test-utils.ts'
import { action } from './run.ts'

const notesList = createReportDefinition({
	subject: 'notes',
	timeframe: { field: 'createdAt', preset: 'all_time' },
	groupBy: [],
	columns: ['title'],
	visualization: {
		chartStyle: 'table',
		measure: 'count',
		sortBy: 'none',
		hideCounts: false,
	},
	settings: { title: 'Notes', notes: '', timezone: 'UTC' },
})

async function run(orgSlug: string, cookie: string, extra: object) {
	const request = createAuthenticatedRequest(
		`http://localhost:3000/${orgSlug}/reports/run`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ definition: notesList, ...extra }),
		},
		cookie,
	)
	const result = (await action({
		request,
		params: { orgSlug },
		context: {},
	} as never)) as { data: any; init?: { status?: number } | null }
	return { status: result.init?.status ?? 200, data: result.data }
}

async function setup() {
	const { user, organization } = await setupTestOrgWithUser('admin')
	for (const title of ['one', 'two', 'three']) {
		await createTestNote(organization.id, user.id, { title, isPublic: true })
	}
	const { cookie } = await createTestSession(user.id)
	return { organization, cookie }
}

describe('report runner export pages', () => {
	it('returns the asked page of a list', async () => {
		const { organization, cookie } = await setup()
		const { status, data } = await run(organization.slug, cookie, {
			page: { offset: 1, limit: 1 },
			asOf: new Date().toISOString(),
		})
		expect(status).toBe(200)
		expect(data.rows).toHaveLength(1)
		expect(data.total).toBe(3)
		expect(data.truncated).toBe(true)
	})

	it('refuses a malformed page instead of returning the first rows', async () => {
		const { organization, cookie } = await setup()
		const { status } = await run(organization.slug, cookie, {
			page: { offset: 0, limit: 5_000 },
		})
		expect(status).toBe(400)
	})
})
