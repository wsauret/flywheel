/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import type { JSX } from "solid-js"
import type { DrawnSessionList } from "./picker-types.js"
import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { addProjectLines, SessionPickerList, sessionListMinHeight } from "./session-picker-list.js"

/** The blank line above the search field, which then stands beside the tabs. */
const TOP_ROWS = 1
/** The share of a narrow terminal's lines that the list takes above the chat. */
const SHARE_ABOVE_CHAT = 0.58

/** The compact preview needs four lines for its frame and at least two for messages. */
const MIN_PREVIEW_ROWS = 6

/** The list takes the whole terminal when the remaining lines cannot show a preview. */
export function rowsAboveChat(list: DrawnSessionList, width: number, height: number): number {
  const result = list.sessionModalResult()
  const renaming = list.renameState() !== undefined
  const extra = result.capped || !!result.projectView || !!result.addView
  const least = TOP_ROWS + sessionListMinHeight(width, renaming, extra, addProjectLines(result, width, renaming))
  const rows = Math.max(least, Math.ceil(height * SHARE_ABOVE_CHAT))
  return height - rows < MIN_PREVIEW_ROWS ? height : rows
}

/** The Sessions list on its own surface. No line separates it from the chat:
 *  its shade does (PI-INTERACTION-282). */
export function SessionListColumn(props: {
  readonly list: DrawnSessionList
  readonly width: number
  readonly height: number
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
          frontRow={props.list.frontRow()}
          tabRows={props.list.tabRows()}
          now={props.list.pickerNow()}
          confirmDeleteRow={props.list.modalConfirmDelete()}
          deletingRows={props.list.deletingRows()}
          onRowClick={(index, mark) => {
            const row = props.list.sessionModalResult().rows[index]
            const kind = row?.kind
            const runs = kind === "offer" || kind === "retry" || kind === "more" || kind === "add" || mark !== undefined
              || (row?.kind === "session" && row.chat.question !== undefined)
            if (runs) props.list.activateRow(index, mark)
            else props.list.selectModalItem(index)
          }}
          onClose={props.list.closeSessionsModal}
          filterQuery={props.list.filterQuery()}
          inputPresentation={props.list.inputPresentation()}
          inputPlaceholder={props.list.sessionModalResult().addView ? ADD_PROJECT_COPY.placeholder(true) : props.list.sessionModalResult().projectView ? "Search this project" : "Search sessions"}
          renaming={props.list.renameState() !== undefined}
          renameField={props.list.renameState()?.field}
          renamePresentation={props.list.renamePresentation}
        />
      </box>
    </box>
  )
}
