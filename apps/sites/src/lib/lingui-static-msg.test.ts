/**
 * Astro frontmatter cannot run Lingui's Babel macro, so Sites aliases
 * `@lingui/core/macro` to `lingui-macro-runtime.ts`, whose `msg` and
 * `defineMessage` throw on a template with interpolations. That error only
 * shows when the page renders, and the page tests (`vitest.astro.config.ts`)
 * are not part of CI, so these checks run with the normal Sites tests.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { REWARDS_PLACEHOLDERS } from './loyalty-wallet'

const SRC = fileURLToPath(new URL('..', import.meta.url))

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) return sourceFiles(path)
		if (entry.name.endsWith('.astro')) return [path]
		if (
			entry.name.endsWith('.ts') &&
			!entry.name.endsWith('.test.ts') &&
			!entry.name.endsWith('.d.ts')
		) {
			return [path]
		}
		return []
	})
}

/**
 * The body of each `msg` or `defineMessage` tagged template. A backslash
 * escape (`\``) does not end the template. A template nested inside `${...}`
 * is not handled, but its outer `${` has already been seen by then.
 */
function taggedTemplates(source: string): string[] {
	const pattern = /\b(?:msg|defineMessage)`((?:[^`\\]|\\.)*)`/g
	return [...source.matchAll(pattern)].map((match) => match[1]!)
}

/** `{name}` placeholders, in order of first use. */
function placeholderNames(text: string): string[] {
	return [...new Set([...text.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]!))]
}

/** `msgid` to `msgstr` for the single-form entries of a `.po` file. */
function readCatalog(path: string): Map<string, string> {
	const entries = new Map<string, string>()
	let field: 'msgid' | 'msgstr' | null = null
	let id = ''
	let str = ''
	const unquote = (value: string) => JSON.parse(value.trim()) as string
	const flush = () => {
		if (id) entries.set(id, str)
		id = ''
		str = ''
		field = null
	}
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		if (line.startsWith('msgid ')) {
			flush()
			field = 'msgid'
			id = unquote(line.slice(6))
		} else if (line.startsWith('msgstr ')) {
			field = 'msgstr'
			str = unquote(line.slice(7))
		} else if (line.startsWith('"') && field === 'msgid') {
			id += unquote(line)
		} else if (line.startsWith('"') && field === 'msgstr') {
			str += unquote(line)
		} else if (line.trim() === '') {
			flush()
		}
	}
	flush()
	return entries
}

describe('Sites msg templates', () => {
	it('are static in every .astro and .ts file', () => {
		const offenders = sourceFiles(SRC)
			.filter((file) => !file.endsWith('lingui-macro-runtime.ts'))
			.flatMap((file) =>
				taggedTemplates(readFileSync(file, 'utf8'))
					.filter((body) => body.includes('${'))
					.map((body) => `${relative(SRC, file)}: \`${body}\``),
			)
		expect(offenders).toEqual([])
	})

	it('finds a template with an escaped backtick', () => {
		expect(taggedTemplates('msg`a \\` b ${x}` and defineMessage`c`')).toEqual([
			'a \\` b ${x}',
			'c',
		])
	})
})

describe('rewards page placeholders', () => {
	const page = readFileSync(join(SRC, 'pages/profile/rewards.astro'), 'utf8')
	const messages = taggedTemplates(page).filter(
		(body) => placeholderNames(body).length > 0,
	)
	const allowed = new Set<string>(REWARDS_PLACEHOLDERS)

	it('uses only the names the page passes back', () => {
		expect(messages.length).toBeGreaterThanOrEqual(10)
		const unknown = messages.flatMap((body) =>
			placeholderNames(body)
				.filter((name) => !allowed.has(name))
				.map((name) => `{${name}} in "${body}"`),
		)
		expect(unknown).toEqual([])
	})

	it('keeps the same placeholders in every translation', () => {
		const localesDir = join(SRC, 'locales')
		const drift = readdirSync(localesDir)
			.filter((name) => name.endsWith('.po'))
			.flatMap((name) => {
				const catalog = readCatalog(join(localesDir, name))
				return messages.flatMap((body) => {
					const translated = catalog.get(body)
					if (!translated) return [`${name}: missing "${body}"`]
					const expected = placeholderNames(body).sort()
					const actual = placeholderNames(translated).sort()
					return expected.join() === actual.join()
						? []
						: [`${name}: "${translated}" uses {${actual.join('},{')}}`]
				})
			})
		expect(drift).toEqual([])
	})
})
