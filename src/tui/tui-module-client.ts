import type { ChildCancelOptions } from "../protocol/client/work/session-controls.js"
import type { JSX } from "solid-js"
import type { LaunchModalRoute } from "../infra/update/distribution/launch-state.js"
import type { AgentGroupBlock } from "../infra/substrate/events/output-blocks.js"
import type { TranscriptChange } from "../protocol/client/chat/transcript/transcript-store.js"
import type { RuntimeClient, SessionRow } from "../protocol/runtime/app-service-types.js"
import type { ChildSessionViewerProps, ViewerComposerHost } from "./child-viewer/child-session-viewer.js"
import type { ChildPlaces } from "./child-viewer/create-child-viewer-opener.js"
import type { ViewerContext } from "./components/modal-stack.js"
import type { ModuleDomainIntakes } from "./hooks/state/domains/create-module-domain-intakes.js"
import type { ShellServices, ShellSignals } from "./hooks/state/shell-state.js"
import type { AgentGroupBlockProps } from "./transcript/output-blocks/agents/agent-group-block.js"
import type { BackgroundWorkTarget } from "../protocol/session/background-index-protocol-types.js"
import type { WorkflowModelsTarget } from "./hooks/overlays/modals/model/use-model-modal.js"
/** The shell lends modules its ordinary child-body and navigation capabilities. */
export interface TuiModuleClientHost {
  readonly domains: ModuleDomainIntakes
  readonly client: Pick<RuntimeClient, "query" | "dispatch">
  readonly hydration: ShellServices["hydration"]
  /** Calls `listener` with each change of a transcript that this terminal
   *  holds, hidden ones included, until the returned release runs. */
  readonly onTranscriptChange: (listener: (sessionId: string, change: TranscriptChange) => void) => () => void
  readonly roleView: ShellSignals["roleView"]
  readonly ensureRoleViews: ShellSignals["ensureRoleViews"]
  readonly viewerLayer: ViewerContext
  readonly viewer: (sessionId: string) => Omit<ChildSessionViewerProps, "sessionId" | "input" | "onClose" | "showToast" | "active" | "focused">
  /** The session whose transcript the person sees: the agent view in front, or
   *  the chat. A view that opens now returns to it. */
  readonly sessionInView: () => string | undefined
  readonly placeInFront: ChildPlaces["placeInFront"]
  readonly draftReturn: ChildPlaces["draftReturn"]
  readonly title: (sessionId: string) => string | undefined
  /** Goes to a session over the chat that owns it, for a run that is opened
   *  from outside a view. */
  readonly navigateSession: (sessionId: string) => Promise<void>
  readonly showToast: ChildSessionViewerProps["showToast"]
  /** Asks the person to confirm the Cancel of the child that `name` names. */
  readonly confirmCancel: (name: string, options?: ChildCancelOptions) => Promise<boolean>
  /** Routes slash text typed in an agent view, as the chat composer does. */
  readonly dispatchCommand: (text: string) => Promise<boolean>
  /** What an agent view's composer shares with the chat composer. */
  readonly composer: ViewerComposerHost
  /** Opens the model settings of a workflow run over the screen. */
  readonly openWorkflowModels: (target: WorkflowModelsTarget) => Promise<void>
}
export interface TuiModuleClient {
  readonly provide: (children: () => JSX.Element) => JSX.Element
  /** Follows a link over the view in front. */
  readonly openUri: (uri: string) => Promise<boolean>
  /** Goes to a background target over the chat that started it. */
  readonly openTarget?: (target: BackgroundWorkTarget) => Promise<boolean>
  /** Opens a child session that the module shows, over the view in front. */
  readonly openSession: (session: Pick<SessionRow, "id" | "kind">) => Promise<boolean>
  /** Opens the view of a saved route over the view in front. */
  readonly restore: (route: LaunchModalRoute) => Promise<boolean>
  readonly activity?: { readonly matches: (block: AgentGroupBlock) => boolean; readonly render: (props: AgentGroupBlockProps) => JSX.Element }
}
