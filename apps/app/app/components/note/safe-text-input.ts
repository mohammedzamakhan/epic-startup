import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { type EditorView } from '@tiptap/pm/view'

const KEY = new PluginKey('safeTextInput')

/** Runs the other plugins' `handleTextInput` for one character, as typing does. */
function typeCharacter(view: EditorView, from: number, to: number, ch: string) {
	for (const plugin of view.state.plugins) {
		if (plugin.spec.key === KEY) continue
		const handler = plugin.props.handleTextInput
		if (handler?.call(plugin, view, from, to, ch, () => view.state.tr)) return
	}
	view.dispatch(view.state.tr.insertText(ch, from, to))
}

/**
 * Treat text that arrives as one multi-character input (mobile predictive
 * text and autocorrect, IME commits, dictation, browser automation) exactly as
 * if it had been typed one character at a time.
 *
 * TipTap's markdown input rules assume the match starts before the inserted
 * text. When a whole message arrives at once and the match (`**bold**` inside
 * `hello **bold**`) lies wholly within it, the range they compute is wrong:
 * past the end of the document (`RangeError: Position N out of range`, leaving
 * the editor stuck with the text over the placeholder and Send off) or, with a
 * selection, silently inside the text. A single character always gets a
 * correct range, so each one is fed through the normal handlers in turn: list
 * and mark shortcuts still apply, and the result is the same as typing it.
 *
 * It only takes input that lands exactly on the selection and is not part of
 * an IME composition; anything else (autocorrect replacing a word before the
 * caret, a composition commit) is left to the editor's default handling.
 */
export const SafeTextInput = Extension.create({
	name: 'safeTextInput',
	// Ahead of the input rules plugin, so this is the one that sees the text.
	priority: 1000,
	addProseMirrorPlugins() {
		return [
			new Plugin({
				key: KEY,
				props: {
					handleTextInput(view, from, to, text) {
						const characters = [...text]
						if (characters.length <= 1) return false
						// An IME composition is the browser's to finish.
						if (view.composing) return false
						// Only text that lands on the caret or the selection. A
						// correction elsewhere (autocorrect rewriting a word before the
						// caret) has its own range and is left to the default handling.
						const { from: selFrom, to: selTo } = view.state.selection
						if (from !== selFrom || to !== selTo) return false
						characters.forEach((ch, index) => {
							const { from: start, to: end } =
								index === 0 ? { from, to } : view.state.selection
							typeCharacter(view, start, end, ch)
						})
						return true
					},
				},
			}),
		]
	},
})
