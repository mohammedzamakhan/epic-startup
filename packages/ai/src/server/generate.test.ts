import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runGenerateStructured } from './generate.ts'

const schema = z.object({ score: z.number() })

describe('generateStructured', () => {
	it('sends the prompt and the image bytes in one user message', async () => {
		const run = vi.fn(async () => ({ output: { score: 7 } }))
		const data = new Uint8Array([1, 2, 3])
		const result = await runGenerateStructured(run as never, {
			schema,
			system: 'judge',
			prompt: 'Score this photo.',
			files: [{ data, mediaType: 'image/jpeg' }],
			maxRetries: 0,
		})
		expect(result).toEqual({ score: 7 })
		const call = (run.mock.calls[0] as unknown[])[0] as {
			system: string
			maxRetries?: number
			messages: Array<{ role: string; content: unknown[] }>
		}
		expect(call.system).toBe('judge')
		expect(call.maxRetries).toBe(0)
		expect(call.messages[0]!.content).toEqual([
			{ type: 'text', text: 'Score this photo.' },
			{ type: 'file', data, mediaType: 'image/jpeg' },
		])
	})

	it('refuses a file type the model may not read, and a URL instead of bytes', async () => {
		const run = vi.fn()
		await expect(
			runGenerateStructured(run as never, {
				schema,
				prompt: 'x',
				files: [{ data: new Uint8Array(1), mediaType: 'image/gif' as never }],
			}),
		).rejects.toThrow(/Unsupported/)
		await expect(
			runGenerateStructured(run as never, {
				schema,
				prompt: 'x',
				files: [
					{
						data: new URL('https://example.com/a.jpg') as never,
						mediaType: 'image/jpeg',
					},
				],
			}),
		).rejects.toThrow(/bytes/)
		expect(run).not.toHaveBeenCalled()
	})
})
