import { systemPathForLink } from '../lib/links/system-path'

/** Expo Router hook for links that open the app (see `lib/links/system-path`). */
export function redirectSystemPath({
	path,
}: {
	path: string
	initial: boolean
}) {
	return systemPathForLink(path)
}
