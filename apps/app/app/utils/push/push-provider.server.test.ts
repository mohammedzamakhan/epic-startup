import { describe, expect, it, vi } from 'vitest'
import {
	ExpoOperatorPushProvider,
	type OperatorPushMessage,
} from './push-provider.server.ts'

const message = (id: string): OperatorPushMessage => ({
	token: `ExponentPushToken[${id}-xxxxxxxx]`,
	title: 'Title',
	body: 'Body',
	data: { kind: 'k', url: '/x', notificationId: id },
	messageId: id,
})

function reply(body: unknown, ok = true) {
	return vi.fn(
		async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 }),
	)
}

describe('ExpoOperatorPushProvider', () => {
	it('maps tickets, including DeviceNotRegistered', async () => {
		const fetchImpl = reply({
			data: [
				{ status: 'ok', id: 'T1' },
				{ status: 'error', details: { error: 'DeviceNotRegistered' } },
				{ status: 'error', details: { error: 'MessageTooBig' } },
			],
		})
		const provider = new ExpoOperatorPushProvider({
			accessToken: 'secret',
			fetchImpl,
		})
		const out = await provider.send([message('a'), message('b'), message('c')])
		expect(out).toEqual([
			{ messageId: 'a', status: 'ok', ticketId: 'T1' },
			{ messageId: 'b', status: 'invalid_token' },
			{ messageId: 'c', status: 'error', code: 'provider_error' },
		])
		const init = (fetchImpl.mock.calls[0] as any)[1] as RequestInit
		expect((init.headers as Record<string, string>).Authorization).toBe(
			'Bearer secret',
		)
		expect(init.redirect).toBe('manual')
	})

	it('reports provider_unreachable on an HTTP failure', async () => {
		const provider = new ExpoOperatorPushProvider({
			fetchImpl: reply({}, false),
		})
		expect(await provider.send([message('a')])).toEqual([
			{ messageId: 'a', status: 'error', code: 'provider_unreachable' },
		])
	})

	it('batches by 100', async () => {
		const fetchImpl = reply({ data: [] })
		const provider = new ExpoOperatorPushProvider({ fetchImpl })
		await provider.send(Array.from({ length: 150 }, (_, i) => message(`m${i}`)))
		expect(fetchImpl).toHaveBeenCalledTimes(2)
	})
})
