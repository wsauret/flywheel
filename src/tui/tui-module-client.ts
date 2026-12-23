import type { JSX } from "solid-js"
import type { LaunchModalRoute } from "../infra/update/distribution/launch-state.js"
import type { AgentGroupBlock } from "../infra/substrate/events/output-blocks.js"
import type { TranscriptChange } from "../protocol/client/chat/transcript/transcript-store.js"
import type { RuntimeClient, SessionRow } from "../protocol/runtime/app-service-types.js"
import type { ChildSessionViewerProps, ViewerComposerHost } from "./child-viewer/child-session-viewer.js"
import type { ViewerContext } from "./components/modal-stack.js"
import type { ModuleDomainIntakes } from "./hooks/state/domains/create-module-domain-intakes.js"
import type { ShellServices, ShellSignals } from "./hooks/state/shell-state.js"
import type { AgentGroupBlockProps } from "./transcript/output-blocks/agents/agent-group-block.js"
import type { ChildPlaces } from "./child-viewer/create-child-viewer-opener.js"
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
  readonly openChild: ChildPlaces["openChild"]
  readonly viewer: (sessionId: string) => Omit<ChildSessionViewerProps, "sessionId" | "input" | "onClose" | "showToast" | "active" | "focused">
  readonly title: (sessionId: string) => string | undefined
  readonly navigateUri: (uri: string) => void
  readonly navigateSession: (sessionId: string) => Promise<void>
  readonly showToast: ChildSessionViewerProps["showToast"]
  /** Asks the person to confirm the Cancel of the child that `name` names. */
  readonly confirmCancel: (name: string) => Promise<boolean>
  /** Routes slash text typed in an agent view, as the chat composer does. */
  readonly dispatchCommand: (text: string) => Promise<boolean>
  /** What an agent view's composer shares with the chat composer. */
  readonly composer: ViewerComposerHost
  /** Opens the model settings of a workflow run over the screen. */
  readonly openWorkflowModels: (target: WorkflowModelsTarget) => Promise<void>
}
export interface TuiModuleClient {
  readonly provide: (children: () => JSX.Element) => JSX.Element
  readonly openUri: (uri: string) => Promise<boolean>
  readonly openTarget?: (target: BackgroundWorkTarget) => Promise<boolean>
  readonly openSession: (session: Pick<SessionRow, "id" | "kind">) => Promise<boolean>
  readonly restore: (route: LaunchModalRoute) => Promise<boolean>
  readonly activity?: { readonly matches: (block: AgentGroupBlock) => boolean; readonly render: (props: AgentGroupBlockProps) => JSX.Element }
}
