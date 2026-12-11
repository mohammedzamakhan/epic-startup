import { msg } from '@lingui/core/macro'
import { createSiteI18n } from '~/lib/i18n'
import {
	type PublicOrganization,
	fetchPublishedCareers,
	fetchPublishedEvents,
	fetchPublishedShopProduct,
	fetchPublishedSitePage,
	fetchPublishedSitePages,
} from '~/lib/org'
import {
	type LlmsInput,
	type SeoLocales,
	type SitemapEntry,
	pagePath,
} from '~/lib/seo-files'

export type SiteSeoData = {
	locales: SeoLocales
	sitemap: SitemapEntry[]
	llms: Omit<LlmsInput, 'origin'>
}

/**
 * Everything public that `sitemap.xml` and `llms.txt` list for one site. Each
 * source is optional: a module that is off (or a call that fails) just leaves
 * its pages out. `null` means the page list itself could not be loaded, so the
 * caller answers 503 instead of publishing a near-empty file.
 */
export async function loadSiteSeoData(
	organization: PublicOrganization,
	where: { slug: string | null; host: string | null },
): Promise<SiteSeoData | null> {
	const locales: SeoLocales = {
		locales: organization.locales?.length ? organization.locales : ['en'],
		defaultLocale: organization.defaultLocale ?? 'en',
	}

	const [pageList, careers, shop, events] = await Promise.all([
		fetchPublishedSitePages(where),
		fetchPublishedCareers({ ...where, locale: locales.defaultLocale }),
		fetchPublishedShopProduct(where),
		fetchPublishedEvents({ ...where, lng: locales.defaultLocale }),
	])

	if (!pageList) return null
	const { pages, homePage } = pageList

	const sitemap: SitemapEntry[] = []
	const links: LlmsInput['links'] = []
	let description: string | null = null

	for (const page of pages) {
		const path = pagePath(page.slug, page.isHomePage)
		sitemap.push({ path, lastModified: page.updatedAt })
		if (path === '/') {
			description ??= page.description
			continue
		}
		links.push({ title: page.title, path, description: page.description })
	}
	// A site with no CMS home page still serves `/`. One whose home page is
	// marked "hide from search engines" must not list it.
	if (homePage === 'none' && !sitemap.some((entry) => entry.path === '/')) {
		sitemap.unshift({ path: '/' })
	}

	if (shop?.available) {
		sitemap.push({ path: '/shop' })
		links.push({ title: shop.product.name, path: '/shop' })
	}

	const postings = careers?.postings ?? []
	if (postings.length) {
		sitemap.push({ path: '/careers' })
		const careersTitle = createSiteI18n(locales.defaultLocale)._(msg`Careers`)
		links.push({ title: careersTitle, path: '/careers' })
		for (const posting of postings) {
			sitemap.push({ path: `/careers/${encodeURIComponent(posting.slug)}` })
		}
	}

	// Events: only upcoming ones; a finished event leaves the sitemap.
	const upcoming = (events?.events ?? []).filter(
		(event) => event.phase === 'upcoming' && event.occurrences.length,
	)
	if (upcoming.length) {
		// The built-in list, unless a CMS page at `/events` stands in for it: a
		// listed one is already above, and one hidden from search engines (left
		// out of the page list) keeps `/events` out too.
		if (
			!sitemap.some((entry) => entry.path === '/events') &&
			!(await fetchPublishedSitePage({ ...where, pageSlug: 'events' }))?.seo
				?.noIndex
		) {
			sitemap.push({ path: '/events' })
			const eventsTitle = createSiteI18n(locales.defaultLocale)._(msg`Events`)
			links.push({ title: eventsTitle, path: '/events' })
		}
		for (const event of upcoming) {
			sitemap.push({
				path: `/events/${encodeURIComponent(event.slug)}`,
				lastModified: event.updatedAt,
			})
		}
	}

	return {
		locales,
		sitemap,
		llms: {
			name: organization.name,
			description,
			locales,
			links,
		},
	}
}
