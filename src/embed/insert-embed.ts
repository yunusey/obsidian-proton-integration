import { Editor } from 'obsidian';

/**
 * Inserts an embed on a line of its own, replacing any selection, and leaves
 * the cursor at the start of the next line. Inserting several files in a row
 * stacks them vertically instead of running them together on one line.
 */
export function insertEmbedOnOwnLine(editor: Editor, markdown: string): void {
	const from = editor.getCursor('from');
	const textBefore = editor.getLine(from.line).slice(0, from.ch);

	// Text before the cursor stays on its line; the embed starts a new one.
	const prefix = textBefore.trim() ? '\n' : '';
	// The trailing line break moves any text after the cursor below the embed.
	editor.replaceSelection(`${prefix}${markdown}\n`);
}
