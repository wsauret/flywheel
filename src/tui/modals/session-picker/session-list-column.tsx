/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import type { JSX } from "solid-js"
import type { DrawnSessionList } from "./picker-types.js"
import { SessionPickerList, sessionListMinHeight } from "./session-picker-list.js"

/** The blank line above the search field, which then stands beside the tabs. */
const TOP_ROWS = 1
/** The share of a narrow terminal's lines that the list takes above the chat. */
const SHARE_ABOVE_CHAT = 0.58

/** The compact preview needs four lines for its frame and at least two for messages. */
const MIN_PREVIEW_ROWS = 6

/** The list takes the whole terminal when the remaining lines cannot show a preview. */
export function rowsAboveChat(list: DrawnSessionList, width: number, height: number): number {
  const least = TOP_ROWS + sessionListMinHeight(width, list.renameState() !== undefined, list.sessionModalResult().capped || list.sessionModalResult().projectView !== undefined)
  const rows = Math.max(least, Math.ceil(height * SHARE_ABOVE_CHAT))
  return height - rows < MIN_PREVIEW_ROWS ? height : rows
}

/** The Sessions list on its own surface. No line separates it from the chat:
 *  its shade does (PI-INTERACTION-282). */
export function SessionListColumn(props: {
  readonly list: DrawnSessionList
  readonly width: number
  readonly height: number
  /** Whether a chat's facts stand beside its title when both fit, as in a list over the whole width. */
  readonly factsBeside: boolean
}): JSX.Element {
  const { theme } = useTheme()
  return (
    <box width={props.width} height={props.height} paddingTop={TOP_ROWS} backgroundColor={theme.backgroundDrawer}>
      <box flexGrow={1} flexDirection="column">
        <SessionPickerList
          result={props.list.sessionModalResult()}
          cursor={props.list.modalCursor()}
          navigationRevision={props.list.modalNavigationRevision()}
          actions={props.list.sessionModalActions()}
          newSession={props.list.newSession()}
          theme={theme}
          height={props.height - TOP_ROWS}
          rowWidth={props.width}
          factsBeside={props.factsBeside}
          frontRow={props.list.frontRow()}
          now={props.list.pickerNow()}
          confirmDeleteRow={props.list.modalConfirmDelete()}
          deletingRows={props.list.deletingRows()}
          onRowClick={(index, start) => {
            const row = props.list.sessionModalResult().rows[index]
            if (row?.kind === "more" || (row?.kind === "new" && start)) props.list.activateRow(row)
            else props.list.selectModalItem(index)
          }}
          onClose={props.list.closeSessionsModal}
          filterQuery={props.list.filterQuery()}
          inputPresentation={props.list.inputPresentation()}
          inputPlaceholder="Search"
          renaming={props.list.renameState() !== undefined}
          renameField={props.list.renameState()?.field}
          renamePresentation={props.list.renamePresentation}
        />
      </box>
    </box>
  )
}
