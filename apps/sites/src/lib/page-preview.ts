import { buildSiteThemeCss } from '@repo/common/site-theme'
import { type AstroCookies } from 'astro'
import { ENV } from 'varlock/env'
import { type PublicOrganization, type PublicWebsitePage } from '~/lib/org'

/**
 * A CMS page's draft preview: the editor's unsaved sections and theme, from
 * the preview POST body or cookies. Applied only when the App verified the
 * signed preview token (`previewVerified`): `?preview=true` alone (any
 * cross-site POST or cookie) must not change what a visitor sees. Shared by
 * every route that renders a CMS page (the catch-all and `/events`).
 */
export async function applyVerifiedPreview(
	page: PublicWebsitePage | null | undefined,
	organization: PublicOrganization,
	context: {
		url: URL
		request: Request
		cookies: AstroCookies
		requestedLocale: string | null | undefined
	},
): Promise<void> {
	if (
		page?.previewVerified === true &&
		context.url.searchParams.get('preview') === 'true'
	) {
		// As the published page: an untranslated text falls back to the site's
		// default language, not to English.
		const fallbackLocale = organization.defaultLocale || 'en'
		let sectionsCookie = context.cookies.get('epic_preview_sections')?.value
		let themeCookie = context.cookies.get('epic_preview_theme')?.value

		if (context.request.method === 'POST') {
			try {
				const body = await context.request.json()
				if (body.sections)
					sectionsCookie = encodeURIComponent(JSON.stringify(body.sections))
				if (body.theme)
					themeCookie = encodeURIComponent(JSON.stringify(body.theme))
			} catch {}
		}

		if (sectionsCookie) {
			try {
				function deepLocalize(
					value: any,
					locale: string,
					defaultLocale: string,
				): any {
					if (typeof value === 'string') {
						if (value.startsWith('{')) {
							try {
								const obj = JSON.parse(value)
								if (typeof obj === 'object' && obj !== null) {
									return (
										obj[locale] ||
										obj[defaultLocale] ||
										obj[Object.keys(obj)[0]] ||
										value
									)
								}
							} catch {}
						}
						return value
					}
					if (Array.isArray(value)) {
						return value.map((item: any) =>
							deepLocalize(item, locale, defaultLocale),
						)
					}
					if (typeof value === 'object' && value !== null) {
						const keys = Object.keys(value)
						const looksLikeLocalizedMap =
							keys.length > 0 &&
							keys.every((k) => /^[a-z]{2}(-[A-Z]{2})?$/.test(k)) &&
							Object.values(value).every((v) => typeof v === 'string')
						if (looksLikeLocalizedMap) {
							return (
								value[locale] || value[defaultLocale] || value[keys[0]] || ''
							)
						}
						const result: Record<string, any> = {}
						for (const key of keys) {
							result[key] = deepLocalize(value[key], locale, defaultLocale)
						}
						return result
					}
					return value
				}
				const parsedSections = JSON.parse(decodeURIComponent(sectionsCookie))
				page.sections = parsedSections.map((s: any) => {
					if (typeof s.config === 'string') {
						try {
							const parsed = JSON.parse(s.config)
							s.config = deepLocalize(
								parsed,
								context.requestedLocale || fallbackLocale,
								fallbackLocale,
							)
						} catch {}
					} else {
						s.config = deepLocalize(
							s.config,
							context.requestedLocale || fallbackLocale,
							fallbackLocale,
						)
					}
					return s
				})
			} catch {}
		}
		if (themeCookie) {
			try {
				const parsedTheme = JSON.parse(decodeURIComponent(themeCookie))
				organization.theme = {
					...parsedTheme,
					css: buildSiteThemeCss(parsedTheme),
				}
			} catch {}
		}
	}
}

/** A page's social image as a full address (App paths are made absolute). */
export function resolveSeoImageUrl(
	raw: string | null | undefined,
): string | null {
	if (!raw) return null
	// Any letter case: `HTTPS://` is as absolute as `https://`.
	if (/^https?:\/\//iu.test(raw)) return raw
	const appOrigin = (ENV.PUBLIC_APP_URL || 'http://localhost:3001').replace(
		/\/$/,
		'',
	)
	return `${appOrigin}${raw}`
}
