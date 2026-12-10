import { type APIRoute } from 'astro'
import { appAssociationResponse } from '~/lib/app-association'

export const prerender = false

/** Universal links for the site's iOS app (see `~/lib/app-association`). */
export const GET: APIRoute = (context) =>
	appAssociationResponse(context, 'apple')
