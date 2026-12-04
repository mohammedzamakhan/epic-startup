import * as Linking from 'expo-linking'
import { useRouter } from 'expo-router'
import { useEffect } from 'react'
import { useAppSnapshot } from '../../lib/app/use-app'
import {
	notificationsAdapter,
	type PushTapData,
} from '../../lib/push/notifications'
import { destinationForPush } from '../../lib/push/tap'
import { usePushManager } from '../../lib/push/use-push'

/** Push taps already acted on, so a cold-start tap is never replayed. */
const handled = new Set<string>()

/**
 * The signed-in customer's push, wired once: it registers this phone again
 * when the system already allows notifications (a token can change), and it
 * opens the right place when a push is tapped, from a cold start or while the
 * app runs. Renders nothing.
 */
export function PushLifecycle() {
	const router = useRouter()
	const manager = usePushManager()
	const { configuration } = useAppSnapshot()
	const site = configuration.siteAddress

	useEffect(() => {
		if (manager) void manager.sync()
	}, [manager])

	useEffect(() => {
		if (!manager) return
		const adapter = notificationsAdapter()
		const open = (data: PushTapData | null) => {
			if (!data) return
			const key = data.messageId
			if (key) {
				if (handled.has(key)) return
				handled.add(key)
			}
			const destination = destinationForPush(data, site)
			if (destination.kind === 'screen') {
				router.push(destination.pathname as never)
			} else if (destination.kind === 'web') {
				void Linking.openURL(destination.url).catch(() => {})
			}
		}
		let active = true
		void adapter
			.initialTap()
			.then((data) => {
				if (active) open(data)
			})
			.catch(() => {})
		const unsubscribe = adapter.onTap(open)
		return () => {
			active = false
			unsubscribe()
		}
	}, [manager, router, site])

	return null
}
