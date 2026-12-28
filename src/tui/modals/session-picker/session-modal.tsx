/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { computeResponsivePaneLayout } from "@tui/components/modal/modal-layout"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "@tui/components/modal/modal-frame"
import { MODAL_FRAME_WIDTHS } from "@tui/components/modal/modal-copy"
import { SessionPickerList, sessionListLines, sessionListMinHeight } from "./session-picker-list.js"
import { SessionPreviewPane } from "./session-preview-pane.js"
import { useSessionPreview, type SessionPreviewAppService, type SessionPreviewReader } from "./use-session-preview.js"
import type { SessionModalAction } from "../../hooks/overlays/modals/session/use-session-modal-types.js"
import type { PickerCorruptRow, SessionPickerResult } from "./picker-types.js"
import type { ChatMark } from "../../components/notices/chat-marks.js"
import type { StatusView } from "../../../protocol/session/status-protocol-types.js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { createMemo, Show, untrack, type Accessor, type JSX } from "solid-js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"
import type { SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import { TranscriptPlaceProvider } from "../../context/navigation.js"

interface SessionModalProps {
  result: SessionPickerResult
  cursor: number
  navigationRevision: number
  actions: readonly SessionModalAction[]
  appService: SessionPreviewAppService
  onClose: () => void
  onRowClick: (rowIndex: number) => void
  /** Brings the previewed session in front, then runs `open`, a card or a link of its preview. */
  onOpenFromPreview: (session: SessionCatalogRow, open: () => void) => void
  filterQuery: string
  inputPresentation: TextEditorPresentation
  inputPlaceholder: string
  renaming: boolean
  renameField?: "title" | "shortTitle"
  renamePresentation: (field: "title" | "shortTitle") => TextEditorPresentation
  foregroundId?: string
  statusView: (sessionId: string) => StatusView | undefined
  chatMark: (sessionId: string) => ChatMark | undefined
  now: number
  confirmDeleteSessionId?: string
  showThinking?: boolean
  diffColors?: Accessor<DiffColorMode>
}

const SESSION_MODAL_RESERVED_ROWS = 7
const SESSION_MODAL_MAX_HEIGHT = 64

export function SessionModal(props: SessionModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight, termWidth } = useModalDimensions(MODAL_FRAME_WIDTHS.session, { reservedRows: SESSION_MODAL_RESERVED_ROWS, maxHeight: SESSION_MODAL_MAX_HEIGHT })
  const contentWidth = createMemo(() => Math.max(0, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET))
  // A search keeps the lines of the whole list, so the panes hold still while the person types.
  const listLines = createMemo<number>((whole) =>
    props.filterQuery.trim() ? whole : Math.max(whole, sessionListLines(props.result.rows, contentWidth())), 0)
  const layout = createMemo(() => {
    const panes = computeResponsivePaneLayout(termWidth(), contentWidth(), listMaxHeight(), sessionListMinHeight(contentWidth(), props.renaming, props.result.capped, listLines()), 2)
    // Keep at least five lines of transcript below a reading, or give the list the whole pane.
    return panes.mode === "stacked" && (panes.previewHeight < 6 || !props.result.rows.length)
      ? { ...panes, listHeight: listMaxHeight(), previewHeight: 0 }
      : panes
  })
  const selectedSession = createMemo(() => {
    const row = props.result.rows[props.cursor]
    return row?.kind === "session" || row?.kind === "found" ? row.session : undefined
  })
  const selectedCorrupt = createMemo(() => {
    const row = props.result.rows[props.cursor]
    return row?.kind === "corrupt" ? row : undefined
  })
  // Wait for room before the first read. Keep an existing reader when a resize hides it.
  const previewId = createMemo<string | undefined>((previous) => {
    const id = selectedSession()?.id
    return layout().previewHeight > 0 || id === previous ? id : undefined
  })
  let reader: SessionPreviewReader | undefined
  const preview = useSessionPreview(
    previewId,
    () => layout().previewHeight,
    untrack(() => props.appService),
    undefined,
    () => reader,
  )

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.sessions} width={modalWidth()} onClose={() => props.onClose()}>
      <box paddingTop={1} flexDirection={layout().mode === "split" ? "row" : "column"} gap={layout().mode === "split" ? layout().gap : 0}>
        <box width={layout().listWidth} flexDirection="column">
          <SessionPickerList
            result={props.result}
            cursor={props.cursor}
            navigationRevision={props.navigationRevision}
            actions={props.actions}
            theme={theme}
            height={layout().listHeight}
            rowWidth={Math.max(0, layout().listWidth)}
            foregroundId={props.foregroundId}
            statusView={props.statusView}
            chatMark={props.chatMark}
            now={props.now}
            confirmDeleteSessionId={props.confirmDeleteSessionId}
            onRowClick={props.onRowClick}
            filterQuery={props.filterQuery}
            inputPresentation={props.inputPresentation}
            inputPlaceholder={props.inputPlaceholder}
            renaming={props.renaming}
            renameField={props.renameField}
            renamePresentation={props.renamePresentation}
          />
        </box>
        <box visible={layout().previewHeight > 0} flexDirection="column" width={layout().previewWidth}>
          <Show when={layout().mode === "stacked"}>
            <text fg={theme.borderSubtle} wrapMode="none">{"─".repeat(layout().previewWidth)}</text>
          </Show>
          <Show
            when={selectedCorrupt()}
            fallback={
              <TranscriptPlaceProvider value={(open) => { const session = selectedSession(); if (session) props.onOpenFromPreview(session, open) }}>
                <SessionPreviewPane
                  session={previewId() ? selectedSession() : undefined}
                  preview={preview()}
                  width={layout().previewWidth}
                  height={layout().previewHeight}
                  onReader={(value) => { reader = value }}
                  showThinking={props.showThinking}
                  diffColors={props.diffColors}
                />
              </TranscriptPlaceProvider>
            }
          >
            {(row) => <CorruptSessionPane row={row()} width={layout().previewWidth} height={layout().previewHeight} />}
          </Show>
        </box>
      </box>
    </ModalFrame>
  )
}

/** Preview for session metadata that cannot be read. */
function CorruptSessionPane(props: { row: PickerCorruptRow; width: number; height: number }): JSX.Element {
  const { theme } = useTheme()
  return (
    <box
      width={props.width}
      height={props.height}
      flexDirection="column"
    >
      <text fg={theme.error} overflow="hidden" wrapMode="none">Unreadable Session</text>
      <text fg={theme.textMuted} overflow="hidden" wrapMode="none">{props.row.sessionId}</text>
      <box paddingTop={1}>
        <text fg={theme.textMuted} wrapMode="word">{`This session's saved data can't be read: ${props.row.reason}`}</text>
      </box>
      <box paddingTop={1}>
        <text fg={theme.text} wrapMode="word">Press ctrl+d twice to delete this unreadable session.</text>
      </box>
    </box>
  )
}
