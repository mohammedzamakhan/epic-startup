import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'

/**
 * Insert text that arrives as one multi-character input (mobile predictive
 * text and autocorrect, IME commits, dictation, browser automation) as plain
 * text, without running the editor's markdown input rules on it.
 *
 * TipTap's input rules assume the match starts before the inserted text. When
 * the whole match is inside a longer insert (typing `**bold**` as part of
 * `hello **bold**` in one go) the range it computes lies past the end of the
 * document and throws `RangeError: Position N out of range`. That leaves the
 * editor stuck: the text is drawn over the placeholder and Send stays off.
 * One character at a time (normal typing) still gets the input rules.
 */
export const SafeTextInput = Extension.create({
	name: 'safeTextInput',
	// Ahead of the input rules plugin, which would otherwise see the text first.
	priority: 1000,
	addProseMirrorPlugins() {
		return [
			new Plugin({
				key: new PluginKey('safeTextInput'),
				props: {
					handleTextInput(view, from, to, text) {
						if ([...text].length <= 1) return false
						view.dispatch(view.state.tr.insertText(text, from, to))
						return true
					},
				},
			}),
		]
	},
})
