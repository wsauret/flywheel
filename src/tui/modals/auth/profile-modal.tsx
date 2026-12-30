/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { Show } from "solid-js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import type { ProfileModalResult } from "./profile-modal-types.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "../../components/modal/modal-frame.js"
import { READING_RETRY_HOTKEY } from "@tui/components/modal/reading-retry"
import type { Held } from "../../../protocol/runtime/reading.js"
import { useWrappedLineCount } from "../../terminal/text.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"

interface ProfileModalProps {
  result: ProfileModalResult
  cursor: number
  current: string | undefined
  /** The auth behind the rows. The frame's border says that it is read, or why it failed with the key that retries. */
  auth?: Held<unknown>
  onClose: () => void
  onRowClick: (rowIndex: number) => void
}

export function ProfileModal(props: ProfileModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.profile, { footerRows: () => MODAL_CONTROL_COPY.profile })
  const lines = useWrappedLineCount()
  const targetHeight = (label: string) => {
    const width = modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
    const height = lines(label, width) + (props.result.warning ? lines(props.result.warning, width) : 0)
    return Math.max(1, Math.min(height, listMaxHeight() - props.result.rows.length))
  }

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.profile} width={modalWidth()} reading={props.auth && { of: props.auth, what: "profiles", retryHotkey: READING_RETRY_HOTKEY }} onClose={() => props.onClose()}>
      <box height={1} />
      <Show when={props.result.scopeFor && `Use ${props.result.scopeFor} for:`}>
        {(label) => (
          <scrollbox height={targetHeight(label())} scrollbarOptions={{ visible: false }}>
            <text fg={theme.text}>{label()}</text>
            <Show when={props.result.warning}>{(warning) => <text fg={theme.warning}>{warning()}</text>}</Show>
          </scrollbox>
        )}
      </Show>
      <ModalSelect
        result={props.result}
        cursor={props.cursor}
        current={props.current}
        theme={theme}
        listMaxHeight={props.result.scopeFor ? props.result.rows.length : listMaxHeight()}
        onRowClick={props.onRowClick}
        footerRows={MODAL_CONTROL_COPY.profile}
      />
    </ModalFrame>
  )
}
