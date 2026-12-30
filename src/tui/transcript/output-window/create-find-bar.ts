import { type Accessor, batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { hold, IDLE, offersRetry, READING, shownOf, type Held } from "../../../protocol/runtime/reading.js"
import { readingFailure } from "../../components/modal/reading-view.js"
import { compileFind, TRANSCRIPT_FIND_LIMIT, type FindMatcher } from "../../../protocol/transcript/transcript-find.js"
import type { TranscriptFindRequest, TranscriptFindResult } from "../../../protocol/transcript/transcript-protocol-types.js"
import type { FindTarget } from "../../context/find/find-highlight.js"
import type { OutputTranscriptView } from "../transcript-store/output-transcript-cache-types.js"
import { createControlledTextEditor, isLinefeedKey, SINGLE_LINE_TEXT_ENTRY_POLICY, type TextEditorPresentation, type TextEntryKeyEvent } from "../../terminal/keymap/text-entry.js"

import { createTranscriptFind, type FindPage } from "../../../protocol/client/chat/transcript-find.js"

interface TranscriptFindClient {
  query(query: { readonly type: "transcriptFind"; readonly sessionId: string; readonly request: TranscriptFindRequest }): Promise<TranscriptFindResult>
}

interface FindBarDeps {
  readonly client: TranscriptFindClient
  /** The session in front of the person; the bar finds in its transcript. */
  readonly sessionId: Accessor<string | undefined>
  readonly includeThinking: Accessor<boolean>
  /** The transcript of the session in front. Its freshness revision moves
   *  with every write, a streamed delta included. */
  readonly transcript: Accessor<Pick<OutputTranscriptView, "freshness">>
  readonly report?: (message: string) => void
}

/** A landing the transcript runs once: `id` grows with each move. */
export interface FindLanding extends FindTarget {
  readonly id: number
}

/** The terminal find bar: the pattern and its toggles, the matches the
 *  runtime finds in the whole transcript of the session in front, and the
 *  current match. Moving to a match publishes a landing that the transcript
 *  scrolls to. While the bar is open, new output scans again only from the
 *  first block that could still change, and keeps the earlier matches. */
export function createFindBar(deps: FindBarDeps) {
  const [isOpen, setOpen] = createSignal(false)
  const [focused, setFocused] = createSignal(false)
  const [pattern, setPattern] = createSignal("")
  const [regex, setRegex] = createSignal(false)
  const [matchCase, setMatchCase] = createSignal(false)
  const [reading, setReading] = createSignal<Held<FindPage>>(IDLE)
  const scan = () => shownOf(reading())
  const [tries, setTries] = createSignal(0)
  const [landing, setLanding] = createSignal<FindLanding | undefined>()
  const editor = createControlledTextEditor({ value: pattern, setValue: setPattern, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const compiled = createMemo(() => compileFind({ pattern: pattern(), regex: regex(), matchCase: matchCase() }))
  const matcher = createMemo((): FindMatcher | undefined => {
    const find = compiled()
    return isOpen() && find.kind === "ready" ? find.matcher : undefined
  })
  let landings = 0
  const reader = createTranscriptFind({
    query: request => deps.client.query(request),
    publish: page => batch(() => {
      setReading(hold<FindPage>(IDLE, pattern(), page ? { kind: "ready", value: page } : READING))
      if (page?.cursor === undefined) setLanding(undefined)
    }),
    fail: cause => setReading({ kind: "failed", scope: pattern(), cause }),
  })
  onCleanup(() => reader.reset())
  createEffect(on([matcher, deps.sessionId, deps.includeThinking, tries], ([find, sessionId, includeThinking]) => {
    reader.reset(find && sessionId !== undefined ? {
      sessionId, request: { pattern: pattern(), regex: regex(), matchCase: matchCase(), includeThinking },
    } : undefined)
  }))
  createEffect(on(() => deps.transcript().freshness()?.revision, reader.outputChanged, { defer: true }))

  function move(step: 1 | -1): void {
    batch(() => {
      const match = reader.move(step)
      if (match) setLanding({ id: ++landings, blockId: match.blockId, occurrence: match.occurrence })
    })
  }

  function open(initial?: string): void {
    batch(() => {
      if (initial !== undefined && initial.trim() !== "") setPattern(initial.trim())
      setOpen(true)
      setFocused(true)
    })
    editor.setSelection(0, pattern().length)
  }

  function close(): void {
    batch(() => {
      setOpen(false)
      setFocused(false)
      setLanding(undefined)
    })
  }

  /** The bar's keys while it holds focus; true when the bar took the key.
   *  Alt+R and Alt+C toggle the regular expression and match case. */
  function input(event: TextEntryKeyEvent): boolean {
    if (!isOpen() || !focused()) return false
    const name = event.name
    const handled = (): true => { event.preventDefault?.(); return true }
    if (name === "escape") { close(); return handled() }
    if (name === "return" || name === "enter" || name === "kpenter" || isLinefeedKey(event)) {
      if (offersRetry(reading())) setTries(value => value + 1)
      else move(event.shift ? -1 : 1)
      return handled()
    }
    if (name === "down") { move(1); return handled() }
    if (name === "up") { move(-1); return handled() }
    if (event.meta && name === "r") { setRegex((enabled) => !enabled); return handled() }
    if (event.meta && name === "c") { setMatchCase((enabled) => !enabled); return handled() }
    // Keys the field does not take, such as the find chord or paging, reach the shell's keymap.
    return editor.handleKey(event) !== "unhandled"
  }

  const status = (): string => {
    const find = compiled()
    if (find.kind === "empty") return ""
    if (find.kind === "bad-pattern") return "bad pattern"
    if (offersRetry(reading())) return "Find failed"
    const found = scan()
    if (found === undefined) return "…"
    const total = found.more ? `${TRANSCRIPT_FIND_LIMIT}+` : String(found.matches.length)
    const at = found.cursor
    // The count of the earlier search keeps its place until the new one is counted.
    if (found.earlier) return found.matches.length === 0 ? "…" : `${at === undefined ? total : `${at + 1}/${total}`} …`
    if (at !== undefined) return `${at + 1}/${total}`
    if (found.matches.length === 0) return "No matches"
    return found.matches.length === 1 ? "1 match" : `${total} matches`
  }

  return {
    isOpen,
    focused,
    regex,
    matchCase,
    matcher,
    landing,
    status,
    failure: (room: number) => readingFailure({ of: reading(), what: "matches", retryHotkey: "enter" }, room),
    /** Whether Next and Previous have matches of the current search to move through. */
    canMove: (): boolean => { const found = scan(); return found !== undefined && !found.earlier && found.matches.length > 0 },
    presentation: (): TextEditorPresentation => editor.presentation(),
    open,
    close,
    input,
    next: () => move(1),
    previous: () => move(-1),
    focus: () => setFocused(true),
    blur: () => setFocused(false),
    toggleRegex: () => setRegex((enabled) => !enabled),
    toggleMatchCase: () => setMatchCase((enabled) => !enabled),
    /** A paste while the bar holds focus goes into the pattern. */
    paste: (text: string): boolean => focused() && editor.handlePaste(text) !== "unhandled",
  }
}

export type FindBar = ReturnType<typeof createFindBar>
