import type { Accessor } from "solid-js"
import { createComputed, createMemo, createSignal, on } from "solid-js"
import { insertMention, mentionAt, type MentionToken } from "../../../../protocol/client/chat/mention.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { currentOf, firstReadWords, newerOf, newerWords, shownOf, standsIn } from "../../../../protocol/runtime/reading.js"
import type { ProjectFiles } from "../composer-types.js"
import { createKeyedListSelection } from "../../modal/select/create-keyed-list-selection.js"
import type { ModalSelectOption } from "../../modal/select/modal-select-types.js"
import type { SlashSuggestionsHook, SuggestionsPlaceholder } from "./create-slash-suggestions.js"

const FINDING: SuggestionsPlaceholder = { text: firstReadWords("Finding files", "...") }

export interface MentionSuggestionsOptions {
  textBeforeCursor: Accessor<string>
  inputText: Accessor<string>
  cursorOffset: Accessor<number>
  projectFiles: ProjectFiles
}

/** The `@` file picker above the prompt, shaped like the slash popup so the
 *  composer renders and drives both the same way. The token under the caret
 *  is the query; the runtime lists and ranks; a pick replaces the token with
 *  `@path` and a space, or `@dir/` and no space so the picker keeps listing
 *  what is inside. Enter picks and never submits. The entries of the earlier
 *  query stay until those of the current one arrive, and none of them can be
 *  picked meanwhile (PI-INTERACTION-298). */
export function createMentionSuggestions(opts: MentionSuggestionsOptions): SlashSuggestionsHook & Required<Pick<SlashSuggestionsHook, "note" | "placeholder">> {
  const token = createMemo<MentionToken | undefined>(() => mentionAt(opts.textBeforeCursor(), opts.cursorOffset()))
  const query = createMemo(() => token()?.query)
  // eslint-disable-next-line solid/reactivity -- the reader follows the query in its own memo
  const { held, refresh } = opts.projectFiles(query)
  const entries = createMemo(() => shownOf(held()) ?? [])
  /** A failure takes the place of the entries. Its line then stays until a query answers or the mention ends, so the
   *  picker neither leaves nor lets Enter send the message while this query or a later one is read. */
  const placeholder = createMemo<SuggestionsPlaceholder | undefined>((last) => {
    const reading = held()
    if (reading.kind === "failed") return { text: `Could not list files: ${errorMessage(reading.cause)}`, retry: () => { void refresh() } }
    return last !== undefined && (reading.kind === "reading" || reading.kind === "delayed") ? FINDING : undefined
  })
  const matches = createMemo<readonly ModalSelectOption[]>(() => entries().map((entry) => ({
    id: entry.path,
    title: entry.path,
    value: `@${entry.path.slice(entry.path.lastIndexOf("/") + 1)}${entry.directory ? "/" : ""}`,
    description: entry.path,
  })))

  const selection = createKeyedListSelection(() => matches().map(({ id }) => id))
  /** The person moved the highlight since they last typed, so the answer to what they typed keeps it on its file. */
  let moved = false
  const [dismissedQuery, setDismissedQuery] = createSignal<string | undefined>()

  createComputed(on(query, (typed) => {
    moved = false
    selection.reset()
    if (typed === undefined) setDismissedQuery(undefined)
  }))
  createComputed(on(entries, () => { if (!moved) selection.reset() }, { defer: true }))

  function select(index: number): void {
    moved = true
    selection.select(index)
  }

  return {
    visible: () => query() !== undefined && (matches().length > 0 || placeholder() !== undefined) && dismissedQuery() !== query(),
    matches,
    selectedIndex: selection.cursor,
    moveSelection(delta) {
      const len = matches().length
      if (len > 0) select((selection.cursor() + delta + len) % len)
    },
    select(index) {
      if (matches()[index]) select(index)
    },
    claim: (index) => currentOf(held()) !== undefined && selection.claim(index),
    note() {
      const reading = held()
      const newer = newerOf(reading)
      if (newer?.kind === "failed") return `Not updated: ${errorMessage(newer.cause)}`
      return standsIn(reading) ? newerWords(newer?.kind, "...") : undefined
    },
    placeholder,
    completedText() {
      const current = token()
      const entry = currentOf(held())?.value[selection.cursor()]
      if (!current || !entry) return undefined
      return insertMention(opts.inputText(), current, entry.path, entry.directory).text
    },
    dismiss() {
      setDismissedQuery(query())
    },
  }
}
