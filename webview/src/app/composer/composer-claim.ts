/** Where a keystroke belongs when it lands outside the composer.
 *
 *  The TUI's prompt takes typing no matter where the cursor is, and a browser
 *  has no such default: a key that lands on the page body is dropped. So the
 *  composer claims a bare printable key from anywhere, which is how `/` opens
 *  the command menu and a letter starts a message without a click first.
 *
 *  A modified key is a shortcut the browser or the host owns, except that an
 *  Apple keyboard types characters with Option, such as `@` on a German
 *  layout. Space scrolls the transcript, and a draft never usefully starts
 *  with one; Option+Space types a no-break space. A key being composed by an
 *  input method is not yet a character. */
export function isBareTypingKey(event: {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly isComposing: boolean
}, apple: boolean): boolean {
  if (event.ctrlKey || event.metaKey || (event.altKey && !apple) || event.isComposing) return false
  return event.key.length === 1 && event.key.trim() !== ""
}

/** Controls that own the keys landing in them: editable fields, and anything
 *  inside an open dialog or sheet, whose focus trap holds the keyboard. */
export const CLAIMED_ELSEWHERE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], dialog, [role="dialog"], [role="alertdialog"]'
