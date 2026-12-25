/** @jsxImportSource @opentui/solid */

import { createEffect, Index, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { SHOW_CONTEXT_CONTENTS_LABEL, type ContextGaugeCopy } from "../../../protocol/client/chat/context-compaction.js"
import type { TotalValueCopy } from "../../../protocol/client/session/header/session-readings.js"
import { useTerminalSize } from "../../context/terminal-size.js"
import { useTheme } from "../../context/theme.js"
import { Button } from "../controls/button.js"
import { ModalFrame, useModalContentWidth } from "../modal/modal-frame.js"
import { useModal } from "../modal/modal.js"
import type { ModalHandle } from "../modal-stack.js"
import { displayWidth } from "../../terminal/text.js"
import { HEADER_ROWS } from "./header-layout.js"

/** The least columns between a label and its amount. */
const AMOUNT_GAP = 2

interface ExplanationCopy { readonly title: string }

/** What each key does, by the key's name. */
interface PopupKeys { readonly [key: string]: () => void }

/** What the popup of one header reading shows. */
interface ReadingExplanation<Copy extends ExplanationCopy> {
  /** Null while there is nothing to explain, which also closes an open popup. */
  readonly copy: Accessor<Copy | null>
  readonly body: (copy: Accessor<Copy>) => JSX.Element
  /** What each key does beside Escape, which closes the popup. */
  readonly keys?: PopupKeys
}

interface ReadingPopup {
  /** Opens the popup with its left edge at `left`, or further left where it does not fit. */
  readonly open: <Copy extends ExplanationCopy>(left: number, explanation: ReadingExplanation<Copy>) => void
  readonly close: () => void
}

/** The popup under the header that explains one reading at a time. It closes with its owner. */
export function createReadingPopup(): ReadingPopup {
  const dimensions = useTerminalSize()
  const modal = useModal()
  let handle: ModalHandle | undefined
  const close = (): void => { handle?.close() }
  const width = () => Math.min(56, dimensions().width - 2)
  onCleanup(close)
  return {
    close,
    open: (left, explanation) => {
      if (explanation.copy() === null) return
      handle = modal.replace(() => {
        createEffect(() => { if (explanation.copy() === null) close() })
        return (
          <Show when={explanation.copy()}>{(copy) => (
            <ModalFrame title={copy().title} width={width()} onClose={close}>{explanation.body(copy)}</ModalFrame>
          )}</Show>
        )
      }, {
        anchor: () => ({ left: Math.max(0, Math.min(left, dimensions().width - width() - 1)), top: HEADER_ROWS }),
        onKey: (event) => {
          if (event.name === "escape") close()
          else if (!event.ctrl && !event.meta) explanation.keys?.[event.name]?.()
          event.preventDefault?.()
        },
      })
    },
  }
}

/** Explains the context reading before it offers compaction and, with `onShowContents`, the view of what the chat sends. */
export function ContextExplanation(props: { readonly copy: ContextGaugeCopy; readonly compacting: boolean; readonly onCompact: () => void; readonly onShowContents: (() => void) | undefined }) {
  const { theme } = useTheme()
  return <>
    <text fg={theme.text}>{props.copy.reading}</text>
    <text fg={theme.textMuted}>{props.copy.detail}</text>
    <box flexDirection="row" flexShrink={0} gap={1} flexWrap="wrap">
      <Show when={!props.compacting} fallback={<text flexShrink={0} fg={theme.textMuted}>Compacting…</text>}>
        <Button label="Compact now" hotkey="enter" onPress={() => props.onCompact()} />
      </Show>
      <Show when={props.onShowContents}>{(show) => <Button label={SHOW_CONTEXT_CONTENTS_LABEL} hotkey="s" onPress={() => show()()} />}</Show>
    </box>
  </>
}

/** Shows the amounts that the total value reading adds (PI-INTERACTION-129). */
export function TotalValueBreakdown(props: { readonly copy: TotalValueCopy }) {
  const { theme } = useTheme()
  const contentWidth = useModalContentWidth()
  // A definite width, because the layout does not grow a row for a label that
  // wraps inside a box that takes its width from its content.
  const columns = () => Math.min(contentWidth(), Math.max(...props.copy.amounts.map(({ label, amount }) => displayWidth(label) + AMOUNT_GAP + displayWidth(amount))))
  return <>
    <box flexDirection="column" width={columns()}>
      <Index each={props.copy.amounts}>{(row) => (
        <box flexDirection="row" justifyContent="space-between" gap={AMOUNT_GAP}>
          <text fg={theme.text} flexShrink={1}>{row().label}</text>
          <text fg={theme.text} flexShrink={0}>{row().amount}</text>
        </box>
      )}</Index>
    </box>
    <box flexDirection="column" paddingTop={1}>
      <Index each={props.copy.notes}>{(note) => <text fg={theme.textMuted}>{note()}</text>}</Index>
    </box>
  </>
}
