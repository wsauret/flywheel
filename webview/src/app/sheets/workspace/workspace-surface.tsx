import { Show, type JSX } from "solid-js"

import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import type { WorkspacePlace } from "../../screens/workspace-navigation.js"
import { Sheet } from "../sheet.js"
import "../../../styles/workspace-panel.css"

/** One frame for both forms of a workspace destination, so a change of the page's width moves the frame and rebuilds
 *  nothing in it (PI-INTERACTION-062). */
export function WorkspaceSurface(props: {
  readonly title: string
  /** Without a place it is an ordinary sheet. */
  readonly place: WorkspacePlace | undefined
  readonly onClose: () => void
  readonly tools?: JSX.Element
  readonly children: JSX.Element
  /** Stands in the header in place of the title, which then only names the surface. */
  readonly heading?: JSX.Element
  /** The page of the surface that shows. Each page keeps its scroll place. */
  readonly page?: string
  /** `Sheet`'s `pane`. */
  readonly pane?: boolean
  /** `Sheet`'s `subject`. */
  readonly subject?: string | undefined
}) {
  return (
    <Sheet title={props.title} fill docked={props.place?.docked} suspended={props.place?.covered} takesFocus={props.place?.takesFocus} pane={props.pane} subject={props.subject} onClose={props.place?.onClose ?? props.onClose} heading={props.heading} place={props.page} tools={<>
      <Show when={props.place?.onBack}>{(back) => <button class="ghost-text" onClick={() => back()()}>Back to {KERNEL_COMMAND_NAMES.settings}</button>}</Show>
      {props.tools}
    </>}>{props.children}</Sheet>
  )
}
