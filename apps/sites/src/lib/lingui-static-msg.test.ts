/**
 * Astro frontmatter cannot run Lingui's Babel macro, so Sites aliases
 * `@lingui/core/macro` to `lingui-macro-runtime.ts`, which throws on a
 * template with interpolations. That error only shows when the page renders,
 * and the page tests (`vitest.astro.config.ts`) are not part of CI, so this
 * scan keeps an interpolated `msg` template out of every `.astro` file.
 * Name placeholders in braces instead and pass them as `values`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('..', import.meta.url))

function astroFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) return astroFiles(path)
		return entry.name.endsWith('.astro') ? [path] : []
	})
}

/** Each `msg` template literal that contains `${`. */
function interpolatedTemplates(source: string): string[] {
	const found: string[] = []
	let from = 0
	for (;;) {
		const start = source.indexOf('msg`', from)
		if (start === -1) return found
		const end = source.indexOf('`', start + 4)
		if (end === -1) return found
		const body = source.slice(start + 4, end)
		if (body.includes('${')) found.push(body)
		from = end + 1
	}
}

describe('Sites msg templates', () => {
	it('are static in every .astro file', () => {
		const offenders = astroFiles(SRC).flatMap((file) =>
			interpolatedTemplates(readFileSync(file, 'utf8')).map(
				(body) => `${relative(SRC, file)}: msg\`${body}\``,
			),
		)
		expect(offenders).toEqual([])
	})
})
