/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { createSignal, For, Show } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { RuntimeAuthProfileDeletionPreview } from "../../../protocol/auth/auth-profile-selection-protocol-types.js"
import { currentOf, type Held } from "../../../protocol/runtime/reading.js"
import { MODAL_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { useModalContentWidth } from "../../components/modal/modal-frame.js"
import type { FrameReading } from "../../components/modal/reading-view.js"
import { READING_RETRY_HOTKEY } from "../../components/modal/reading-retry.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { useTheme } from "../../context/theme.js"
import { useWrappedLineCount } from "../../terminal/text.js"

/** The question before a profile is deleted, as Settings and Authentication draw it. */
export interface ProfileDeletionQuestion {
  readonly displayName: string
  /** The names of the other profiles when the question was asked. They tell which answer the preview will give, so its
   *  rows are there before it is read. */
  readonly others: readonly string[]
  /** Where the sessions of the profile move. */
  readonly preview: Held<RuntimeAuthProfileDeletionPreview>
  /** The profile that the person chose to receive the sessions, when the preview asks for one. */
  readonly successorId: string | undefined
  readonly choice: "cancel" | "confirm"
  readonly deleting: boolean
  /** Why the last deletion failed. */
  readonly error: string | undefined
}

/** The rows of the question outside its list of successors and its two texts that wrap. */
const QUESTION_ROWS = 5
/** The lines that a reason always has. The runtime's own reasons fit in them. */
const REASON_LINES = 2
const FRESH_DEFAULT = "A fresh Default will be created. Sessions will move to it. "
const movesTo = (displayName: string): string => `Sessions will move to ${displayName}. `

/** The reading that the frame around the question speaks for. */
export function profileDeletionReading(question: ProfileDeletionQuestion): FrameReading {
  return { of: question.preview, what: "the deletion preview", retryHotkey: READING_RETRY_HOTKEY }
}

/** The successor that a confirmed deletion names: null for a fresh Default, and undefined while the question cannot be
 *  confirmed, because the preview is not read or the person has to choose. */
export function profileSuccessor({ preview, successorId }: Pick<ProfileDeletionQuestion, "preview" | "successorId">): string | null | undefined {
  const value = currentOf(preview)?.value
  switch (value?.kind) {
    case undefined: return undefined
    case "fresh-default": return null
    case "automatic": return value.successor.id
    case "choose": return value.candidates.some(({ id }) => id === successorId) ? successorId : undefined
  }
}

/** Every part keeps its place while the preview is read, and while the deletion runs or fails. The frame says which, and
 *  the question gives the reason of a failure whole. */
export function ProfileDeletionQuestionView(props: { readonly question: ProfileDeletionQuestion; readonly maxHeight: number }) {
  const { theme } = useTheme()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const preview = () => currentOf(props.question.preview)?.value
  const candidates = () => { const value = preview(); return value?.kind === "choose" ? value.candidates : [] }
  const cursor = () => candidates().findIndex(({ id }) => id === props.question.successorId)
  const width = useModalContentWidth()
  const wrappedLines = useWrappedLineCount()
  const destination = () => {
    const value = preview()
    return value?.kind === "automatic" ? movesTo(value.successor.displayName) : value?.kind === "fresh-default" ? FRESH_DEFAULT : ""
  }
  /** The destination that the other profiles let expect: a fresh Default, the only other one, or the person's choice. */
  const expectedDestination = () => {
    const [only, ...more] = props.question.others
    return only === undefined ? FRESH_DEFAULT : more.length === 0 ? movesTo(only) : ""
  }
  const asks = (to: string) => `Delete ${props.question.displayName}? ${to}Credentials and profile settings will be removed.`
  const askedLines = () => Math.max(wrappedLines(asks(destination()), width()), wrappedLines(asks(expectedDestination()), width()))
  const reason = () => { const { error, preview: held } = props.question; return error ?? (held.kind === "failed" ? errorMessage(held.cause) : " ") }
  const reasonLines = () => Math.max(REASON_LINES, wrappedLines(reason(), width()))
  /** The rows of the successors, which are there from the first frame when the person has to choose one. */
  const successors = () => Math.max(candidates().length, props.question.others.length > 1 ? props.question.others.length : 0)
  const height = () => Math.min(successors(), Math.max(1, props.maxHeight - QUESTION_ROWS - askedLines() - reasonLines()))
  const retries = () => props.question.preview.kind === "failed"
  const disabled = () => !retries() && profileSuccessor(props.question) === undefined
  const color = (choice: ProfileDeletionQuestion["choice"], waits: boolean) => waits || props.question.deleting ? theme.textMuted : props.question.choice === choice ? theme.primary : theme.text
  const marker = (choice: ProfileDeletionQuestion["choice"]) => props.question.choice === choice ? "> " : "  "
  useKeyedListScroll({ scrollbox: scroll, keys: () => candidates().map(({ id }) => id), cursor, anchor: cursor, height })
  return (
    <box flexDirection="column" gap={1}>
      <text height={askedLines()} fg={theme.text} wrapMode="word">{asks(destination())}</text>
      <Show when={successors() > 0}>
        <text fg={theme.textMuted}>{candidates().length > 0 ? "Move sessions to (required, Up/Down to choose)" : " "}</text>
        <scrollbox ref={setScroll} height={height()} scrollbarOptions={{ visible: false }}>
          <For each={candidates()}>{(candidate) => <text fg={candidate.id === props.question.successorId ? theme.primary : theme.text} wrapMode="none" overflow="hidden">{candidate.id === props.question.successorId ? "> " : "  "}{candidate.displayName}</text>}</For>
        </scrollbox>
      </Show>
      <text height={reasonLines()} fg={theme.error} wrapMode="word">{reason()}</text>
      <box flexDirection="row" gap={2}>
        <text fg={color("cancel", false)}>{marker("cancel")}Cancel</text>
        <text fg={color("confirm", disabled())}>{marker("confirm")}{retries() ? "Retry" : "Delete"}{disabled() ? " (disabled)" : ""}</text>
      </box>
      <ModalFooter rows={[MODAL_CONTROL_COPY.profileDeletion]} align="left" />
    </box>
  )
}
