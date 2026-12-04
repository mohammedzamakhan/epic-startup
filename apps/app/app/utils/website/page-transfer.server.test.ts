import { describe, expect, it } from 'vitest'
import {
	buildPageTransfer,
	PAGE_TRANSFER_FORMAT,
	parsePageTransfer,
	scrubValue,
	uniqueSlug,
} from './page-transfer.server.ts'

const wrap = (pages: unknown) =>
	JSON.stringify({ format: PAGE_TRANSFER_FORMAT, version: 1, pages })

describe('page transfer', () => {
	it('exports in order and leaves out locked chrome', () => {
		const out = buildPageTransfer([
			{
				title: 'A',
				slug: 'a',
				sections: [
					{ type: 'footer', config: '{}', position: 9 },
					{ type: 'faq', config: '{"x":2}', position: 2 },
					{ type: 'hero', config: '{"x":1}', position: 1 },
				],
			},
		])
		expect(out.pages[0]!.sections.map((s) => s.type)).toEqual(['hero', 'faq'])
	})

	it('round-trips', () => {
		const out = buildPageTransfer([
			{
				title: 'About',
				slug: 'about',
				sections: [{ type: 'hero', config: '{"heading":"Hi"}', position: 0 }],
			},
		])
		const parsed = parsePageTransfer(JSON.stringify(out), [])
		expect(parsed).toMatchObject({
			ok: true,
			pages: [{ slug: 'about', sections: [{ type: 'hero' }] }],
		})
	})

	it('rejects bad json, wrong format and oversize files', () => {
		expect(parsePageTransfer('nope', [])).toEqual({
			ok: false,
			error: 'invalid',
		})
		expect(parsePageTransfer('{"format":"x"}', [])).toEqual({
			ok: false,
			error: 'invalid',
		})
		expect(parsePageTransfer(' '.repeat(1024 * 1024 + 1), [])).toEqual({
			ok: false,
			error: 'too_large',
		})
	})

	it('drops unknown and locked types and counts them', () => {
		const result = parsePageTransfer(
			wrap([
				{
					title: 'T',
					slug: 't',
					sections: [
						{ type: 'header', config: {} },
						{ type: 'nope', config: {} },
						{ type: 'content', config: { body: 'ok' } },
					],
				},
			]),
			[],
		)
		expect(result.ok && result.pages[0]!.sections).toHaveLength(1)
		expect(result.ok && result.pages[0]!.skippedSections).toBe(2)
	})

	it('scrubs script URLs and refuses deep nesting', () => {
		expect(
			scrubValue({ a: [' JaVa\nScript:alert(1)', 'https://x.test'] }),
		).toEqual({ a: ['', 'https://x.test'] })
		let deep: unknown = 'x'
		for (let i = 0; i < 12; i++) deep = { n: deep }
		expect(() => scrubValue(deep)).toThrow()
		const r = parsePageTransfer(
			wrap([
				{
					title: 'T',
					slug: 't',
					sections: [{ type: 'content', config: deep }],
				},
			]),
			[],
		)
		expect(r).toEqual({ ok: false, error: 'invalid' })
	})

	it('drops an embed that is not allowlisted', () => {
		const r = parsePageTransfer(
			wrap([
				{
					title: 'T',
					slug: 't',
					sections: [{ type: 'embed', config: { provider: 'evil', ids: {} } }],
				},
			]),
			[],
		)
		expect(r.ok && r.pages[0]!.sections).toHaveLength(0)
	})

	it('makes slugs unique and valid', () => {
		const taken = new Set(['home'])
		expect(uniqueSlug('home', taken)).toBe('home-2')
		expect(uniqueSlug('home', taken)).toBe('home-3')
		expect(uniqueSlug('Our Menu!', taken)).toBe('our-menu')
		expect(uniqueSlug('en', new Set())).toBe('en-page')
	})
})
