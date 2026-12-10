import {
	announcementStatus,
	nextAnnouncementBoundary,
	type AnnouncementStatus,
} from '@repo/common/announcement-window'
import { useEffect, useState } from 'react'

/** A timer longer than this fires at once (32-bit milliseconds). */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The row's status, recalculated when its window opens or closes. The loader
 * computed it once, so without this a "Scheduled" chip would stay until the
 * page is reloaded (#721).
 */
export function useLiveAnnouncementStatus(announcement: {
	status: AnnouncementStatus
	isEnabled: boolean
	startsAt: string | null
	endsAt: string | null
}): AnnouncementStatus {
	const [status, setStatus] = useState(announcement.status)
	const { isEnabled, startsAt, endsAt } = announcement
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined
		const refresh = () => {
			const now = Date.now()
			setStatus(announcementStatus({ isEnabled, startsAt, endsAt }, now))
			const next = nextAnnouncementBoundary([{ startsAt, endsAt }], now)
			if (next !== null) {
				// A moment past the boundary: the end instant itself is already "ended".
				timer = setTimeout(refresh, Math.min(next - now + 50, MAX_TIMER_MS))
			}
		}
		refresh()
		return () => clearTimeout(timer)
	}, [isEnabled, startsAt, endsAt])
	return status
}
