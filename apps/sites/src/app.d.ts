/// <reference types="astro/client" />

import { type I18n } from '@lingui/core'
import {
	type AppJsonResult,
	type PublicOrganization,
	type PublicWebsitePage,
} from './lib/org'

declare global {
	namespace App {
		interface Locals {
			orgSlug: string | null
			customHost: string | null
			requestedLocale: string
			defaultLocale: string
			i18n: I18n
			organization: PublicOrganization | null
			/** The organization lookup failed (App down or rate limited). */
			organizationUnavailable: boolean
			publishedPagePromise?: Promise<PublicWebsitePage | null>
			/** The same lookup, telling a missing page from a failed lookup. */
			publishedPageResultPromise?: Promise<AppJsonResult<PublicWebsitePage>>
		}
	}
}

declare module '*.css?url' {
	const href: string
	export default href
}
