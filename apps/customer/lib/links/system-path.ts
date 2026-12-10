/**
 * Where an opened link lands. Universal links and app links (`https://` site
 * links the app claims) arrive with the site's language prefix
 * (`/ar/profile`), which has no route: the prefix is dropped so the screen
 * opens. Anything else (the app's own scheme, an unclaimed path) is left as
 * it is. Mirrors `customerAppLinkPaths` in `@repo/common/customer-app`.
 */
const LOCALE_PREFIXED_SCREEN =
	/^\/(?:en|ar|es|fr|de|zh)(\/profile)(?:\/[^?#]*)?(?:[?#].*)?$/

export function systemPathForLink(path: string): string {
	let pathname = path
	if (/^https?:\/\//i.test(path)) {
		try {
			pathname = new URL(path).pathname
		} catch {
			return path
		}
	}
	const match = LOCALE_PREFIXED_SCREEN.exec(pathname)
	return match ? match[1]! : path
}
