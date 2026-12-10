// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLiveAnnouncementStatus } from './use-live-announcement-status.ts'

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-12-01T10:00:00Z'))
})
afterEach(() => {
	vi.useRealTimers()
})

const at = (iso: string) => iso

describe('useLiveAnnouncementStatus (#721)', () => {
	it('moves from Scheduled to Showing to Ended as the boundaries pass', () => {
		const { result } = renderHook(() =>
			useLiveAnnouncementStatus({
				status: 'scheduled',
				isEnabled: true,
				startsAt: at('2026-12-01T11:00:00Z'),
				endsAt: at('2026-12-01T12:00:00Z'),
			}),
		)
		expect(result.current).toBe('scheduled')
		act(() => {
			vi.advanceTimersByTime(60 * 60_000 + 100)
		})
		expect(result.current).toBe('showing')
		act(() => {
			vi.advanceTimersByTime(60 * 60_000)
		})
		expect(result.current).toBe('ended')
	})

	it('stays Off for a disabled announcement until its window ends', () => {
		const { result } = renderHook(() =>
			useLiveAnnouncementStatus({
				status: 'off',
				isEnabled: false,
				startsAt: null,
				endsAt: at('2026-12-01T10:30:00Z'),
			}),
		)
		expect(result.current).toBe('off')
		act(() => {
			vi.advanceTimersByTime(30 * 60_000 + 100)
		})
		expect(result.current).toBe('ended')
	})

	it('does not set a timer without a window', () => {
		renderHook(() =>
			useLiveAnnouncementStatus({
				status: 'showing',
				isEnabled: true,
				startsAt: null,
				endsAt: null,
			}),
		)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('clears its timer on unmount', () => {
		const { unmount } = renderHook(() =>
			useLiveAnnouncementStatus({
				status: 'scheduled',
				isEnabled: true,
				startsAt: at('2026-12-01T11:00:00Z'),
				endsAt: null,
			}),
		)
		expect(vi.getTimerCount()).toBe(1)
		unmount()
		expect(vi.getTimerCount()).toBe(0)
	})
})
