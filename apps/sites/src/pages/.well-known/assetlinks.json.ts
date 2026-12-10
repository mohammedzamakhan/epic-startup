import { type APIRoute } from 'astro'
import { appAssociationResponse } from '~/lib/app-association'

export const prerender = false

/** App links for the site's Android app (see `~/lib/app-association`). */
export const GET: APIRoute = (context) =>
	appAssociationResponse(context, 'android')
