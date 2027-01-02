import type { Accessor, Component, JSX } from "solid-js"
import type { RuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import type { FrontendOutputBlock } from "../../src/protocol/runtime/app-service-types.js"
import type { Held } from "../../src/protocol/runtime/reading.js"
import type { ClientViewState } from "./client/session/view-state.js"
import type { ClientActions } from "./client/actions.js"
import type { SessionView } from "./client/session/session-state.js"
import type { BlockProps } from "./app/transcript/blocks/blocks.js"
import type { ClientCommand } from "../../src/protocol/client/host/host-contract.js"
import type { ClientContextValue } from "./app/client-context.js"
import type { HeaderPlace } from "./app/toolbar/header-place.js"
import type { CardAction } from "./app/work/card-action-header.js"
import type { BackgroundWorkRow, BackgroundWorkTarget } from "../../src/protocol/session/background-index-protocol-types.js"

/** Module presentation composes around the resident ordinary conversation. */
export interface WebModuleClientHost {
  readonly state: Accessor<ClientViewState>
  readonly connection: RuntimeConnection
  readonly actions: ClientActions
  readonly session: SessionView
  /** Selects a session. `link` names the session whose view it is opened from. */
  readonly selectSession: ClientActions["selectSession"]
  readonly report: (severity: "info" | "warning", message: string) => void
  /** Asks the person a yes-or-no question before something irreversible. */
  readonly confirm: ClientContextValue["confirm"]
  /** Shows `sheet` where the client's sheets mount, in place of any other
   *  sheet, until `closeSheet` or another sheet replaces it. */
  readonly openSheet: (sheet: Component) => void
  readonly closeSheet: () => void
}

export interface ConversationInput {
  readonly placeholder: string
  readonly wordsOnly: boolean
  readonly hidden: boolean
  /** Whether the runtime has not said yet that the shown agent takes a message.
   *  The box stays editable, and nothing in it acts. */
  readonly waiting?: boolean
  /** Whether a runner holds the shown agent, so its status arrives if it is
   *  still unread. False for an agent that the runtime has no status for. */
  readonly statusDue?: boolean
  /** The reading that names the shown agent. Above the box, also a hidden one,
   *  the composer says why that reading was not updated, with Retry. */
  readonly source?: { readonly reading: Held<unknown>; readonly retry: () => void }
  /** Whether `sessionId`, the shown session or the one that the view just moved
   *  on from, completed and reads no more input, so its unsent draft goes to the
   *  chat that the view returns to. Absent when the module completes no session. */
  readonly finished?: (sessionId: string) => boolean
  /** Whether `next` is a newer run of the agent of `left`, which takes over
   *  the unsent draft. */
  readonly continues?: (left: string, next: string) => boolean
}

export interface WebModuleClient {
  readonly provide: (children: () => JSX.Element) => JSX.Element
  readonly header: () => JSX.Element
  /** What the session header of a narrow pane shows for the module's open
   *  place, or undefined while the module has none open. */
  readonly headerPlace?: Accessor<HeaderPlace | undefined>
  readonly surface: () => JSX.Element
  readonly coversConversation: Accessor<boolean>
  readonly input: Accessor<ConversationInput | undefined>
  readonly openUri: (uri: string) => boolean
  readonly openTarget?: (target: BackgroundWorkTarget) => boolean
  /** What the runtime admits on the work that `row` of the agents list names,
   *  except Cancel, which the row carries itself. It reads only while `wanted`.
   *  Undefined until that is read, and for a row of another owner. */
  readonly rowActions?: (row: Accessor<BackgroundWorkRow>, wanted: Accessor<boolean>) => Accessor<readonly CardAction[] | undefined>
  readonly move: (direction: 1 | -1) => boolean
  readonly back: () => boolean
  /** Shows `sessionId`'s own conversation where a module place covers it,
   *  such as a full-size workflow card over the chat that launched the run,
   *  before the page brings a question, a message or a card of that session into view. */
  readonly reveal?: (sessionId: string) => void
  readonly command?: (command: ClientCommand) => boolean
  readonly initialMessageLabel?: (block: Extract<FrontendOutputBlock, { kind: "userMessage" }>) => string | undefined
  /** Draws what follows the transcript's last row and scrolls with it, such as
   *  why a workflow agent failed. */
  readonly transcriptEnd?: () => JSX.Element
  readonly block?: {
    readonly matches: (block: FrontendOutputBlock) => boolean
    readonly render: (props: BlockProps) => JSX.Element
  }
}
