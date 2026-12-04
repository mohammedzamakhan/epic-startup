import { requireUserId } from '@repo/auth'
import {
	db,
	eq,
	inArray,
	WebsitePage,
	WebsitePageSection,
} from '@repo/database'
import { type LoaderFunctionArgs } from 'react-router'
import { requireUserOrganization } from '#app/utils/organization/loader.server.ts'
import {
	ORG_PERMISSIONS,
	requireUserWithOrganizationPermission,
} from '#app/utils/organization/permissions.server.ts'
import { buildPageTransfer } from '#app/utils/website/page-transfer.server.ts'

/**
 * Downloads the sections of every page (or the pages named in `?page=`) as
 * portable JSON. Header and footer, form submissions and media files are not
 * included.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
	await requireUserId(request)
	const organization = await requireUserOrganization(request, params.orgSlug, {
		id: true,
		slug: true,
	})
	await requireUserWithOrganizationPermission(
		request,
		organization.id,
		ORG_PERMISSIONS.READ_WEBSITE_ANY,
	)
	const only = new URL(request.url).searchParams.getAll('page')
	const pages = (
		await db
			.select({
				id: WebsitePage.id,
				title: WebsitePage.title,
				slug: WebsitePage.slug,
			})
			.from(WebsitePage)
			.where(eq(WebsitePage.organizationId, organization.id))
			.orderBy(WebsitePage.position)
	).filter((page) => only.length === 0 || only.includes(page.id))
	const sections = pages.length
		? await db
				.select({
					pageId: WebsitePageSection.pageId,
					type: WebsitePageSection.type,
					config: WebsitePageSection.config,
					position: WebsitePageSection.position,
				})
				.from(WebsitePageSection)
				.where(
					inArray(
						WebsitePageSection.pageId,
						pages.map((page) => page.id),
					),
				)
		: []
	const transfer = buildPageTransfer(
		pages.map((page) => ({
			title: page.title,
			slug: page.slug,
			sections: sections.filter((section) => section.pageId === page.id),
		})),
	)
	return new Response(JSON.stringify(transfer, null, 2), {
		headers: {
			'content-type': 'application/json',
			'content-disposition': `attachment; filename="${organization.slug}-pages.json"`,
			'x-content-type-options': 'nosniff',
		},
	})
}
