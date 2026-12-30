/** @jsxImportSource @opentui/solid */

import { createContext, createMemo, createSignal, onCleanup, Show, useContext, type Accessor, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { newerOf, type Held, type Unanswered } from "../../../protocol/client/reading.js"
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

/** What the border says of one reading, with the key that reads it again after a failure. */
interface Mark {
  readonly says: Accessor<Unanswered | undefined>
  /** The words before the reason of a failure. */
  readonly lead: Accessor<string>
  readonly retryHotkey: Accessor<string>
}
/** The least columns that the words before a reason leave to a reason. In a narrower frame the reason stands alone. */
const LEAST_REASON_CELLS = 16
const NOT_UPDATED = "Not updated: "
const ReadingMarks = createContext<(mark: Mark) => void>()

/** What one frame's border says of its readings, in words of at most `room()` columns. Each `ReadingView` of the body
 *  reports what stands beside its content. `own` is the reading behind a body that draws content without it, such as rows
 *  that also hold other values, so the border speaks for it whole and no notice moves the body. A failure gives its reason
 *  and its key, and only the reason gives way in a narrow frame. */
export function createReadingMarks(room: Accessor<number>, own: Accessor<FrameReading | undefined>) {
  const [marks, setMarks] = createSignal<readonly Mark[]>([])
  const ownMark: Mark = {
    says: () => { const held = own()?.of; return held === undefined || held.kind === "idle" ? undefined : held.kind === "ready" ? held.newer : held },
    lead: () => own()?.of.kind === "ready" ? NOT_UPDATED : `Could not read ${own()?.what}: `,
    retryHotkey: () => own()?.retryHotkey ?? "",
  }
  const all = () => [ownMark, ...marks()]
  const says = (kind: Unanswered["kind"]) => all().some((mark) => mark.says()?.kind === kind)
  const add = (mark: Mark): void => {
    setMarks((held) => [...held, mark])
    onCleanup(() => setMarks((held) => held.filter((entry) => entry !== mark)))
  }
  const failure = createMemo(() => {
    for (const mark of all()) {
      const said = mark.says()
      if (said?.kind === "failed") return failureWords(mark.lead(), errorMessage(said.cause), mark.retryHotkey(), room())
    }
    return undefined
  })
  const words = createMemo(() => failure() ?? (says("reading") ? "Updating..." : says("delayed") ? "Update delayed" : undefined))
  return {
    words,
    Provider: (props: { readonly children: JSX.Element }) => <ReadingMarks.Provider value={add}>{props.children}</ReadingMarks.Provider>,
  }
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
  useContext(ReadingMarks)?.({ says: () => newerOf(props.of), lead: () => NOT_UPDATED, retryHotkey: () => props.retry.hotkey })
  const failure = createMemo(() => props.of.kind === "failed" ? errorMessage(props.of.cause) : undefined)
  const ready = createMemo(() => props.of.kind === "ready" ? props.of : undefined)
  const loading = () => props.of.kind === "reading" || props.of.kind === "delayed"
  return <>
    <Show when={failure()}>{(message) => <>
      <text fg={theme.error} wrapMode="word">{`Could not read ${props.what}: ${message()}`}</text>
      <Button label="Retry" hotkey={props.retry.hotkey} onPress={() => props.retry.run()} />
    </>}</Show>
    <Show when={loading()}><text fg={theme.textMuted}>{`Loading ${props.what}...`}</text></Show>
    <Show when={props.of.kind === "idle"}>{props.idle}</Show>
    <Show when={ready()}>{(held) => props.children(() => held().value)}</Show>
  </>
}