import { afterEach, describe, expect, it, vi } from 'vitest'
import { readStoredMediaImage } from './photo-studio.server.ts'

vi.mock('#app/utils/storage.server.ts', () => ({
	getSignedGetRequestInfoAsync: vi.fn(async () => ({
		url: 'https://storage.example.test/object',
		headers: { 'x-test': '1' },
	})),
}))

describe('readStoredMediaImage', () => {
	afterEach(() => vi.unstubAllGlobals())

	it('passes the abort signal to the storage request, so a timed-out read stops', async () => {
		let seen: AbortSignal | null | undefined
		vi.stubGlobal(
			'fetch',
			vi.fn(
				(_url: string, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						seen = init?.signal
						init?.signal?.addEventListener('abort', () =>
							reject(init.signal!.reason),
						)
					}),
			),
		)
		const controller = new AbortController()
		const read = readStoredMediaImage(
			{
				objectKey: 'orgs/o/media/images/a.jpg',
				storageScope: 'organization',
				organizationId: 'o',
			},
			{ signal: controller.signal },
		)
		await vi.waitFor(() => expect(seen).toBeDefined())
		controller.abort(new Error('deadline'))
		await expect(read).rejects.toThrow('deadline')
		expect(seen?.aborted).toBe(true)
	})
})
