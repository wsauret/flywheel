/** @jsxImportSource @opentui/solid */

import { onCleanup, Show, type Accessor } from "solid-js"
import type { ContextGaugeCopy } from "../../../protocol/client/chat/context-compaction.js"
import { useTerminalSize } from "../../context/terminal-size.js"
import { useTheme } from "../../context/theme.js"
import { Button } from "../controls/button.js"
import { ModalFrame } from "../modal/modal-frame.js"
import { useModal } from "../modal/modal.js"
import type { ModalHandle } from "../modal-stack.js"
import { HEADER_ROWS } from "./header-layout.js"

interface ContextPopupDeps {
  /** What the popup explains, or null while the context is unknown. */
  readonly copy: Accessor<ContextGaugeCopy | null>
  readonly compacting: Accessor<boolean>
  readonly onCompact: () => Promise<boolean>
}

interface ContextPopup {
  /** Opens the popup with its left edge at `left`, or further left where it does not fit. */
  readonly open: (left: number) => void
  readonly close: () => void
}

/** Explains the header's context reading under the header. Opening it never
 *  starts compaction (PI-INTERACTION-020). It closes with its owner. */
export function createContextPopup(deps: ContextPopupDeps): ContextPopup {
  const { theme } = useTheme()
  const dimensions = useTerminalSize()
  const modal = useModal()
  let handle: ModalHandle | undefined
  const close = (): void => { handle?.close() }
  const width = () => Math.min(56, dimensions().width - 2)
  const compact = () => {
    if (deps.compacting()) return
    close()
    void deps.onCompact()
  }
  onCleanup(close)
  return {
    close,
    open: (left) => {
      if (deps.copy() === null) return
      handle = modal.replace(() => (
        <ModalFrame title="Context" width={width()} onClose={close}>
          <Show when={deps.copy()}>{(copy) => <>
            <text fg={theme.text}>{copy().reading}</text>
            <text fg={theme.textMuted}>{copy().detail}</text>
          </>}</Show>
          <Show when={!deps.compacting()} fallback={<text fg={theme.textMuted}>Compacting…</text>}>
            <Button label="Compact now" hotkey="enter" onPress={compact} />
          </Show>
        </ModalFrame>
      ), {
        anchor: () => ({ left: Math.max(0, Math.min(left, dimensions().width - width() - 1)), top: HEADER_ROWS }),
        onKey: (event) => {
          if (event.name === "escape") close()
          else if (event.name === "return") compact()
          event.preventDefault?.()
        },
      })
    },
  }
}
