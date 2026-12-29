/** @jsxImportSource @opentui/solid */

import { createContext, createMemo, createSignal, onCleanup, Show, useContext, type Accessor, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { newerOf, type Held, type Unanswered } from "../../../protocol/client/runtime/reading/reading.js"
import { useTheme } from "../../context/theme.js"
import { displayWidth, truncateToWidth } from "../../terminal/text.js"
import { Button } from "../controls/button.js"

/** What one reading says beside its content, with the key that reads it again after a failure. */
interface Mark {
  readonly newer: Accessor<Unanswered | undefined>
  readonly retryHotkey: Accessor<string>
}
/** The least columns that the words "Not updated" leave to a reason. In a narrower frame the reason stands alone. */
const LEAST_REASON_CELLS = 16
const ReadingMarks = createContext<(mark: Mark) => void>()

/** What the readings inside one frame say beside their content, in words of at most `room()` columns, which the frame's
 *  border shows. A failure gives its reason and its key, and only the reason gives way in a narrow frame. */
export function createReadingMarks(room: Accessor<number>) {
  const [marks, setMarks] = createSignal<readonly Mark[]>([])
  const says = (kind: Unanswered["kind"]) => marks().some((mark) => mark.newer()?.kind === kind)
  const add = (mark: Mark): void => {
    setMarks((all) => [...all, mark])
    onCleanup(() => setMarks((all) => all.filter((entry) => entry !== mark)))
  }
  const failure = createMemo(() => {
    for (const mark of marks()) {
      const newer = mark.newer()
      if (newer?.kind === "failed") return failureWords(errorMessage(newer.cause), mark.retryHotkey(), room())
    }
    return undefined
  })
  const words = createMemo(() => failure() ?? (says("reading") ? "Updating..." : says("delayed") ? "Update delayed" : undefined))
  return {
    words,
    Provider: (props: { readonly children: JSX.Element }) => <ReadingMarks.Provider value={add}>{props.children}</ReadingMarks.Provider>,
  }
}

function failureWords(cause: string, hotkey: string, room: number): string {
  const reason = cause.replace(/\s+/g, " ").trim()
  const lead = "Not updated: "
  const retry = ` · ${hotkey} retry`
  const reasonRoom = room - displayWidth(retry)
  const named = displayWidth(lead) + Math.min(displayWidth(reason), LEAST_REASON_CELLS) <= reasonRoom
  return truncateToWidth(named ? `${lead}${reason}` : reason, reasonRoom) + retry
}

interface ReadingRetry {
  /** The key that the owner routes to `run`. */
  readonly hotkey: string
  readonly run: () => void
}

/** The part of a reading that a surface shows beside content of its own, such as rows that also hold other values: the
 *  mark in the frame's border while a newer value is on its way or could not be read, and the reason with Retry when there is no value. */
export function ReadingNotice(props: {
  readonly of: Held<unknown>
  /** What is read, which completes "Could not read". */
  readonly what: string
  readonly retry: ReadingRetry
}): JSX.Element {
  const { theme } = useTheme()
  useContext(ReadingMarks)?.({ newer: () => newerOf(props.of), retryHotkey: () => props.retry.hotkey })
  const failure = createMemo(() => props.of.kind === "failed" ? errorMessage(props.of.cause) : undefined)
  return <Show when={failure()}>{(message) => <>
    <text fg={theme.error} wrapMode="word">{`Could not read ${props.what}: ${message()}`}</text>
    <Button label="Retry" hotkey={props.retry.hotkey} onPress={() => props.retry.run()} />
  </>}</Show>
}

/** Draws one reading inside a `ModalFrame`. It alone decides between the content, the words of a first read, and the
 *  reason why a first read failed. Content stays mounted while the reading has a value, also another scope's, and the
 *  frame's border says that a newer one is on its way, or why it did not arrive (PI-INTERACTION-298). */
export function ReadingView<Value>(props: {
  readonly of: Held<Value>
  /** What is read, which completes "Loading" and "Could not read". */
  readonly what: string
  /** Shown while nothing is chosen. */
  readonly idle?: JSX.Element
  readonly retry: ReadingRetry
  readonly children: (value: Accessor<Value>) => JSX.Element
}): JSX.Element {
  const { theme } = useTheme()
  const ready = createMemo(() => props.of.kind === "ready" ? props.of : undefined)
  const loading = () => props.of.kind === "reading" || props.of.kind === "delayed"
  return <>
    <ReadingNotice of={props.of} what={props.what} retry={props.retry} />
    <Show when={loading()}><text fg={theme.textMuted}>{`Loading ${props.what}...`}</text></Show>
    <Show when={props.of.kind === "idle"}>{props.idle}</Show>
    <Show when={ready()}>{(held) => props.children(() => held().value)}</Show>
  </>
}