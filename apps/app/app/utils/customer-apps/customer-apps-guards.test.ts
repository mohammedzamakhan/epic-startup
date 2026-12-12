import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Customer app security sweep: every route that reaches the app registry
 * checks who is asking before it touches anything else.
 *
 * - Pipeline routes (config, build callback): pipeline auth first, never the
 *   internal command token.
 * - The Admin command and the summary: `requireInternalCommandAuth` first.
 * - Admin: every loader and action starts with `requireUserWithPermission`
 *   and the customer app permission.
 * - Nothing outside `credentials.server.ts` selects a credential's ciphertext.
 */

const APP = path.resolve(import.meta.dirname, '../..')
const ADMIN = path.resolve(import.meta.dirname, '../../../../admin/app')

const read = (...parts: string[]) =>
	fs.readFileSync(path.join(...parts), 'utf8')

function exportedFunctionBody(source: string, name: string): string | null {
	const start = source.search(
		new RegExp(`export (async )?function ${name}\\s*\\(`),
	)
	if (start === -1) return null
	const open = source.indexOf('{', source.indexOf(')', start))
	let depth = 0
	for (let index = open; index < source.length; index += 1) {
		const char = source[index]
		if (char === '{') depth += 1
		if (char === '}') {
			depth -= 1
			if (depth === 0) return source.slice(open + 1, index)
		}
	}
	return null
}

/** The first statement of a function body must be the guard. */
const firstStatement = (body: string) => body.trim().split('\n')[0] ?? ''

const PIPELINE: Array<[string, 'loader' | 'action', string]> = [
	['customer-app.config.ts', 'loader', 'requireCustomerAppPipelineAuth'],
	[
		'customer-app.build-callback.ts',
		'action',
		'requireCustomerAppBuildCallbackAuth',
	],
]

const INTERNAL: Array<[string, 'loader' | 'action']> = [
	['customer-app.summary.ts', 'loader'],
	['customer-apps.command.ts', 'action'],
	['jobs.customer-app-health.ts', 'action'],
]

describe('customer app guards', () => {
	it.each(PIPELINE)('%s %s starts with %s', (file, kind, guard) => {
		const body = exportedFunctionBody(
			read(APP, 'routes/resources+', file),
			kind,
		)
		expect(body).not.toBeNull()
		expect(firstStatement(body!)).toBe(`await ${guard}(request)`)
		expect(body).not.toContain('requireInternalCommandAuth')
	})

	it.each(INTERNAL)('%s %s starts with the internal token', (file, kind) => {
		const body = exportedFunctionBody(
			read(APP, 'routes/resources+', file),
			kind,
		)
		expect(body).not.toBeNull()
		expect(firstStatement(body!)).toBe(
			'await requireInternalCommandAuth(request)',
		)
	})

	it('every Admin loader and action starts with the customer app permission', () => {
		const source = read(ADMIN, 'routes/_admin+/customer-apps.server.ts')
		for (const name of ['listLoader', 'detailLoader', 'action']) {
			const body = exportedFunctionBody(source, name)
			expect(body).not.toBeNull()
			expect(body!.trim()).toMatch(
				/^(const \w+ = )?await requireUserWithPermission\(\s*request,\s*CUSTOMER_APP_PERMISSION,?\s*\)/,
			)
		}
		// The route files only re-export those functions.
		for (const file of ['customer-apps.tsx', 'customer-apps_.$appId.tsx']) {
			const route = read(ADMIN, 'routes/_admin+', file)
			expect(route).not.toMatch(/from '@repo\/database'/)
			expect(route).toMatch(/export \{ action, loader \}/)
		}
	})

	it.each(['loader', 'action'] as const)(
		'Marketing, Customer app %s starts with requireCustomerAppAccess',
		(kind) => {
			const body = exportedFunctionBody(
				read(APP, 'routes/_app+/$orgSlug_+/marketing+', 'customer-app.tsx'),
				kind,
			)
			expect(body).not.toBeNull()
			expect(firstStatement(body!)).toMatch(
				/^const access = await requireCustomerAppAccess\(request, params\.orgSlug/,
			)
		},
	)

	it('the public tap counter caps the body and rate limits per organization before it counts', () => {
		const body = exportedFunctionBody(
			read(APP, 'routes/resources+', 'sites.app-tap.ts'),
			'action',
		)
		expect(body).not.toBeNull()
		// The caller is the Sites server: an address-keyed limit would be one
		// bucket for every site.
		expect(body).not.toContain('getClientIp')
		expect(body).toContain('MAX_BODY_BYTES')
		// Formatting-independent: the size cap itself is tested in the route test.
		const limit = body!.search(
			/checkRateLimit\(\s*\{ type: 'org', value: organization\.id \},\s*SITES_APP_TAP_RATE_LIMIT,/,
		)
		expect(limit).toBeGreaterThan(-1)
		expect(body!.indexOf('MAX_BODY_BYTES')).toBeLessThan(limit)
		expect(limit).toBeLessThan(body!.indexOf('recordTap('))
		// Aggregate counts only: nothing about the visitor is stored.
		const invites = read(APP, 'utils/customer-apps/invites.server.ts')
		const recordTap = exportedFunctionBody(invites, 'recordTap')
		expect(recordTap).not.toBeNull()
		expect(recordTap).not.toMatch(/\bip\b|userAgent|user-agent|referer|cookie/i)
	})

	it('no file but credentials.server.ts reads a credential ciphertext', () => {
		const files = [
			...fs
				.readdirSync(path.join(APP, 'utils/customer-apps'))
				.filter(
					(file) =>
						file.endsWith('.ts') &&
						!file.endsWith('.test.ts') &&
						file !== 'credentials.server.ts',
				)
				.map((file) => path.join(APP, 'utils/customer-apps', file)),
			...[
				'customer-app.config.ts',
				'customer-app.build-callback.ts',
				'customer-app.summary.ts',
				'customer-apps.command.ts',
			].map((file) => path.join(APP, 'routes/resources+', file)),
			path.join(ADMIN, 'routes/_admin+/customer-apps.server.ts'),
		]
		const offenders = files.filter((file) => {
			const source = fs.readFileSync(file, 'utf8')
			// A bare select of the table would read every column.
			return (
				/CustomerAppCredential\.ciphertext/.test(source) ||
				/select\(\)\s*\.from\(CustomerAppCredential\)/.test(source)
			)
		})
		expect(offenders).toEqual([])
		const credentials = read(APP, 'utils/customer-apps/credentials.server.ts')
		// One reader: the yes/no check.
		expect(
			credentials.match(/ciphertext: CustomerAppCredential\.ciphertext/g),
		).toHaveLength(1)
		const check = exportedFunctionBody(credentials, 'checkStoredCredential')
		expect(check).toContain('CustomerAppCredential.ciphertext')
	})
})
