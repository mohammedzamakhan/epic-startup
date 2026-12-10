// @vitest-environment jsdom
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { describe, expect, it } from 'vitest'
import { SafeTextInput } from './safe-text-input.ts'

const TEXT = '<script>alert(1)</script> hello 😀 **bold**'

function createEditor(safe: boolean) {
	return new Editor({
		element: document.createElement('div'),
		extensions: [
			StarterKit,
			Markdown.configure({ html: false }),
			...(safe ? [SafeTextInput] : []),
		],
	})
}

/** What the browser hands the editor for one input event. */
function input(editor: Editor, text: string) {
	const { from, to } = editor.state.selection
	const handled = editor.view.someProp('handleTextInput', (f) =>
		f(editor.view, from, to, text, () =>
			editor.state.tr.insertText(text, from, to),
		),
	)
	if (!handled) {
		editor.view.dispatch(editor.state.tr.insertText(text, from, to))
	}
}

const markdown = (editor: Editor) =>
	(
		editor.storage as unknown as { markdown: { getMarkdown(): string } }
	).markdown.getMarkdown()

describe('SafeTextInput (#571)', () => {
	it('without it, a whole message with **bold** in one input throws', () => {
		const editor = createEditor(false)
		expect(() => input(editor, TEXT)).toThrow(/out of range/)
		editor.destroy()
	})

	it('inserts a whole message in one input, markup and emoji as text', () => {
		const editor = createEditor(true)
		input(editor, TEXT)
		expect(editor.getText()).toBe(TEXT)
		expect(editor.getText().trim().length).toBeGreaterThan(0)
		expect(markdown(editor)).toContain('hello 😀')
		editor.destroy()
	})

	it('still applies markdown input rules while typing one character at a time', () => {
		const editor = createEditor(true)
		for (const ch of 'hi **bold**') input(editor, ch)
		expect(editor.getText()).toBe('hi bold')
		expect(markdown(editor)).toBe('hi **bold**')
		editor.destroy()
	})

	it('treats one emoji (two UTF-16 units) as a single character', () => {
		const editor = createEditor(true)
		input(editor, '😀')
		expect(editor.getText()).toBe('😀')
		editor.destroy()
	})
})
