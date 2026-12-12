/**
 * Media feature flags, read with `getFeatureFlag` per organization. Default
 * off: a missing row is off, and only a literal true-like value turns one on.
 */
export const MEDIA_FLAG_KEYS = {
	/** Background photo quality scores and the "Needs a better photo" filter. */
	photoQuality: 'media.photo_quality',
} as const

const TRUE = new Set(['true', '1', 'on', 'yes'])

export function isMediaFlagOn(value: unknown): boolean {
	if (value === true) return true
	if (typeof value === 'string') return TRUE.has(value.trim().toLowerCase())
	return false
}
