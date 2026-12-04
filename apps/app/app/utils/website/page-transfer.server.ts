import { isReservedSiteLocaleSlug } from '@repo/common/site-locales'
import { z } from 'zod'
import { BLOCK_TYPES, isLockedBlockType } from './block-types.ts'
import { sanitizeEmbedSectionConfig } from './embeds.server.ts'

/**
 * Portable page export and import. The file is untrusted on the way in: it is
 * parsed with Zod, capped, limited to known unlocked block types, stripped of
 * script-capable URLs, and every page lands as a draft.
 */
export const PAGE_TRANSFER_FORMAT = 'epic-startup.pages'
export const PAGE_TRANSFER_VERSION = 1
export const PAGE_TRANSFER_MAX_BYTES = 1024 * 1024
export const PAGE_TRANSFER_MAX_PAGES = 25
export const PAGE_TRANSFER_MAX_SECTIONS = 60
export const PAGE_TRANSFER_MAX_CONFIG_BYTES = 50_000
const MAX_DEPTH = 8

const ExportedSectionSchema = z.object({
	type: z.string().max(40),
	config: z.record(z.string(), z.unknown()),
})

const ExportedPageSchema = z.object({
	title: z.string().max(200),
	slug: z.string().max(200),
	sections: z.array(ExportedSectionSchema).max(PAGE_TRANSFER_MAX_SECTIONS),
})

export const PageTransferSchema = z.object({
	format: z.literal(PAGE_TRANSFER_FORMAT),
	version: z.literal(PAGE_TRANSFER_VERSION),
	pages: z.array(ExportedPageSchema).min(1).max(PAGE_TRANSFER_MAX_PAGES),
})

export type PageTransfer = z.infer<typeof PageTransferSchema>

export type ImportablePage = {
	title: string
	slug: string
	sections: Array<{ type: string; config: string }>
	skippedSections: number
}

export function buildPageTransfer(
	pages: Array<{
		title: string
		slug: string
		sections: Array<{ type: string; config: string; position: number }>
	}>,
): PageTransfer {
	return {
		format: PAGE_TRANSFER_FORMAT,
		version: PAGE_TRANSFER_VERSION,
		pages: pages.map((page) => ({
			title: page.title,
			slug: page.slug,
			sections: [...page.sections]
				.filter((section) => !isLockedBlockType(section.type))
				.sort((a, b) => a.position - b.position)
				.map((section) => ({
					type: section.type,
					config: parseObject(section.config) ?? {},
				})),
		})),
	}
}

function parseObject(raw: string): Record<string, unknown> | null {
	try {
		const value = JSON.parse(raw) as unknown
		return value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null
	} catch {
		return null
	}
}

const UNSAFE_URL = /^(javascript|vbscript|data:text\/html)/i

/** Drops script-capable URLs and refuses structures that nest too deep. */
export function scrubValue(value: unknown, depth = 0): unknown {
	if (depth > MAX_DEPTH) throw new Error('too_deep')
	if (typeof value === 'string') {
		// Browsers ignore control characters and spaces inside a URL scheme.
		const compact = value.replace(/[\u0000- ]/g, '')
		return UNSAFE_URL.test(compact) ? '' : value
	}
	if (Array.isArray(value)) {
		return value.map((item) => scrubValue(item, depth + 1))
	}
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {}
		for (const [key, item] of Object.entries(value)) {
			if (key === '__proto__' || key === 'constructor') continue
			out[key] = scrubValue(item, depth + 1)
		}
		return out
	}
	return value
}

export function slugFromTitle(title: string) {
	return (
		title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 80) || 'page'
	)
}

export function uniqueSlug(wanted: string, taken: Set<string>) {
	let base = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(wanted)
		? wanted
		: slugFromTitle(wanted)
	if (isReservedSiteLocaleSlug(base)) base = `${base}-page`
	let candidate = base
	for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`
	taken.add(candidate)
	return candidate
}

export type PageTransferParse =
	| { ok: true; pages: ImportablePage[] }
	| { ok: false; error: 'too_large' | 'invalid' }

export function parsePageTransfer(
	raw: string,
	existingSlugs: Iterable<string>,
): PageTransferParse {
	if (new TextEncoder().encode(raw).length > PAGE_TRANSFER_MAX_BYTES) {
		return { ok: false, error: 'too_large' }
	}
	let json: unknown
	try {
		json = JSON.parse(raw)
	} catch {
		return { ok: false, error: 'invalid' }
	}
	const parsed = PageTransferSchema.safeParse(json)
	if (!parsed.success) return { ok: false, error: 'invalid' }
	const taken = new Set(existingSlugs)
	const pages: ImportablePage[] = []
	try {
		for (const page of parsed.data.pages) {
			const sections: ImportablePage['sections'] = []
			let skipped = 0
			for (const section of page.sections) {
				if (
					!Object.prototype.hasOwnProperty.call(BLOCK_TYPES, section.type) ||
					isLockedBlockType(section.type)
				) {
					skipped++
					continue
				}
				let config = JSON.stringify(scrubValue(section.config))
				if (config.length > PAGE_TRANSFER_MAX_CONFIG_BYTES) {
					skipped++
					continue
				}
				if (section.type === 'embed') {
					const embed = sanitizeEmbedSectionConfig(config)
					if (!embed.ok) {
						skipped++
						continue
					}
					config = embed.config
				}
				sections.push({ type: section.type, config })
			}
			const title = page.title.trim() || 'Imported page'
			pages.push({
				title,
				slug: uniqueSlug(page.slug.trim() || title, taken),
				sections,
				skippedSections: skipped,
			})
		}
	} catch {
		return { ok: false, error: 'invalid' }
	}
	return { ok: true, pages }
}
