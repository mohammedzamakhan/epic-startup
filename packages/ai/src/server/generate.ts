import { google } from '@ai-sdk/google'
import { generateText, Output, type FlexibleSchema } from 'ai'

export type GenerateContentOptions = {
	prompt: string
	modelName?: string
}

/**
 * Generates text content using Google's Gemini model
 * @param options - Configuration options for content generation
 * @returns Generated text content
 */
export async function generateContent(options: GenerateContentOptions) {
	const { prompt, modelName = 'models/gemini-2.5-flash' } = options

	const { text } = await generateText({
		model: google(modelName),
		prompt,
	})

	return text
}

/**
 * Generates note content based on a title
 * @param title - The note title to generate content for
 * @param modelName - Optional model name override
 * @returns Generated markdown content
 */
export async function generateNoteContent(title: string, modelName?: string) {
	const prompt = `Based on the title "${title}", generate a comprehensive and well-structured note content. The content should be informative, engaging, and relevant to the title. Format it as clean Markdown with proper paragraph tags, headings (h2, h3), lists, and other semantic elements as appropriate. Make sure it has line breaks after each section. Keep it between 100-200 words. Do not include any HTML document structure (no html, head, body tags), just the content markup using markdown.`

	return generateContent({ prompt, modelName })
}

/** File types a structured call may attach. */
export const GENERATE_OBJECT_FILE_MEDIA_TYPES = [
	'application/pdf',
	'image/jpeg',
	'image/png',
	'image/webp',
] as const

export type GenerateObjectFileMediaType =
	(typeof GENERATE_OBJECT_FILE_MEDIA_TYPES)[number]

export type GenerateObjectFilePart = {
	/** The bytes themselves: a URL is refused, so the model never fetches. */
	data: Uint8Array | ArrayBuffer
	mediaType: GenerateObjectFileMediaType
}

export type GenerateStructuredOptions<OBJECT> = {
	schema: FlexibleSchema<OBJECT>
	system?: string
	prompt: string
	files?: readonly GenerateObjectFilePart[]
	modelName?: string
	abortSignal?: AbortSignal
	/**
	 * Provider retries after a retryable error (the SDK default is 2). A caller
	 * that spends a budget per request passes 0 and retries itself.
	 */
	maxRetries?: number
}

/**
 * Generates one object that matches a schema, optionally looking at files
 * (images or a PDF). The caller still validates the result again: a model can
 * return something that parses but is unsafe to use, so this is only the
 * first gate. Mocks belong to the caller, which knows its own fixtures. Named
 * apart from the `ai` SDK's own `generateObject`.
 */
export async function generateStructured<OBJECT>(
	options: GenerateStructuredOptions<OBJECT>,
): Promise<OBJECT> {
	return runGenerateStructured(generateText, options)
}

/**
 * The implementation, with the SDK call passed in. Internal: tests import it
 * from this file; the package entry only exports `generateStructured`.
 */
export async function runGenerateStructured<OBJECT>(
	run: typeof generateText,
	options: GenerateStructuredOptions<OBJECT>,
): Promise<OBJECT> {
	const {
		schema,
		system,
		prompt,
		files = [],
		modelName = 'models/gemini-2.5-flash',
		abortSignal,
		maxRetries,
	} = options
	for (const file of files) {
		if (
			!(GENERATE_OBJECT_FILE_MEDIA_TYPES as readonly string[]).includes(
				file.mediaType,
			)
		) {
			throw new Error(`Unsupported file type: ${String(file.mediaType)}`)
		}
		if (!(
			file.data instanceof Uint8Array || file.data instanceof ArrayBuffer
		)) {
			throw new Error('File data must be bytes')
		}
	}
	const output = Output.object({ schema })
	const result = files.length
		? await run({
				model: google(modelName),
				output,
				system,
				abortSignal,
				maxRetries,
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'text', text: prompt },
							...files.map((file) => ({
								type: 'file' as const,
								data: file.data,
								mediaType: file.mediaType,
							})),
						],
					},
				],
			})
		: await run({
				model: google(modelName),
				output,
				system,
				abortSignal,
				maxRetries,
				prompt,
			})
	return result.output as OBJECT
}
