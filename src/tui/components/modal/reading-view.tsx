/** @jsxImportSource @opentui/solid */

import { createContext, createMemo, createSignal, onCleanup, Show, useContext, type Accessor, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { arriving, firstReadFailure, firstReadWords, newerWords, newestAttempt, type Held, type Unanswered } from "../../../protocol/runtime/reading.js"
import { useTheme } from "../../context/theme.js"
import { displayWidth, truncateToWidth } from "../../terminal/text.js"
import { Button } from "../controls/button.js"

/** A reading that a frame's border speaks for. */
export interface FrameReading {
  readonly of: Held<unknown>
  /** What is read, which completes "Could not read". */
  readonly what: string
  /** The key that the owner routes to a new read after a failure. */
  readonly retryHotkey: string
}

/** The least columns that the words before a reason leave to a reason. In a narrower frame the reason stands alone. */
const LEAST_REASON_CELLS = 16
const ReadingMarks = createContext<(reading: Accessor<FrameReading | undefined>) => void>()

/** What one frame's border says of its readings, in words of at most `room()` columns. Each `ReadingView` of the body
 *  reports its reading while that has content. `own` is the reading behind a body that draws content without it, such as
 *  rows that also hold other values, so the border speaks for it whole and no notice moves the body. */
export function createReadingMarks(room: Accessor<number>, own: Accessor<FrameReading | undefined>) {
  const [marks, setMarks] = createSignal<readonly Accessor<FrameReading | undefined>[]>([own])
  // Solid compiles a prop such as `reading={held && {...}}` to give false without a reading, whatever its type says.
  const readings = () => marks().flatMap((mark) => mark() || [])
  const says = (kind: Unanswered["kind"]) => readings().some(({ of }) => newestAttempt(of)?.kind === kind)
  const add = (mark: Accessor<FrameReading | undefined>): void => {
    setMarks((held) => [...held, mark])
    onCleanup(() => setMarks((held) => held.filter((entry) => entry !== mark)))
  }
  const failure = createMemo(() => {
    for (const reading of readings()) {
      const words = readingFailure(reading, room())
      if (words !== undefined) return words
    }
    return undefined
  })
  const words = createMemo(() => failure() ?? newerWords(says("reading") ? "reading" : says("delayed") ? "delayed" : undefined, "..."))
  return {
    words,
    Provider: (props: { readonly children: JSX.Element }) => <ReadingMarks.Provider value={add}>{props.children}</ReadingMarks.Provider>,
  }
}

/** What a border says of a reading whose newest read failed, in at most `room` columns, or undefined when it did not
 *  fail. It gives the reason and the key that reads again, and only the reason gives way in a narrow frame. */
export function readingFailure({ of, what, retryHotkey }: FrameReading, room: number): string | undefined {
  const newest = newestAttempt(of)
  if (newest?.kind !== "failed") return undefined
  return failureWords(of.kind === "ready" ? "Not updated: " : `Could not read ${what}: `, errorMessage(newest.cause), retryHotkey, room)
}

function failureWords(lead: string, cause: string, hotkey: string, room: number): string {
  const reason = cause.replace(/\s+/g, " ").trim()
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
  useContext(ReadingMarks)?.(createMemo(() => props.of.kind === "ready" ? { of: props.of, what: props.what, retryHotkey: props.retry.hotkey } : undefined))
  const failure = createMemo(() => props.of.kind === "failed" ? firstReadFailure(props.what, props.of.cause) : undefined)
  const ready = createMemo(() => props.of.kind === "ready" ? props.of : undefined)
  const loading = () => props.of.kind === "reading" || props.of.kind === "delayed"
  return <>
    <Show when={failure()}>{(message) => <>
      <text fg={theme.error} wrapMode="word">{message()}</text>
      <Button label="Retry" hotkey={props.retry.hotkey} onPress={() => props.retry.run()} />
    </>}</Show>
    <Show when={loading()}><text fg={theme.textMuted}>{firstReadWords(`Loading ${props.what}`, "...")}</text></Show>
    <Show when={props.of.kind === "idle"}>{props.idle}</Show>
    <Show when={ready()}>{(held) => props.children(() => held().value)}</Show>
  </>
}

/** Draws a module view that the client follows. Its cursor reads again by itself, so there is nothing to retry. */
export function ModuleView<View>(props: { readonly of: View | null | undefined; readonly what: string; readonly children: (view: Accessor<View>) => JSX.Element }): JSX.Element {
  return <ReadingView of={arriving(props.of ?? undefined)} what={props.what} retry={{ hotkey: "", run: () => {} }}>{props.children}</ReadingView>
}
