import { Schema } from "effect"
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js"
import type { BudgetLimitKind } from "../../control-facts/committed-control.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, GuardedAppendResult, GuardedEventStoreAppend } from "../../../infra/substrate/store/event-store-types.js"
import type { WorkflowView } from "../../view/types.js"
import type { WorkflowContextStore } from "../../context-bundle/context-store.js"
import type { StoredAddressedAddendum, RequestAddendumMessage } from "../../context-bundle/context-facts.js"
import type { WorkflowViewStore } from "../recovery/workflow-view.js"
import type { ProjectDefinitionRegistryRevision } from "../../definitions/definition-registry.js"
import type { WorkflowDefinition } from "../../schema/workflow-schema.js"
import type { AttemptExecutor } from "./attempt-runner.js"
import type { AttemptExecutionInput } from "../control/commands.js"

const IdSchema = Schema.NonEmptyString
const MessageSchema = Schema.NonEmptyString

export class WorkflowHostStorageError extends Schema.TaggedError<WorkflowHostStorageError>()(
  "WorkflowHostStorageError",
  { operation: Schema.NonEmptyString, message: MessageSchema },
) {}

export class WorkflowHostWorkerError extends Schema.TaggedError<WorkflowHostWorkerError>()(
  "WorkflowHostWorkerError",
  { attemptId: IdSchema, message: MessageSchema },
) {}

export class WorkflowAttemptRefusedError extends Schema.TaggedError<WorkflowAttemptRefusedError>()(
  "WorkflowAttemptRefusedError",
  { attemptId: IdSchema, message: MessageSchema },
) {}

export class WorkflowHostInterruptionError extends Schema.TaggedError<WorkflowHostInterruptionError>()(
  "WorkflowHostInterruptionError",
  { operation: Schema.NonEmptyString, message: MessageSchema },
) {}

export class WorkflowHostLifecycleError extends Schema.TaggedError<WorkflowHostLifecycleError>()(
  "WorkflowHostLifecycleError",
  { operation: Schema.NonEmptyString, message: MessageSchema, failures: Schema.Array(Schema.String) },
) {}

export class WorkflowMalformedStateError extends Schema.TaggedError<WorkflowMalformedStateError>()(
  "WorkflowMalformedStateError",
  { sessionId: IdSchema, message: MessageSchema },
) {}

export class WorkflowDriftEvidencePersistenceError extends Schema.TaggedError<WorkflowDriftEvidencePersistenceError>()(
  "WorkflowDriftEvidencePersistenceError",
  { workflowId: IdSchema, message: MessageSchema },
) {}

export type WorkflowVmHostFailure =
  | { readonly kind: "attempt_refused"; readonly attemptId: string; readonly message: string }
  | { readonly kind: "storage"; readonly operation: string; readonly message: string }
  | { readonly kind: "worker"; readonly attemptId: string; readonly message: string }
  | { readonly kind: "interruption"; readonly operation: string; readonly message: string }
  | { readonly kind: "lifecycle"; readonly operation: string; readonly message: string; readonly failures: readonly string[] }
  | { readonly kind: "definition_drift"; readonly workflowId: string; readonly message: string }
  | { readonly kind: "malformed_state"; readonly sessionId: string; readonly message: string }
  | { readonly kind: "drift_evidence_persistence"; readonly workflowId: string; readonly message: string }
  | { readonly kind: "workflow"; readonly message: string }

interface WorkflowVmHostProgress {
  readonly attemptsCompleted: number
  readonly attemptsTotal: number
  readonly view: WorkflowView
  /** The workflow aggregate's append position right after the committed
   *  control revision that the run ended on. Later facts on the aggregate,
   *  such as a learning review's, only raise the position that a reader of
   *  committed control sees. */
  readonly controlSeq: number
}

export type WorkflowVmHostRunResult =
  | ({ readonly kind: "completed" } & WorkflowVmHostProgress)
  | ({ readonly kind: "paused"; readonly reason: string } & WorkflowVmHostProgress)
  | ({ readonly kind: "failed"; readonly failure: WorkflowVmHostFailure } & Partial<WorkflowVmHostProgress>)

export type WorkflowVmHostDisposeResult =
  | { readonly kind: "disposed" }
  | { readonly kind: "failed"; readonly failure: Extract<WorkflowVmHostFailure, { kind: "lifecycle" }> }

export type WorkflowVmStartMode = "launch" | "operator_resume"

export type WorkflowRuntimeEvent =
  | { readonly type: "workflow.run.initialized"; readonly data: { readonly attemptIds: readonly string[] } }
  | { readonly type: "workflow.attempt.started"; readonly data: { readonly attemptId: string; readonly agentName: string } }
  | { readonly type: "workflow.attempt.completed"; readonly data: { readonly attemptId: string; readonly agentName: string; readonly resultSummary?: string } }
  | { readonly type: "workflow.attempt.failed"; readonly data: { readonly attemptId: string; readonly agentName: string; readonly reason: string } }
  | { readonly type: "workflow.attempt.interrupted"; readonly data: { readonly attemptId: string; readonly agentName: string; readonly reason: string } }
  | { readonly type: "workflow.run.paused"; readonly data: { readonly reason: string; readonly attemptsCompleted: number } }
  | { readonly type: "workflow.run.completed"; readonly data: { readonly attemptsCompleted: number } }
  | { readonly type: "workflow.run.failed"; readonly data: { readonly reason: string; readonly attemptsCompleted: number } }

/** The finalizers that the disposal of a host runs, in this order, after
 *  its worker and its commits settle. */
export interface WorkflowVmHostLifecycle {
  readonly settleBackground: () => void | Promise<void>
  readonly drainEventBus: () => void | Promise<void>
  readonly drainWriter: () => void | Promise<void>
  readonly disposeProjections: () => void | Promise<void>
  readonly disposeRemaining: () => void | Promise<void>
}

/** The attempt that a commit settles, and the conversation it ran in. */
export interface SettlingAttempt {
  readonly attemptId: string
  readonly conversationId: string
}

export interface WorkflowVmHostDeps {
  readonly startMode: WorkflowVmStartMode
  /** Set when the explicit Resume of a person or the parent agent starts
   *  this host. `turnBudget` is the budget that it gives the agents that it
   *  continues or reopens (`RESUME.turnBudget`), and a Resume of a budget
   *  pause lifts the spent limits (`RESUME.liftBudget`). */
  readonly explicitResume?: { readonly turnBudget?: TurnBudget }
  /** The workflow budget before each attempt (PI-AGENT-041): the pause
   *  reason when the run spent a limit that `lifted` does not hold, or null,
   *  with every limit that is spent now. Without it the run has no budget. */
  readonly budgetGate?: (lifted: ReadonlySet<BudgetLimitKind>) => Promise<{ readonly refusal: string | null; readonly spent: readonly BudgetLimitKind[] }>
  /** The effective turn budget of an attempt that starts with none of its
   *  own: its record's `max_llm_calls`, else its persona's default. Its
   *  start records it, so that a recovered attempt runs with the same
   *  budget (ARCH-RUNTIME-003). Without it, the worker resolves the budget
   *  when the attempt runs. */
  readonly attemptTurnBudget?: (attempt: AttemptExecutionInput) => TurnBudget | undefined
  readonly sessionId: string
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  /** The one commit path of VM control. Production commits started member
   *  sessions in the same guarded transaction. */
  readonly commitBatch: (events: readonly GuardedEventStoreAppend[]) => Promise<GuardedAppendResult>
  readonly queueStore: WorkflowViewStore
  readonly contextStore: WorkflowContextStore
  /** Complete immutable definition revision admitted for this run. Its
   *  skills and personas compose the run's agents. */
  readonly definitionRevision: ProjectDefinitionRegistryRevision
  /** The definition this run executes, which admission resolved from the
   *  workflow file. */
  readonly workflow: WorkflowDefinition
  readonly attemptRunner: AttemptExecutor
  readonly emit: (event: WorkflowRuntimeEvent) => void | Promise<void>
  /** The conversation id of an attempt that starts without one. */
  readonly conversationId: (input: AttemptExecutionInput) => string
  /** Why an attempt may not start now, or null when it may, before the
   *  budget (`budgetGate`). */
  readonly preAttemptPolicy: (input: AttemptExecutionInput) => string | null | Promise<string | null>
  /** Whether an Interrupt of the whole run holds its starts now, from live
   *  state. While it does, the host starts no agent that never ran, and it
   *  waits when nothing else runs. `admissionChanged` makes it ask again. */
  readonly admissionHeld?: () => boolean
  /** Called each time the host can start nothing while starts are held, so
   *  the owner of the hold can see when no agent works any more. */
  readonly onAdmissionHeld?: () => void
  /** The messages that the attempt read from its parent session, in reading
   *  order, from every generation of its conversation. The commit that
   *  settles the attempt records each one that the workflow context does not
   *  hold yet as a request addendum. Required, so that no host can record
   *  nothing without a warning. */
  readonly requestAddenda: (attempt: SettlingAttempt) => Promise<readonly RequestAddendumMessage[]>
  /** The messages that a sender addressed to agents or phases of this
   *  workflow and that wait in their held cells. Each commit records every
   *  one that the context does not hold yet, and the host retires their
   *  cells once the commit is published. */
  readonly addressedMessages: {
    read(): Promise<readonly StoredAddressedAddendum[]>
    retire(keys: readonly string[]): Promise<void>
  }
  /** The conversations of `since` that recorded a served model response
   *  strictly after the store position given for each, in one read. The
   *  RECOVER of a crashed run names the attempts whose conversation did, so
   *  their restart count starts over. */
  readonly servedConversations: (since: ReadonlyMap<string, number>) => Promise<ReadonlySet<string>>
  readonly onPostPreflight: () => void | Promise<void>
  readonly lifecycle: WorkflowVmHostLifecycle
  readonly now?: () => number
}

export interface WorkflowVmHost {
  /** Whether committed admission or deterministic control can progress without an attempt ending. */
  hasRunnableWork(): boolean
  run(): Promise<WorkflowVmHostRunResult>
  preflight(): Promise<WorkflowVmHostFailure | null>
  abort(reason: string): Promise<boolean>
  /** A person's Resume of the failed agents while other agents of the run
   *  still run: true once the run proposes the Resume that reopens them,
   *  false when the run does not execute now or holds no failed agent to
   *  run again. `turnBudget` is the Resume's own budget of the agents that
   *  it reopens. */
  resumeFailedAgents(turnBudget?: TurnBudget): Promise<boolean>
  /** Records an explicit Resume's `turnBudget` for the running attempts
   *  `attemptIds`, the agents that it handed back while the run executes,
   *  so a recovered attempt keeps it (ARCH-RUNTIME-003). The record commits
   *  at the run's next turn; an attempt that ended meanwhile keeps its own. */
  replaceTurnBudget(attemptIds: readonly string[], turnBudget: TurnBudget): void
  /** Tells the run that `admissionHeld` may answer differently now. */
  admissionChanged(): void
  dispose(): Promise<WorkflowVmHostDisposeResult>
}
