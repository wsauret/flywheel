import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { normalizedPrintableText } from "../../terminal/keymap/text-entry.js"

/** The keys of the view, as the key list shows them. */
export const reviewKeys = () => [
  ["enter", "Act on what is under the cursor"],
  ["j k, ↓ ↑", "Next or previous line"],
  ["ctrl+d ctrl+u", "Half a page"],
  ["space, pagedown pageup", "One page"],
  ["g G, home end", "First or last line"],
  ["] [", "Next or previous change"],
  ["} {, alt+↓ alt+↑", "Next or previous file"],
  ["m M", "Next or previous comment"],
  ["c", "Comment on the line or the span"],
  ["v, shift+↓ shift+↑", "Select a span of lines"],
  ["y", "Copy the span"],
  ["e", "Edit a comment"],
  ["d d", "Delete a comment"],
  ["x", "Mark a file viewed and go to the next one"],
  ["s", "See and send all drafts"],
  ["tab", "Go to the file list and back"],
  ["/", "Filter the file list by path"],
  ["f", "Cycle through change types"],
  ["u", "Show only unviewed files or all files"],
  ["1 2", "All changes or since last review"],
  ["F", "Finish review: mark every change as reviewed"],
  ["z", "Resolve or reopen a comment"],
  ["r", "Read the changes again"],
  ["esc", "Go back one step"],
  ["q", "Close Review"],
  ["In a comment", "enter saves, shift+enter or ctrl+j adds a line"],
  ["Mouse", "Drag the numbers to comment, drag the code to copy"],
] as const satisfies readonly (readonly [keys: string, action: string])[]

const NAMES = { enter: "return", linefeed: "return", kpenter: "return" } as const
const isAlias = (name: string): name is keyof typeof NAMES => name in NAMES

/** One name for each key: a printable key by its character, so that "}" is the same on every keyboard and in every
 *  terminal, and any other key by its name with its modifiers. */
export function keyName(event: ListModalKeyEvent): string {
  const printable = event.super ? null : normalizedPrintableText(event)
  if (printable !== null) return printable === " " ? "space" : printable
  const name = event.name.toLowerCase()
  const key = isAlias(name) ? NAMES[name] : name
  return [event.super && "super", event.ctrl && "ctrl", event.meta && "alt", event.shift && "shift", key].filter(Boolean).join("+")
}
