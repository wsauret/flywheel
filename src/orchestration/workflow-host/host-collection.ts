import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import type { TurnBudget } from "../../infra/definitions/turn-budget.js"
import type { WorkflowDefinition } from "../../workflows/schema/workflow-schema.js"
import type { SessionManager } from "../session/manager.js"
import type { AdmittedWorkflowDeps } from "../agent-runtime/runner/workflow-deps.js"
import type { EventStoreRuntime } from "../../infra/substrate/store/event-store-effect.js"
import type { AsyncEventStateReadSurface } from "../../infra/substrate/store/event-store-types.js"
import type { AttachChildSessionProjection } from "../module-contract/module-seams.js"
import type { StoppedBy } from "../../protocol/runtime/app-service-types.js"
import type { WorkflowInterruption } from "../session/conversation/turn-end-record.js"
import type { WorkflowCompletionAcknowledgement, WorkflowResult, WorkflowWake, WorkflowRunner } from "./runner-types.js"

/** Admitted inputs of an aggregate host. Started attempts publish their own sessions. */
export interface WorkflowStartOptions {
  wake?: WorkflowWake
  sessionId: string
  workflow: WorkflowDefinition
  startMode: "launch" | "operator_resume"
  /** Set only on the start of an explicit Resume, by a person or the parent
   *  agent. It lifts the run's spent workflow budget limits (PI-AGENT-041),
   *  and its `turnBudget` is the budget of the agents that it reopens
   *  (PI-AGENT-139). An unattended wake keeps every limit (ARCH-RUNTIME-003). */
  explicitResume?: { readonly turnBudget?: TurnBudget }
  description: string
  projectRoot: string
  stateDir: ProjectStateDir
  executionCwd: string
  manager: SessionManager
  workflowDeps: AdmittedWorkflowDeps
  onSessionName?: (labels: { label: string; shortLabel: string }) => void
  onPrepared?: () => void | Promise<void>
  onDefinitionAccepted?: () => void | Promise<void>
  onCoreCompleted?: (workflowId: string, result: WorkflowResult) => Promise<WorkflowCompletionAcknowledgement>
  onInterruptionChanged?: (workflowId: string) => void
  onRunnerDone?: (workflowId: string, result: WorkflowResult) => void | Promise<void>
  onRunnerError?: (workflowId: string, err: unknown) => void | Promise<void>
}

export interface WorkflowRunnerFactoryOptions extends Omit<WorkflowStartOptions, "onRunnerDone" | "onRunnerError" | "onCoreCompleted"> {
  readonly runtime: EventStoreRuntime
  readonly projectionReader: AsyncEventStateReadSurface
  readonly attachChildProjection?: AttachChildSessionProjection
  onCoreCompleted?: (result: WorkflowResult) => Promise<WorkflowCompletionAcknowledgement>
}

/** The host closed while preparing, before it could hand off to the runner. */
export class WorkflowStartClosed extends Error {
  constructor(workflowId: string, readonly by: WorkflowInterruption) {
    super(`Workflow ${workflowId} was released during preparation`)
  }
}

/** Executor-owned host resources. Durable ownership and status stay in workflow facts. */
export interface WorkflowHosts {
  onChange(listener: (workflowId: string) => void): () => void
  start(options: WorkflowStartOptions): Promise<string>
  /** Reserves a fresh served host before `publish` writes the run with its
   *  hosted duty. Both publication and preparation are joined on close. */
  startServedLaunch?(workflowId: string, publish: () => Promise<void>, prepare: () => Promise<WorkflowStartOptions>): Promise<string>
  get(workflowId: string): WorkflowRunner | undefined
  allIds(): readonly string[]
  /** A run is owned here once its host starts preparing. `get` reaches the runner once prepared. */
  isRunning(workflowId: string): boolean
  /** Resolves once the teardown of the run's host ends, at once when none
   *  runs. A host that tears down belongs to a run that ended. */
  whenClosed(workflowId: string): Promise<void>
  /** The Stop of a run, by a person or its parent agent: it tears down the
   *  run's host, also one that still prepares. False when no host holds it. */
  abort(workflowId: string, by: StoppedBy): Promise<boolean>
  /** Aborts the run with `cause` and releases its host. */
  remove(workflowId: string, cause: WorkflowInterruption): Promise<void>
  refreshDeps(): Promise<void>
  /** Closes the collection and aborts every run with `cause`. */
  disposeAll(cause: WorkflowInterruption): Promise<void>
}
