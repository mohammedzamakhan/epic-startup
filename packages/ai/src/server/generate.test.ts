import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { generateObject } from './generate.ts'

const schema = z.object({ score: z.number() })

describe('generateObject', () => {
	it('sends the prompt and the image bytes in one user message', async () => {
		const run = vi.fn(async () => ({ output: { score: 7 } }))
		const data = new Uint8Array([1, 2, 3])
		const result = await generateObject({
			schema,
			system: 'judge',
			prompt: 'Score this photo.',
			files: [{ data, mediaType: 'image/jpeg' }],
			run: run as never,
		})
		expect(result).toEqual({ score: 7 })
		const call = (run.mock.calls[0] as unknown[])[0] as {
			system: string
			messages: Array<{ role: string; content: unknown[] }>
		}
		expect(call.system).toBe('judge')
		expect(call.messages[0]!.content).toEqual([
			{ type: 'text', text: 'Score this photo.' },
			{ type: 'file', data, mediaType: 'image/jpeg' },
		])
	})

	it('refuses a file type the model may not read, and a URL instead of bytes', async () => {
		const run = vi.fn()
		await expect(
			generateObject({
				schema,
				prompt: 'x',
				files: [{ data: new Uint8Array(1), mediaType: 'image/gif' as never }],
				run: run as never,
			}),
		).rejects.toThrow(/Unsupported/)
		await expect(
			generateObject({
				schema,
				prompt: 'x',
				files: [
					{
						data: new URL('https://example.com/a.jpg') as never,
						mediaType: 'image/jpeg',
					},
				],
				run: run as never,
			}),
		).rejects.toThrow(/bytes/)
		expect(run).not.toHaveBeenCalled()
	})
})
