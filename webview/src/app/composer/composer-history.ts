import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { rememberPrompt } from "../../../../src/protocol/client/chat/composer-history.js"
import type { ClientHost } from "../../host.js"
import type { AttachMenuRow } from "./menus/attach-menu.js"

/** The arrow keys reach history only at the first or last line of the box. */
export function atHistoryEdge(field: HTMLTextAreaElement | undefined, direction: "up" | "down"): boolean {
  if (!field) return false
  return direction === "up"
    ? field.value.lastIndexOf("\n", Math.max(0, field.selectionStart - 1)) === -1
    : !field.value.includes("\n", field.selectionEnd)
}

/** After the recalled text paints, put the caret at its end so Up can
 *  move inside a multiline message before it reaches history again. */
export function focusRecalled(field: HTMLTextAreaElement | undefined): void {
  if (!field) return
  queueMicrotask(() => {
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  })
}

/** Pending input takes precedence over earlier submissions, as it does for ArrowUp. */
export function historyRows(entries: readonly string[], insert: (text: string) => void, recall?: () => void): AttachMenuRow[] {
  const rows = entries.map((text, index) => ({
    id: `history:${index}`, label: text, description: text, run: () => insert(text),
  }))
  if (recall) rows.unshift({
    id: "pending", label: "Recall pending message", description: "Take the newest pending message back for editing", run: recall,
  })
  return rows
}

/** Where a browser keeps the prompt history of the project that `scope` names. */
export function projectHistoryKey(scope: string): string {
  return `flywheel.history:${scope}`
}

/** The input checkpoint's scope identifies the selected machine and project,
 *  but history survives checkpoint consumption and is shared between tabs. */
export function createProjectHistory(host: Pick<ClientHost, "inputScope">, report: (message: string) => void) {
  let scope: string | undefined
  let entries: readonly string[] = []
  let unavailable = false
  function read() {
    const current = typeof host.inputScope === "function" ? host.inputScope() : host.inputScope
    if (scope !== current) { scope = current; entries = []; unavailable = false }
    if (scope === undefined || unavailable) return entries
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(projectHistoryKey(scope)) ?? "[]")
      if (!Array.isArray(saved) || !saved.every((entry): entry is string => typeof entry === "string")) throw new Error("Invalid history")
      entries = saved
    } catch {
      unavailable = true
      report("Cannot read this project's history. New entries will stay in this window.")
    }
    return entries
  }
  return {
    read,
    add(text: string) {
      const next = rememberPrompt(read(), text)
      if (entries === next) return
      entries = next
      if (scope === undefined || unavailable) return
      try {
        localStorage.setItem(projectHistoryKey(scope), JSON.stringify(entries))
      } catch {
        unavailable = true
        report("Cannot save this project's history. New entries will stay in this window.")
      }
    },
  }
}

/** What the composer's box holds. `live` is the person's draft. `browsing`
 *  shows the sent message at `index` (0 the newest) exactly as the transcript
 *  has it, with the draft that it replaced in `held`. Only `browseHistory`
 *  produces `browsing`; every other write of the text is an edit, which is
 *  `live`, so leaving history can only give the held draft back over an
 *  unedited sent message, which the transcript still has. */
export type ComposerText =
  | { readonly kind: "live"; readonly text: string }
  | { readonly kind: "browsing"; readonly index: number; readonly held: string; readonly text: string }

/** One step through `entries`, newest first: 1 goes older, -1 newer. A step
 *  newer than the newest entry gives the held draft back. Undefined past
 *  either end, which leaves the key to the textarea. */
export function browseHistory(current: ComposerText, entries: readonly string[], delta: 1 | -1): ComposerText | undefined {
  const index = (current.kind === "browsing" ? current.index : -1) + delta
  if (index < -1 || index >= entries.length) return undefined
  const held = current.kind === "browsing" ? current.held : current.text
  return index === -1 ? { kind: "live", text: held } : { kind: "browsing", index, held, text: entries[index] ?? "" }
}

/** The person's draft: while a sent message is recalled, the words it holds aside. */
export function draftOf(current: ComposerText): string {
  return current.kind === "browsing" ? current.held : current.text
}

/** Messages the person has sent, newest first. Read from the transcript
 *  rather than kept as a private list, so it is the same history after a
 *  reload, after switching chats, and after a message sent from elsewhere. */
export function sentMessages(blocks: readonly FrontendOutputBlock[]): string[] {
  const sent: string[] = []
  for (const block of blocks) {
    if (block.kind !== "userMessage") continue
    const text = block.content.trim()
    // Consecutive duplicates are noise to arrow through, the same as a shell
    // collapsing them.
    if (text.length > 0 && text !== sent[0]) sent.unshift(text)
  }
  return sent
}
