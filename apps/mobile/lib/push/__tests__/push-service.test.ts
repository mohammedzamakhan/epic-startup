import * as Notifications from 'expo-notifications'
import * as SecureStore from 'expo-secure-store'
import { jwtAuthApi } from '../../api'
import {
	isPushEnabled,
	registerForPush,
	setPushPreference,
	unregisterPush,
} from '../push-service'
import { pushTargetPath } from '../push-target'

jest.mock('expo-notifications', () => ({
	AndroidImportance: { DEFAULT: 3 },
	setNotificationChannelAsync: jest.fn(),
	getPermissionsAsync: jest.fn(),
	requestPermissionsAsync: jest.fn(),
	getExpoPushTokenAsync: jest.fn(),
	setNotificationHandler: jest.fn(),
	addNotificationResponseReceivedListener: jest.fn(),
	getLastNotificationResponseAsync: jest.fn(),
	clearLastNotificationResponse: jest.fn(),
}))

jest.mock('expo-constants', () => ({
	__esModule: true,
	default: { expoConfig: { extra: { eas: { projectId: 'proj-1' } } } },
}))

jest.mock('../../api', () => ({
	jwtAuthApi: {
		registerPushDevice: jest.fn(),
		removePushDevice: jest.fn(),
	},
}))

jest.mock('@lingui/core', () => ({ i18n: { locale: 'ar' } }))

const n = Notifications as jest.Mocked<typeof Notifications>
const api = jwtAuthApi as unknown as {
	registerPushDevice: jest.Mock
	removePushDevice: jest.Mock
}
const store = SecureStore as jest.Mocked<typeof SecureStore>
const TOKEN = 'ExponentPushToken[abcdefghijkl]'

beforeEach(() => {
	jest.clearAllMocks()
	n.getPermissionsAsync.mockResolvedValue({
		granted: true,
		canAskAgain: true,
	} as never)
	n.getExpoPushTokenAsync.mockResolvedValue({ data: TOKEN } as never)
	api.registerPushDevice.mockResolvedValue({
		success: true,
		data: { deviceId: 'd1' },
	})
})

describe('registerForPush', () => {
	it('posts the token with platform and locale', async () => {
		await expect(registerForPush()).resolves.toBe('registered')
		expect(n.getExpoPushTokenAsync).toHaveBeenCalledWith({
			projectId: 'proj-1',
		})
		expect(api.registerPushDevice).toHaveBeenCalledWith(
			expect.objectContaining({ token: TOKEN, locale: 'ar' }),
		)
		expect(store.setItemAsync).toHaveBeenCalledWith(
			'push_registered_token',
			TOKEN,
		)
	})

	it('prompts when permission is undecided and stops when refused', async () => {
		n.getPermissionsAsync.mockResolvedValue({
			granted: false,
			canAskAgain: true,
		} as never)
		n.requestPermissionsAsync.mockResolvedValue({
			granted: false,
			canAskAgain: false,
		} as never)
		await expect(registerForPush()).resolves.toBe('denied')
		expect(n.requestPermissionsAsync).toHaveBeenCalled()
		expect(api.registerPushDevice).not.toHaveBeenCalled()
	})

	it('does not prompt again when the user already refused', async () => {
		n.getPermissionsAsync.mockResolvedValue({
			granted: false,
			canAskAgain: false,
		} as never)
		await expect(registerForPush()).resolves.toBe('denied')
		expect(n.requestPermissionsAsync).not.toHaveBeenCalled()
	})

	it('reports a server refusal and never throws on token errors', async () => {
		api.registerPushDevice.mockResolvedValue({ success: false })
		await expect(registerForPush()).resolves.toBe('failed')
		n.getExpoPushTokenAsync.mockRejectedValue(new Error('no simulator'))
		await expect(registerForPush()).resolves.toBe('unavailable')
	})
})

describe('unregisterPush', () => {
	it('deletes the stored token', async () => {
		store.getItemAsync.mockResolvedValue(TOKEN)
		await unregisterPush()
		expect(api.removePushDevice).toHaveBeenCalledWith(TOKEN)
		expect(store.deleteItemAsync).toHaveBeenCalledWith('push_registered_token')
	})

	it('does nothing without a registration', async () => {
		store.getItemAsync.mockResolvedValue(null)
		await unregisterPush()
		expect(api.removePushDevice).not.toHaveBeenCalled()
	})

	it('swallows network errors', async () => {
		store.getItemAsync.mockResolvedValue(TOKEN)
		api.removePushDevice.mockRejectedValue(new Error('offline'))
		await expect(unregisterPush()).resolves.toBeUndefined()
	})
})

describe('preference', () => {
	it('is on unless switched off', async () => {
		store.getItemAsync.mockResolvedValue(null)
		await expect(isPushEnabled()).resolves.toBe(true)
		await setPushPreference(false)
		expect(store.setItemAsync).toHaveBeenCalledWith('push_enabled', '0')
		store.getItemAsync.mockResolvedValue('0')
		await expect(isPushEnabled()).resolves.toBe(false)
	})
})

describe('pushTargetPath', () => {
	it('accepts in-app paths only', () => {
		expect(pushTargetPath({ kind: 'x', url: '/notifications/1' })).toBe(
			'/notifications/1',
		)
		expect(pushTargetPath({ url: 'https://evil.test' })).toBeNull()
		expect(pushTargetPath({ url: '//evil.test' })).toBeNull()
		expect(pushTargetPath({})).toBeNull()
		expect(pushTargetPath(null)).toBeNull()
	})
})
