/** The payload the App attaches to a push: `{ kind, url, notificationId }`. */
export interface PushPayload {
	kind?: string
	url?: string
	notificationId?: string
}

/** The route a push opens. Only in-app paths count; anything else is ignored. */
export function pushTargetPath(data: unknown): string | null {
	const url = (data as PushPayload | null | undefined)?.url
	if (typeof url !== 'string') return null
	if (!url.startsWith('/') || url.startsWith('//') || url.includes('://')) {
		return null
	}
	return url
}
