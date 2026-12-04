import * as Notifications from 'expo-notifications'
import { router, type Href } from 'expo-router'
import { useEffect } from 'react'
import { isPushEnabled, registerForPush } from './push-service'
import { pushTargetPath } from './push-target'

Notifications.setNotificationHandler({
	handleNotification: async () => ({
		shouldShowBanner: true,
		shouldShowList: true,
		shouldPlaySound: false,
		shouldSetBadge: false,
	}),
})

export function openNotification(
	response: Notifications.NotificationResponse | null,
) {
	if (!response) return
	const path = pushTargetPath(response.notification.request.content.data)
	if (path) router.push(path as Href)
}

/**
 * Registers the phone for push once the member is signed in (unless they
 * switched it off in Settings) and opens the route a tapped notification
 * carries, including the tap that launched the app.
 */
export function usePushNotifications(isAuthenticated: boolean) {
	useEffect(() => {
		if (!isAuthenticated) return
		let cancelled = false
		void (async () => {
			if (!(await isPushEnabled()) || cancelled) return
			await registerForPush()
		})()
		return () => {
			cancelled = true
		}
	}, [isAuthenticated])

	useEffect(() => {
		if (!isAuthenticated) return
		const subscription =
			Notifications.addNotificationResponseReceivedListener(openNotification)
		void Notifications.getLastNotificationResponseAsync().then((response) => {
			if (!response) return
			openNotification(response)
			Notifications.clearLastNotificationResponse()
		})
		return () => {
			subscription.remove()
		}
	}, [isAuthenticated])
}
