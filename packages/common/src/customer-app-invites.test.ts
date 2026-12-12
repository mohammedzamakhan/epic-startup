import { describe, expect, it } from 'vitest'
import {
	DEFAULT_INVITE_SETTINGS,
	dueExpiryAlert,
	expiryAlertKey,
	formatRating,
	inviteSettingsSchema,
	liveStores,
	readInviteSettings,
	tapSchema,
} from './customer-app.ts'

const DAY = 24 * 60 * 60 * 1000
const APP = 'https://apps.apple.com/app/id123'
const PLAY = 'https://play.google.com/store/apps/details?id=com.acme.app'

describe('live stores', () => {
	it('needs a store link and a live last known state', () => {
		expect(
			liveStores({
				status: 'published',
				storeUrls: { app_store: APP, play_store: PLAY },
				health: [
					{ store: 'app_store', status: 'live' },
					{ store: 'play_store', status: 'unknown' },
				],
			}),
		).toEqual({ app_store: APP })
		// Live but no link on record: nothing to send a visitor to.
		expect(
			liveStores({
				status: 'published',
				storeUrls: {},
				health: [{ store: 'app_store', status: 'live' }],
			}),
		).toEqual({})
	})

	it('shows nothing for an archived app', () => {
		expect(
			liveStores({
				status: 'archived',
				storeUrls: { app_store: APP },
				health: [{ store: 'app_store', status: 'live' }],
			}),
		).toEqual({})
	})

	it('formats a rating', () => {
		expect(formatRating(450)).toBe('4.5')
		expect(formatRating(null)).toBeNull()
	})
})

describe('invite settings', () => {
	it('reads defaults when unset or unreadable', () => {
		expect(readInviteSettings(null)).toEqual(DEFAULT_INVITE_SETTINGS)
		expect(readInviteSettings('not json')).toEqual(DEFAULT_INVITE_SETTINGS)
		expect(readInviteSettings('{"banner":"yes"}')).toEqual(
			DEFAULT_INVITE_SETTINGS,
		)
	})

	it('reads stored switches and text', () => {
		expect(
			readInviteSettings(
				JSON.stringify({ banner: false, footer: true, bannerText: 'Hi' }),
			),
		).toEqual({ banner: false, footer: true, bannerText: 'Hi' })
	})

	it('limits the banner text', () => {
		expect(
			inviteSettingsSchema.safeParse({
				banner: true,
				footer: true,
				bannerText: 'x'.repeat(91),
			}).success,
		).toBe(false)
	})

	it('counts taps only for known placements and stores', () => {
		expect(
			tapSchema.safeParse({ placement: 'banner', store: 'app_store' }).success,
		).toBe(true)
		expect(
			tapSchema.safeParse({ placement: 'receipt', store: 'app_store' }).success,
		).toBe(false)
		expect(
			tapSchema.safeParse({ placement: 'footer', store: 'web' }).success,
		).toBe(false)
	})
})

describe('developer account expiry alerts', () => {
	const now = Date.UTC(2026, 0, 1)

	it('is due 30 days before, 7 days before and on expiry', () => {
		expect(dueExpiryAlert(now + 31 * DAY, now)).toBeNull()
		expect(dueExpiryAlert(now + 30 * DAY, now)).toBe(30)
		expect(dueExpiryAlert(now + 8 * DAY, now)).toBe(30)
		expect(dueExpiryAlert(now + 7 * DAY, now)).toBe(7)
		expect(dueExpiryAlert(now + 1, now)).toBe(7)
		expect(dueExpiryAlert(now, now)).toBe(0)
		expect(dueExpiryAlert(now - DAY, now)).toBe(0)
	})

	it('keys each alert by threshold and expiry date, so a renewal re-arms it', () => {
		const a = expiryAlertKey(30, now + 20 * DAY)
		expect(a).toBe('developer_account:30:2026-01-21')
		expect(expiryAlertKey(30, now + 385 * DAY)).not.toBe(a)
		expect(expiryAlertKey(7, now + 20 * DAY)).not.toBe(a)
	})
})
