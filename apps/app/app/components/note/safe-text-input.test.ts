// @vitest-environment jsdom
import { Editor } from '@tiptap/core'
import { Plugin } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { Markdown } from 'tiptap-markdown'
import { describe, expect, it } from 'vitest'
import { SafeTextInput } from './safe-text-input.ts'

// Built without a literal tag so a scanner does not mistake the test for markup.
const OPEN = String.fromCharCode(60)
const TEXT = `${OPEN}b>alert(1)${OPEN}/b> hello 😀 **bold**`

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
	it('takes a whole message with **bold** in one input without throwing', () => {
		const editor = createEditor(true)
		expect(() => input(editor, TEXT)).not.toThrow()
		// The same result as typing it: **bold** became bold.
		expect(editor.getText()).toBe(`${OPEN}b>alert(1)${OPEN}/b> hello 😀 bold`)
		expect(editor.getText().trim().length).toBeGreaterThan(0)
		expect(markdown(editor)).toContain('hello 😀 **bold**')
		editor.destroy()
	})

	it('still applies markdown input rules while typing one character at a time', () => {
		const editor = createEditor(true)
		for (const ch of 'hi **bold**') input(editor, ch)
		expect(editor.getText()).toBe('hi bold')
		expect(markdown(editor)).toBe('hi **bold**')
		editor.destroy()
	})

	it('keeps list shortcuts a keyboard commits as one input', () => {
		const editor = createEditor(true)
		input(editor, '1. ')
		expect(editor.isActive('orderedList')).toBe(true)
		const bullets = createEditor(true)
		input(bullets, '- ')
		expect(bullets.isActive('bulletList')).toBe(true)
		editor.destroy()
		bullets.destroy()
	})

	it('replaces a selection with the multi-character input', () => {
		const editor = createEditor(true)
		input(editor, 'hello world')
		editor.commands.setTextSelection({ from: 1, to: 6 })
		input(editor, 'say **hi**')
		expect(editor.getText()).toBe('say hi world')
		expect(markdown(editor)).toBe('say **hi** world')
		editor.destroy()
	})

	it('carries an active mark into the inserted text', () => {
		const editor = createEditor(true)
		editor.commands.toggleBold()
		input(editor, 'plain **text**')
		expect(markdown(editor)).toBe('**plain text**')
		editor.destroy()
	})

	it('treats one emoji (two UTF-16 units) as a single character', () => {
		const editor = createEditor(true)
		input(editor, '😀')
		expect(editor.getText()).toBe('😀')
		editor.destroy()
	})

	it('leaves an autocorrect that rewrites a word before the caret alone', () => {
		const editor = createEditor(true)
		input(editor, 'teh ')
		// The browser replaces "eh" (2..4 in doc positions) with "he"; the caret
		// stays after the space. Not the selection, so it is not intercepted.
		const handled = editor.view.someProp('handleTextInput', (f) =>
			f(editor.view, 2, 4, 'he', () => editor.state.tr.insertText('he', 2, 4)),
		)
		expect(handled).toBeFalsy()
		editor.view.dispatch(editor.state.tr.insertText('he', 2, 4))
		expect(editor.getText()).toBe('the ')
		editor.destroy()
	})

	it('leaves an IME composition to the browser', () => {
		const editor = createEditor(true)
		;(
			editor.view as unknown as { input: { composing: boolean } }
		).input.composing = true
		const { from, to } = editor.state.selection
		const handled = editor.view.someProp('handleTextInput', (f) =>
			f(editor.view, from, to, 'こんにちは', () =>
				editor.state.tr.insertText('こんにちは', from, to),
			),
		)
		expect(handled).toBeFalsy()
		editor.destroy()
	})

	it('does not hide an error from another handler', () => {
		const editor = createEditor(true)
		editor.registerPlugin(
			new Plugin({
				props: {
					handleTextInput() {
						throw new Error('boom')
					},
				},
			}),
		)
		expect(() => input(editor, 'ab')).toThrow('boom')
		editor.destroy()
	})
})
