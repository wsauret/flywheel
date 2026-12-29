import type { Accessor } from "solid-js"
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { insertMention, mentionAt, type MentionToken } from "../../../../protocol/client/chat/mention.js"
import type { ProjectFileEntry } from "../../../../protocol/transcript/transcript-protocol-types.js"
import { createKeyedListSelection } from "../../../hooks/overlays/modals/create-keyed-list-selection.js"
import type { ModalSelectOption } from "../../modal/select/modal-select-types.js"
import type { SlashSuggestionsHook } from "./create-slash-suggestions.js"

const DEBOUNCE_MS = 100

export interface MentionSuggestionsOptions {
  textBeforeCursor: Accessor<string>
  inputText: Accessor<string>
  cursorOffset: Accessor<number>
  /** The runtime's ranked project entries for a query. */
  projectFiles: (query: string) => Promise<readonly ProjectFileEntry[]>
  /** How long after the last keystroke to ask; a test sets none. */
  debounceMs?: number
}

/** The `@` file picker above the prompt, shaped like the slash popup so the
 *  composer renders and drives both the same way. The token under the caret
 *  is the query; the runtime lists and ranks; a pick replaces the token with
 *  `@path` and a space, or `@dir/` and no space so the picker keeps listing
 *  what is inside. Enter picks and never submits. */
export function createMentionSuggestions(opts: MentionSuggestionsOptions): SlashSuggestionsHook {
  const token = createMemo<MentionToken | undefined>(() => mentionAt(opts.textBeforeCursor(), opts.cursorOffset()))
  const [entries, setEntries] = createSignal<readonly ProjectFileEntry[]>([])
  const matches = createMemo<readonly ModalSelectOption[]>(() => token() === undefined ? [] : entries().map((entry) => ({
    id: entry.path,
    title: entry.path,
    value: `@${entry.path.slice(entry.path.lastIndexOf("/") + 1)}${entry.directory ? "/" : ""}`,
    description: entry.path,
  })))

  const selection = createKeyedListSelection(() => matches().map(({ id }) => id))
  /** The person moved the highlight since they last typed, so the answer to what they typed keeps it on its file. */
  let moved = false
  const [dismissedQuery, setDismissedQuery] = createSignal<string | undefined>()
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  createEffect(on(() => token()?.query, (query) => {
    if (timer !== undefined) clearTimeout(timer)
    moved = false
    selection.reset()
    if (query === undefined) {
      setEntries([])
      setDismissedQuery(undefined)
      return
    }
    const mine = ++generation
    timer = setTimeout(() => {
      void opts.projectFiles(query).then((found) => {
        if (mine === generation) batch(() => { setEntries(found); if (!moved) selection.reset() })
      })
    }, opts.debounceMs ?? DEBOUNCE_MS)
  }))
  onCleanup(() => { if (timer !== undefined) clearTimeout(timer) })

  function select(index: number): void {
    moved = true
    selection.select(index)
  }

  return {
    visible: () => token() !== undefined && matches().length > 0 && dismissedQuery() !== token()?.query,
    matches,
    selectedIndex: selection.cursor,
    moveSelection(delta) {
      const len = matches().length
      if (len > 0) select((selection.cursor() + delta + len) % len)
    },
    select(index) {
      if (matches()[index]) select(index)
    },
    claim: selection.claim,
    completedText() {
      const current = token()
      const entry = entries()[selection.cursor()]
      if (!current || !entry) return undefined
      return insertMention(opts.inputText(), current, entry.path, entry.directory).text
    },
    dismiss() {
      setDismissedQuery(token()?.query)
    },
  }
}
