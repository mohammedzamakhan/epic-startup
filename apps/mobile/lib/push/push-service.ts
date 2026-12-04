import { i18n } from '@lingui/core'
import Constants from 'expo-constants'
import * as Notifications from 'expo-notifications'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import { APP_VERSION } from '../../constants'
import { jwtAuthApi } from '../api'

/**
 * The operator phone's push registration. After sign-in the app asks for
 * permission, gets an Expo push token and registers it with the App
 * (`POST /api/push/devices`); signing out removes it (`DELETE`). The member can
 * switch push off in Settings, which also removes the registration.
 */

const TOKEN_KEY = 'push_registered_token'
const ENABLED_KEY = 'push_enabled'

export type PushRegistrationResult =
	'registered' | 'denied' | 'unavailable' | 'failed'

export async function isPushEnabled(): Promise<boolean> {
	return (await SecureStore.getItemAsync(ENABLED_KEY)) !== '0'
}

export async function setPushPreference(enabled: boolean): Promise<void> {
	await SecureStore.setItemAsync(ENABLED_KEY, enabled ? '1' : '0')
}

function platform(): 'ios' | 'android' | null {
	return Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : null
}

function projectId(): string | undefined {
	const extra = Constants.expoConfig?.extra as
		{ eas?: { projectId?: string } } | undefined
	return extra?.eas?.projectId ?? Constants.easConfig?.projectId
}

/**
 * Asks for permission (once, when it has not been decided), gets the token and
 * registers it. Never throws: a phone that cannot get a token (a simulator, no
 * Google services) just stays unregistered.
 */
export async function registerForPush(): Promise<PushRegistrationResult> {
	const os = platform()
	if (!os) return 'unavailable'
	try {
		if (os === 'android') {
			await Notifications.setNotificationChannelAsync('default', {
				name: 'default',
				importance: Notifications.AndroidImportance.DEFAULT,
			})
		}
		let permission = await Notifications.getPermissionsAsync()
		if (!permission.granted && permission.canAskAgain) {
			permission = await Notifications.requestPermissionsAsync()
		}
		if (!permission.granted) return 'denied'

		const { data: token } = await Notifications.getExpoPushTokenAsync({
			projectId: projectId(),
		})
		const response = await jwtAuthApi.registerPushDevice({
			token,
			platform: os,
			locale: i18n.locale || 'en',
			appVersion: APP_VERSION,
		})
		if (!response.success) return 'failed'
		await SecureStore.setItemAsync(TOKEN_KEY, token)
		return 'registered'
	} catch {
		return 'unavailable'
	}
}

/** Removes this phone's registration. Call it while still signed in. */
export async function unregisterPush(): Promise<void> {
	try {
		const token = await SecureStore.getItemAsync(TOKEN_KEY)
		if (!token) return
		await jwtAuthApi.removePushDevice(token)
		await SecureStore.deleteItemAsync(TOKEN_KEY)
	} catch {
		// Best effort: the App also drops tokens the provider reports dead.
	}
}
