import {
	customerAppAppleAssociation,
	customerAppAssetLinks,
	readCustomerAppBinding,
} from '@repo/common/customer-app'
import { type APIContext } from 'astro'
import { isRootSeoRequest, notFound, serviceUnavailable } from './seo-response'

/**
 * `apple-app-site-association` and `assetlinks.json` for the site's
 * white-label app, built from the binding the App sends with the site. With
 * them an `https://` link to a screen the app has opens the app when it is
 * installed. A host with no published site, no app, or no identity for that
 * platform answers 404, never an empty file (a phone caches what it gets).
 */
export function appAssociationResponse(
	context: APIContext,
	platform: 'apple' | 'android',
): Response {
	if (!isRootSeoRequest(context)) return notFound()
	// The lookup failed: a 503 is retried, a 404 would be cached by the OS.
	if (context.locals.organizationUnavailable) return serviceUnavailable()
	const binding = readCustomerAppBinding(
		context.locals.organization?.customerApp ?? null,
	)
	if (!binding) return notFound()
	const body =
		platform === 'apple'
			? customerAppAppleAssociation(binding)
			: customerAppAssetLinks(binding)
	if (!body) return notFound()
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: {
			// Apple reads this file without an extension and needs JSON.
			'Content-Type': 'application/json',
			'Cache-Control':
				'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400',
		},
	})
}
