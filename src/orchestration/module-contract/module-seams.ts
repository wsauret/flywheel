import type { PositionedEventProjection } from "../../infra/substrate/projection/event-projection.js"
import type { ProjectDirectories, ProjectFolders, StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { AsyncEventReadSurface, AsyncEventStateReadSurface, AsyncEventWriter, EventPayload, EventStoreAppend, GuardedEventStoreAppend, InFlightPut, StoredFact } from "../../infra/substrate/store/event-store-types.js"
import type { CapabilityCheck } from "../../infra/definitions/capability-text.js"
import type { ModuleRuntimes } from "../../infra/definitions/modules/module-runtime.js"
import type { TurnBudget } from "../../infra/definitions/turn-budget.js"
import type { ModuleHosts } from "../../infra/definitions/modules/retained-operation-hosts.js"
import type { ModuleServices } from "../../infra/definitions/modules/module-service.js"
import type { ChildCut } from "../session/control/child-continuation.js"
import type { ResumeAnswer, ResumeWindow } from "../session/control/resume-deadline.js"
import type { ChildRunStatus } from "../../protocol/runtime/app-service-types.js"
import type { AgentFailureDisplay, AgentGroupBlock, Interruption, PausedBy, WorkflowCard } from "../../infra/substrate/events/output-blocks.js"
import type { SkillRegistryRevision } from "../../workflows/skills/skill-schema.js"
import type { AgentLifecycleCallbacks, ChildConversation } from "../agent-runtime/types.js"
import type { ToolCallEventData } from "../../infra/substrate/runtime-facts/runtime-event-payload-types.js"
import type { AskUserToolDeps } from "../agent-runtime/tools/sessions/ask-user.js"
import type { KernelToolDeps } from "../agent-runtime/tools/kernel-tool-deps.js"
import type { ExecutionEnvironment } from "../agent-runtime/tools/environment/execution-environment.js"
import type { ExternalSkillChildGrant } from "../agent-runtime/tools/definitions/skill.js"
import type { SessionFactWriter } from "../session/persistence/session-fact-writer.js"
import type { ChatInput, ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { Session, RoleSettings } from "../session/metadata/schemas.js"
import type { SessionManager } from "../session/manager.js"
import type { LiveChildControl } from "../session/control/live-session-control.js"
import type { SessionListState } from "../session/message-disposition.js"
import type { UnreadSettlement } from "../session/control/messaging/session-input-delivery.js"
import type { HeldBackgroundNotification } from "../session/conversation/queued-background-notifications.js"
import type { ModuleId } from "../../protocol/runtime/module-ids.js"
import type { RuntimeEvent } from "../../infra/substrate/runtime-facts/runtime-event-types.js"
import type { FlywheelEvent } from "../../infra/substrate/events/events.js"
import type { OutputProjectionEvent } from "../../infra/substrate/output/output-projection-events.js"
import type { RecordedRuntimeInvocation } from "../../infra/substrate/runtime-facts/runtime-fact-types.js"
import type { MetricsWriter } from "../session/persistence/create-session-infra.js"
import type { ActiveBackgroundCommandDescriptor, BackgroundWorkTracking } from "../session/control/background-work/background-work.js"
import type { RoleResolver } from "../config/roles.js"
import type { ConversationMessage } from "../../infra/providers/llm/conversation/conversation-message.js"
import type { WorkflowDeliveryAddress } from "../session/conversation/addressed-workflow-messages.js"
import type { ChildExecutionResources } from "../chat/children/child-execution-resources.js"
import type { WorkflowRunCut, WorkflowRunReader, WorkflowRunWriter } from "../session/metadata/workflow-run-record.js"
import type { WorkflowPublication } from "../session/control/children/child-session-publication.js"
import type { WorkflowSessionFact } from "../../workflows/vm/facts/session-facts.js"
import type { ToolAction } from "../../infra/definitions/workflow/workflow-types.js"
import type { ToolInteractionContract } from "../agent-runtime/request/prompt/model-interaction-profile.js"
import type { AdvertisedTool, CapabilityAccess, RuntimeTool, RuntimeToolInput, ScriptFunction, ShellCommand } from "../agent-runtime/tools/types.js"
import type { RuntimeToolExecution } from "../../infra/substrate/output/tools/types.js"

/** A repository transition of an agent on the project computer. Observers
 *  retain private evidence only. They must not reject an action or change
 *  its result. The checkout callback settles at actual process exit. */
export interface RepositoryObserver {
  checkout?(input: {
    readonly sessionId: string
    readonly cwd: string
    /** The arguments of each Git command. An empty word stands for one that only the shell knows. */
    readonly commands: readonly (readonly string[])[]
  }): Promise<((code: number | null) => Promise<void>) | undefined>
  publication?(input: {
    readonly sessionId: string
    readonly checkout: string
    readonly commonDir: string | undefined
    readonly files: readonly string[]
  } & ({ readonly kind: "selected" | "failed" } | { readonly kind: "verified"; readonly commit: string })): Promise<void>
  landing?(input: {
    readonly sessionIds: readonly string[]
    readonly conversationId: string
    readonly applied: readonly string[]
    readonly complete: boolean
  }): Promise<void>
}

/** Installed run reads stay available when new workflow admission is disabled. */
/** Where workflows sit in the session tree, for an owner that walks
 *  ancestors on every commit. */
export interface WorkflowPlacements {
  /** The session that launched `workflowId`, or undefined for a workflow the
   *  store does not hold. Makes no durable request after the first read until
   *  `observe` meets a placement fact or a batch after facts it never met. */
  parent(workflowId: string): Promise<string | undefined>
  /** Advances the placements by a committed batch. A caller passes every
   *  batch it observes, before it reads. */
  observe(events: readonly StoredFact[]): void
}

export interface ModuleWorkflowRuns {
  protocolServices(input: {
    readonly modules: ModuleServices
    readonly projectRoot: string
    readonly controller: import("../workflow-host/lifecycle/controller.js").WorkflowController
    readonly auth: import("../auth/session-auth-profile.js").WorkflowAuthOwner
    readonly authStatus: Pick<import("../app-service/auth/auth-status-projection.js").AuthStatusProjection, "view">
    readonly supervisor: Pick<import("../app-service/supervisor/runtime-supervisor-types.js").RuntimeSupervisor, "interruptSession" | "terminateBackgroundWork">
    readonly deletion: Pick<SessionManager, "admitDeletion" | "finalizeDeletionTarget">
    readonly bus: import("../app-service/projections/runtime-ui-bus.js").RuntimeUiBus
    readonly hosts: Pick<import("../workflow-host/host-collection.js").WorkflowHosts, "isRunning" | "onChange" | "abort">
    /** The project's one owner, which the background index reads too. Its composer disposes it. */
    readonly startedAgents: import("../workflow-host/started-agent-states.js").StartedAgentStates
  }): ModuleServices
  cut(workflowId: string, cut: WorkflowRunCut | null): EventStoreAppend
  deleted(reader: AsyncEventStateReadSurface, workflowId: string): Promise<boolean>
  settles(facts: readonly WorkflowSessionFact[]): boolean
  /** The fact types that end a run. */
  readonly endFactTypes: readonly string[]
  readonly work: ModuleWorkControl<WorkflowWorkTarget>
  state(input: WorkflowWorkTarget): Promise<SessionListState>
  /** Where the workflows of `reader` sit in the session tree. */
  placements(reader: AsyncEventReadSurface): WorkflowPlacements
  /** The held fold behind every `create` read that names no single workflow, kept for the reader's life. */
  index(reader: AsyncEventReadSurface): Pick<PositionedEventProjection<object>, "foldPage">
  readonly accounting: {
    readonly factTypes: readonly string[]
    /** The workflow's aggregate and the session that launched it, or null for
     *  a fact that names neither. It reads the parent id alone, so it answers
     *  for every stored version of these facts. */
    ancestry(event: Pick<StoredFact, "type" | "aggregateId" | "payload">): { readonly owner: string; readonly parent: string } | null
  }
  hosts(input: {
    readonly runtime: import("../../infra/substrate/store/event-store-effect.js").EventStoreRuntime
    readonly projectionReader: AsyncEventStateReadSurface
    readonly writer: AsyncEventWriter
    readonly attachChildProjection: AttachChildSessionProjection
    /** An account service serves this runtime, so its next start continues the runs that an exit cuts. */
    readonly served: boolean
  }): import("../workflow-host/host-collection.js").WorkflowHosts
  create(reader: AsyncEventStateReadSurface): WorkflowRunReader
  settings(reader: AsyncEventReadSurface): Pick<WorkflowRunReader, "read">
  /** Run settings changes that invalidate each member's next-request selection. */
  roleChanges(facts: readonly StoredFact[]): readonly string[]
  writer(reader: AsyncEventStateReadSurface, commit: SessionManager["commitWorkflow"]): WorkflowRunWriter
  registration(input: WorkflowPublication, executionCwd: string, now: string): readonly WorkflowSessionFact[]
  startedAttempt(facts: readonly WorkflowSessionFact[]): { readonly attemptId: string; readonly conversationId: string } | null
  /** The human title of the session that runs `attemptId`, which its creation writes as its label. */
  agentTitle(reader: AsyncEventStateReadSurface, workflowId: string, attemptId: string): Promise<string | undefined>
  deletion(workflowId: string, now: number): readonly EventStoreAppend[]
  settleDeletion(input: Omit<Parameters<ModuleSessionDeletion["settle"]>[0], "sessionId" | "session"> & {
    readonly workflowId: string
    readonly run: import("../session/metadata/workflow-run-record.js").WorkflowRunRecord
  }): Promise<void>
}

export interface DefinitionReconciliationInput {
  readonly directories: ProjectDirectories
  readonly capabilities: Pick<CapabilityAccess, "admit">
}

/** Delivers a child's completion notice, which the parent's reconciliation
 *  just held, to the runner the parent has attached in this process, the
 *  same way a live child's completion reaches it: a parked parent wakes, and
 *  a running turn takes the notice at its next boundary. False when no
 *  runner of the parent is attached here: the notice stays held, and the
 *  parent's next activation, message, or Resume delivers it. */
export type ParentNotificationDelivery = (parentSessionId: string, notification: HeldBackgroundNotification) => Promise<boolean>

/** The one tool whose call a runtime invocation records in a parent chat
 *  (`tool.runtime_invocation.recorded`). Kernel readers build the timeline
 *  entry of an adopted workflow from this owner and recognize the tool's
 *  calls by it, so a runtime call and a model's call of the tool read alike
 *  in the card, the result display, and child reconciliation. */
export interface ModuleRuntimeInvocationTool {
  readonly name: string
  readonly execution: Required<RuntimeToolExecution>
  /** The call input, in the words of the tool's own schema, that one
   *  recorded invocation of any version stands for. */
  input(operation: RecordedRuntimeInvocation["operation"]): { readonly [key: string]: unknown }
}

/** Selected modules can prevent automatic cleanup. A failed read refuses cleanup.
 *  All installed modules retire deleted sessions, even when disabled.
 *  Retirement runs before the first tombstone and must tolerate replay after a failure. */
export interface ModuleSessionRetention {
  protectedSessionIds(reader: AsyncEventStateReadSurface): Promise<readonly string[]>
  retireSessions(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter, ids: readonly string[]): Promise<void>
}

/** Installed kind owner settles durable work before deletion removes its facts. */
export interface ModuleSessionDeletion {
  readonly kind: Session["kind"]
  settle(input: {
    projectRoot: string
    sessionId: string
    session: Session
    reader: AsyncEventStateReadSurface
    projectionReader: AsyncEventStateReadSurface
    writer: AsyncEventWriter
    abort?: (sessionId: string) => Promise<void>
    /** Absent where no runner can be attached, such as startup recovery. */
    deliverNotification?: ParentNotificationDelivery
  }): Promise<void>
}
/** One project's session store: the store that keys live run controls
 *  (`reader`), the reader of its projections, and its writer. */
export interface SessionStorePorts {
  readonly projectRoot: string
  readonly stateDir: ProjectStateDir
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}

/** What a kind owner's control of one child reads and runs: the
 *  composition's hosts, module services, and store. */
export interface ChildSessionPorts extends SessionStorePorts {
  readonly hosts: ModuleHosts
  readonly modules: ModuleServices
  readonly deliverNotification: ParentNotificationDelivery
}

/** A message that starts a separate run after the specified completed assignment.
 *  Its queued input commits with activation, never before it. */
export interface ChildAssignment {
  /** Routine success needs no parent turn. The run retains its full handoff. */
  readonly quietSuccess?: true
  readonly afterRunId: string
  readonly message: ChatInput
}

/** One child that a parent's call launched, resolved from its durable
 *  binding. */
export interface ChildSessionTarget extends ChildSessionPorts {
  readonly assignment?: ChildAssignment
  readonly sessionId: string
  readonly session: Session
}
export interface WorkflowWorkTarget extends ChildSessionPorts {
  readonly workflowId: string
  readonly run: import("../session/metadata/workflow-run-record.js").WorkflowRunRecord
}

/** The answer of a child control: done, or why not, in words the parent
 *  reads. */
export type ChildControlAnswer = { readonly ok: true } | { readonly ok: false; readonly error: string }

/** A Stop reports the durable outcome, which can have won before the request. */
export type ChildStopAnswer =
  | { readonly ok: true; readonly status: "stopped" | "cancelled" }
  | { readonly ok: false; readonly error: string }

/** Installed kind owner of the children that a parent's call launches. The
 *  kernel resolves the child from its durable binding, never from a runner's
 *  memory, so each control works for every origin of the launch, in every
 *  lifecycle of the child, and after the parent's runner restarts or ends.
 *  The owner reads the host that runs its kind from `hosts`, or settles a
 *  child that no work runs for over the composition's store, so a control
 *  and the live work it cuts have one settlement. The one Interrupt of a
 *  child is the kernel's (`RuntimeSupervisor.interruptSession`), so this
 *  owner holds no interrupt of its own. */
export interface ModuleWorkControl<Target> {
  /** Reattaches an observer of a still-running child without resuming it. */
  restoreTracking?(input: Target & { readonly tasks: BackgroundWorkTracking }): Promise<void>
  /** A Cancel by a person or by the parent agent, which makes the child
   *  final: a person's shows as Canceled and the parent's as Canceled by the
   *  parent. It answers ok only with `stopped` or `cancelled`, once a
   *  durable Cancel exists, this one's or an earlier one's; a completed
   *  child, or a Cancel that was not recorded, refuses (ARCH-SESSIONS-016). */
  stop(input: Target & { readonly by: "person" | "agent" }): Promise<ChildStopAnswer>
  /** The parent agent's Resume of its own child. It is admitted only when
   *  `parentMayContinue` admits the child's latest cut, so work that a
   *  person interrupted continues only when a person continues it, and a
   *  canceled child never continues. `window` is the Resume's deadline window (PI-AGENT-140): an owner
   *  waits on other work, such as the teardown of an ended run, through it,
   *  and calls its commit point just before it changes durable state.
   *  `turnBudget` is the Resume's
   *  `max_llm_calls`: the budget of the runs that it starts again, in place
   *  of the default (PI-AGENT-019, PI-AGENT-139). */
  resume(input: Target & { readonly address?: WorkflowDeliveryAddress; readonly window?: ResumeWindow; readonly turnBudget?: TurnBudget }): Promise<ResumeAnswer>
  /** The latest cut that the child waits on, or nothing for a child that no
   *  cut ended. */
  cut(input: Target): Promise<ChildCut | undefined>
  /** Where the child is in its work, as the lines of the parent's status
   *  read, in the owner's own words. They are read from the child's own
   *  records on each call, never stored in the parent, and carry no
   *  handoff content. */
  progress(input: Target): Promise<readonly string[]>
  /** The parts of the child that a message can address, one line each,
   *  as both `process list` and `process status` show them: the items of a
   *  workflow's lists and its agents. A kind with no such parts has none. */
  addresses?(input: Target): Promise<readonly string[]>
}
export interface ModuleChildSession extends ModuleWorkControl<ChildSessionTarget> {
  readonly kind: "subagent"
}
export interface ModuleDefinitionReconciliation {
  run(input: DefinitionReconciliationInput): Promise<void>
}
export interface ModuleMaintenanceInput {
  readonly directories: StartupDirectories
  readonly launcher: LauncherScope
  /** The project's store, read through the state Worker. */
  readonly reader: AsyncEventStateReadSurface
  /** Every maintenance write reaches the project's one writer through this
   *  port, so a live project's committed facts have one source (ARCH-SUBSTRATE-018). */
  readonly writer: AsyncEventWriter
  readonly signal: AbortSignal
}

/** A module constructs its own projections when one chat generation begins. */
export interface ModuleChatObserverContext {
  readonly sessionId: string
  readonly eventStore: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventReadSurface
  readonly writer: SessionFactWriter
  readonly enqueueSilentSystem: (message: string) => void
  readonly showSystemMessage: (message: string) => void
}

export interface ModuleChatObserver {
  /** A completed tool input of the chat's own agent; nested calls are not
   *  delivered. The chat subscribes to these only while an observer has this hook. */
  onToolInput?(toolUse: ToolCallEventData["tool_use"]): void
  onTurnComplete?(reason: "turn_end"): Promise<void>
  /** Bounded text for the message that opens the chat's fresh context after a
   *  reset (ARCH-CONTEXT-027). It only reads: the chat also calls it to
   *  measure a fresh context that it does not open. */
  resetContribution?(): Promise<string | undefined>
  dispose?(): void | Promise<void>
}

export interface SkillChildGrantContribution {
  readonly order: number
  readonly create: (input: { readonly modules: ModuleRuntimes; readonly revision: SkillRegistryRevision }) => ExternalSkillChildGrant | undefined
}

export interface MemoryContribution {
  readonly snapshot: (directories: Pick<ProjectDirectories, "stateDir" | "accountHome">, scope?: "project") => string | null
}

export interface QuestionDecisionContribution {
  readonly tool: string
  readonly create: (input: { readonly kernel: KernelToolDeps; readonly modules: ModuleRuntimes }) => Pick<AskUserToolDeps, "workflowLaunch" | "definitionOverrideProposal">
}

/** Exact UTF-8 content keyed by a path inside one managed package. */
interface ManagedPackageFiles { readonly [path: string]: string }
export type ManagedPackageMutation =
  | { readonly kind: "replace_package"; readonly name: string; readonly files: ManagedPackageFiles }
  | { readonly kind: "remove_package"; readonly name: string }
type ManagedPackageWriteResult = { readonly kind: "written"; readonly auditPending?: boolean } | { readonly kind: "refused"; readonly error: string }
export type ManagedPackageReach = "global" | "project"
export interface ManagedPackageWrites {
  readonly review: boolean
  readonly consent?: { readonly store: AsyncEventStateReadSurface; readonly sessionId: string }
  /** Plans the mutation and writes nothing. It answers the refusal the
   *  publication would give now, so a caller can refuse before it asks the
   *  person and before it spends an approval. */
  check(input: { readonly project: ProjectFolders; readonly mutation: ManagedPackageMutation; readonly reach: ManagedPackageReach }): string | undefined
  applyGlobal(input: { readonly project: ProjectFolders; readonly mutation: ManagedPackageMutation; readonly toolUseId: string; readonly writer: SessionFactWriter }): Promise<ManagedPackageWriteResult>
  applyProject(input: { readonly project: ProjectFolders; readonly mutation: ManagedPackageMutation; readonly writer: SessionFactWriter }): Promise<ManagedPackageWriteResult>
}

export interface WorkspaceMigration {
  readonly phase: "stored-facts" | "startup-recovery"
  readonly order: number
  readonly label: string
  readonly requiresExclusiveOwner?: true
  run(context: { readonly dbFile: string; readonly directories: ProjectDirectories }): void
}

/** Published transcript metadata. The module retains its private run ledger. */
interface ToolHistorySummaryBase {
  readonly toolUseId: string
  readonly duration?: number
  readonly activeStartedAt?: number
  readonly totalTokens?: number
  readonly totalToolCount: number
  readonly model?: string
  readonly linkUri?: string
  /** Ordinary members whose live turns take precedence over recorded aggregate pauses. */
  readonly memberSessionIds?: readonly string[]
  readonly description?: string
  /** The selected attempt's handoff summary sentence, absent without a string summary. */
  readonly summary?: string
  /** The run's persona name, which labels a resume row. */
  readonly agentType?: string
  /** A workflow run's bounded fold of its plan, which its card draws. */
  readonly card?: WorkflowCard
  /** What an interrupt whose last agent was cut at `at` leaves the card to
   *  state: the active time and the fold that the saved interrupt states
   *  later. `activeMs` gives the active time of a member that is still live.
   *  It reads no store. Only a measurement of a workflow run in flight has it. */
  readonly atInterrupt?: (at: number, activeMs: (sessionId: string) => number | undefined) => { readonly card?: WorkflowCard; readonly duration?: number }
  /** A workflow run's name, which its card names in place of the name its
   *  launching call gave, such as the file name of a launched file. */
  readonly label?: string
  readonly ownsSettlement: boolean
  /** A forked chat's copy, as its own record states it (ARCH-SESSIONS-057).
   *  The run belongs to the chat that the call was copied from, so nothing
   *  adds the run's present state, time, or work to it. */
  readonly copied?: true
  /** Ordered attempts of this parent call, derived from the child's run facts.
   * Accepted Resume calls identify the attempt admitted before their acknowledgement. */
  readonly attempts?: readonly {
    readonly summary: ToolHistorySummary
    readonly resumes: readonly { readonly toolUseId: string; readonly sameRun: boolean }[]
  }[]
}
/** The card state a run's history settles to: the same variants the card
 *  block carries, so a paused run names who paused it and a failed run its
 *  failure at the one place the status is read. */
type ToolHistorySummaryState =
  | { readonly status: Exclude<AgentGroupBlock["status"], "paused" | "interrupted" | "error"> }
  | { readonly status: "paused"; readonly pausedBy: PausedBy }
  | { readonly status: "interrupted"; readonly interruption?: Interruption }
  | { readonly status: "error"; readonly failure: AgentFailureDisplay }
export type ToolHistorySummary = ToolHistorySummaryBase & ToolHistorySummaryState
export interface SessionToolSummarySnapshot {
  readonly position: number
  /** Each run's state. Its figures are the ones the run's own facts record.
   *  A reader can make a summary only when it is asked for. */
  readonly summaries: ReadonlyMap<string, ToolHistorySummary>
  /** The calls whose summary changed since the reader's previous replay.
   *  The first replay names every summary that the reader does not make on
   *  request and every in-flight one. */
  readonly changedToolUseIds: ReadonlySet<string>
  /** The summary with the figures its run's history measures, which a card
   *  states. A replay reads no run's history, so a transcript pays only for
   *  the cards it reads: the runs asked in one synchronous pass share one
   *  read, and a summary is measured once. A summary whose owner does not
   *  measure comes back unchanged. A live measurement returns accumulated time
   *  and its open interval as one coherent clock. */
  measure(summary: ToolHistorySummary, live?: boolean): Promise<ToolHistorySummary>
  /** The calls of the first and of the newest run of child session
   *  `childSessionId`, from an owner whose summaries link such sessions. It
   *  answers by the session's id, so a reader never walks the summaries. */
  sessionCalls?(childSessionId: string): { readonly first?: string; readonly latest?: string }
}
/** The summaries of every installed module by call, in one revision. */
export interface ToolHistorySummaries extends ReadonlyMap<string, ToolHistorySummary> {
  /** The first and the newest summary that link `linkUri`. An owner that
   *  answers `sessionCalls` costs a lookup of the session; another owner's
   *  summaries are walked. */
  linking(linkUri: string): ToolHistoryLinks
}
/** The summaries of every installed module merged into one revision. */
export interface SessionToolHistorySnapshot extends SessionToolSummarySnapshot {
  readonly summaries: ToolHistorySummaries
  /** The summaries whose runs are in flight, by call. Each module names such
   *  a summary in the changed ids of the replay that publishes it, so this
   *  set advances with the changes and never reads every summary. */
  readonly inFlight: ReadonlyMap<string, ToolHistorySummary>
}
/** The first and the newest summary that link one session. */
export interface ToolHistoryLinks {
  readonly first?: ToolHistorySummary
  readonly latest?: ToolHistorySummary
}
export interface SessionToolHistoryReader {
  replay(): Promise<SessionToolHistorySnapshot>
  dispose(): void
}
export interface SessionToolSummaryReader {
  /** The history merge supplies one lazy position per reader and replay.
   *  A standalone reader captures its own position when its turn starts. */
  replay(capture?: (reader: AsyncEventStateReadSurface) => Promise<number>): Promise<SessionToolSummarySnapshot>
  /** Releases what the reader keeps held beyond its own lifetime, such as the
   *  pins of the projections it measures. Its owner calls it when it drops the
   *  reader. Idempotent; a reader that holds nothing omits it. */
  dispose?(): void
}
export interface SessionHistoryRecoveryInput extends SessionStorePorts {
  readonly sessionId: string
  /** The state Worker's ownership check also recognizes a generation it just closed. */
  readonly mayRecover?: () => boolean
}
/** How a module's durable session history reads. The installed catalog supplies it, so a disabled module's history
 *  reads the same. */
export interface ModuleSessionHistory {
  createToolSummaryReader?(reader: AsyncEventStateReadSurface, sessionId: string): SessionToolSummaryReader
  recover?(input: SessionHistoryRecoveryInput): Promise<void>
}

export type ModuleSessionFact = {
  readonly type: string
  readonly version: number
  readonly actor: string
  readonly payload: EventPayload
}

export interface ChildSessionRun {
  readonly quietSuccess?: true
  /** The attempt a script can take, set by the parent's reconciliation fold. */
  readonly isScriptResult?: boolean
  readonly childSessionId: string
  readonly childRunId: string
  readonly status: ChildRunStatus
  readonly modelRequestId?: string
  readonly conversationId: string
  readonly parentSessionId: string
  readonly parentConversationId: string
  readonly parentToolUseId: string
  readonly agentType: string
  readonly personaKind: "general" | "persona"
  /** The child started from a copy of its parent's conversation. */
  readonly fork?: true
  /** The JSON Schema that a script gave for the run's answer, which its handoff must match. */
  readonly answerSchema?: unknown
  /** The launching agent stated that the task needs the project's computer. */
  readonly needsThisComputer?: true
  readonly capabilityGrant: NonNullable<CapabilityAccess["grant"]>
  readonly admittedModuleIds: readonly ModuleId[]
  readonly skillsRevision: number
  readonly description: string
  readonly model?: string
  readonly effort?: string
  readonly maxTurns: TurnBudget
  readonly maxTokens: number
  readonly executionCwd: string
  readonly prompt?: string
  readonly task?: string
  readonly promptToolNames?: string[]
  readonly interruptionReason?: "runtime_restarted"
  readonly pausedBy?: PausedBy
  readonly continuationCount?: number
  readonly modelFailure?: true
  readonly durationMs?: number
  readonly totalTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadInputTokens?: number
  readonly cacheCreationInputTokens?: number
  readonly reasoningTokens?: number
  readonly totalCostUsd?: number
  readonly toolUses?: number
  readonly resultPreview?: string
  readonly result?: string
  /** The status the run ended with before a later Cancel made it final.
   *  `result` stays that attempt's, which the parent's call already holds. */
  readonly canceledAfter?: "failed" | "partial"
  /** What the parent reads about that later Cancel, once. */
  readonly cancellationNotice?: string
}

interface PublishChildSessionExecution {
  readonly childSessionId: string
  readonly childConversationId: string
  readonly parentSessionId: string
  readonly parentConversationId: string
  readonly parentToolUseId: string
  readonly description: string
  readonly executionCwd: string
  /** What the parent works in, where `executionCwd` must exist (ARCH-DIRECTORIES-008). Absent means the project's
   *  computer. */
  readonly parentEnvironment?: ExecutionEnvironment
  readonly authProfileId: string
  readonly initialRoles: RoleSettings
  readonly runBinding: GuardedEventStoreAppend
  readonly promptFact: GuardedEventStoreAppend
  /** The parent conversation that a fork starts from. */
  readonly forkHistory?: readonly ConversationMessage[]
  /** The words the child works on, with the images that the launching call
   *  forwarded, which its conversation starts with as a message from the
   *  parent. */
  readonly assignment: ChatInputLike
  /** The approved intent that the parent inherited (PI-AGENT-092). */
  readonly inheritedIntent?: string
  /** The words of the person that the parent selected (PI-AGENT-187). */
  readonly personWords?: string
}

export interface ChildSessionConversation extends ChildConversation {
  commitQueuedUserInput(input: import("../session/conversation/queued-user-inputs.js").QueuedUserInputCell): Promise<"committed" | "contended">
  /** Records the child's turn end as interrupted by `by`, the record a
   *  resumed child and the successor's recovery read. */
  commitTurnEnd(by: import("../session/conversation/turn-end-record.js").TurnInterruption): Promise<import("../../infra/providers/llm/conversation/conversation-message.js").ConversationMessage>
  /** Holds a background outcome durably for the child's next run, which
   *  commits it into the conversation before it reads its context. A key
   *  names the hold, so a repeat of the outcome commits once: nothing is held
   *  for a key the conversation already committed. The write that holds it
   *  also records `ends`, the end of the work that it reports. */
  holdBackgroundNotification(text: string, notificationKey?: string, end?: import("../session/control/background-work/background-work-types.js").NoticedEnd): Promise<import("../session/conversation/queued-background-notifications.js").HeldBackgroundNotification | undefined>
  /** Commits a held background outcome into the conversation now, for a
   *  child whose first request has not run yet. */
  commitBackgroundNotification(notification: import("../session/conversation/queued-background-notifications.js").HeldBackgroundNotification): Promise<string | null>
  /** Commits a runtime-produced user turn, such as the child's task. A key
   *  names the entry, so a key the conversation already holds commits nothing. */
  commitSystemTurn(text: string, idempotencyKey?: string): Promise<string | null>
}

interface PublishedChildSessionExecution extends ChildExecutionResources {
  readonly resolveRoles: RoleResolver
  /** Publishes a guarded failure before execution starts, leaving held input untouched.
   * Rejects if the original publication changed or the failure cannot be recorded. */
  failBeforeStart(error: unknown): Promise<void>
}

/** A borrowed live view. The child execution owns its disposal after durable settlement. */
interface ChildSessionProjection {
  onEvent(event: RuntimeEvent | FlywheelEvent): void
  /** Projects already committed output without publishing it to the event bus. */
  applyProjectionEvent(event: OutputProjectionEvent): void
  /** Projects a durably accepted message as queued until its canonical user
   *  echo, or as sent if already committed. The row shows the raw arguments of an inline
   *  invocation, the identities its sending client shows it under, and the
   *  session that sent it. */
  queueUserMessage(input: ChatInput, state?: "queued" | "committed"): void
  /** Withdraws a queued row and flushes it; the returned operation restores it on storage failure. */
  withdrawQueuedMessage?(dispatchIds: readonly string[]): (() => void) | null
  lifecycle: Pick<AgentLifecycleCallbacks, "onTurnParked" | "onTurnResumed" | "onLoginWait" | "onLogicalTurnStarted" | "onConnectionState">
  updateMetrics: MetricsWriter
  /** States the child's running background commands on its own session
   *  entry, whose status names them, as a chat runner's does. */
  updateBackgroundCommands(commands: readonly ActiveBackgroundCommandDescriptor[]): void
  updateForegroundBash(ids: readonly string[]): void
  /** States the operations that a workflow agent's running attempt has
   *  counted on the agent's own session entry. */
  updateOperations(operations: number): void
  dispose(): Promise<void>
}

export type AttachChildSessionProjection = (input: ChildSessionKind & {
  readonly sessionId: string
  readonly conversationId: string
  readonly description: string
  readonly executionCwd: string
  readonly eventStore: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
}) => Promise<ChildSessionProjection>

/** The kind of a child session, with the workflow an agent of a workflow
 *  belongs to. */
export type ChildSessionKind =
  | { readonly kind?: "subagent" }
  | { readonly kind: "workflow-agent"; readonly workflowId: string }

type RunnableChildSessionRun = ChildSessionRun & Required<Pick<ChildSessionRun, "prompt" | "task" | "promptToolNames">>

export type ChildSessionResumeAttempt =
  | { readonly kind: "same_run"; readonly expectedSeq: number }
  | { readonly kind: "new_attempt"; readonly expectedSeq: number; readonly assignment?: InFlightPut }

export interface ChildSessionAuthority {
  /** Reads the child's current saved selection; rejects a missing session or role snapshot. */
  resolveRoles(sessionId: string, capture?: Parameters<RoleResolver>[0]): ReturnType<RoleResolver>
  allocateId(): string
  childDepth(parentSessionId: string): Promise<number>
  publish(input: PublishChildSessionExecution): Promise<PublishedChildSessionExecution>
  reconcileParentCompletion(parentSessionId: string, deliverNotification?: (notification: HeldBackgroundNotification) => Promise<boolean>): void
  /** Joins accepted parent reconciliation before its reader and writer close.
   * Rejects after all accepted work settles if any publication failed. */
  settleReconciliation(): Promise<void>
  /** Registers a running child as live in this process until it settles. */
  registerLiveControl(control: LiveChildControl): () => void
  /** Settles the unread messages of a child run that ends (ARCH-SESSIONS-031), through
   *  the project's reader and writer, which a dispatch does not hold, and
   *  hands each returned notice to the live run of its sender. */
  settleUnreadMessages(settlement: UnreadSettlement): Promise<boolean>
  /** Settles a paused child's lifecycle: its run keeps its binding, its session goes inactive. */
  deactivate(childSessionId: string): Promise<void>
  /** Publishes a new attempt of a child whose run settled: a new run binding and prompt in the same child session. */
  publishNewAttempt(input: Omit<PublishChildSessionExecution, "forkHistory" | "assignment"> & ResumeCommitPoint): Promise<PublishedChildSessionExecution>
  prepareResume(input: {
    readonly assignment?: ChildAssignment
    readonly childSessionId: string
    readonly parentSessionId: string
    readonly parentConversationId: string
  }): Promise<{
    readonly ok: true
    readonly run: RunnableChildSessionRun
    readonly attempt: ChildSessionResumeAttempt
    /** The previous completed assignment's store position, unchanged across retries and Resume. */
    readonly assignmentAfter?: number
    /** Only a new assignment returns to the original dispatch budget. */
    readonly assignmentBudget?: TurnBudget
  } | { readonly ok: false; readonly error: string }>
  /** `maxTurns` is the budget that the continued run applies, which its
   *  `subagent.resumed` fact records. */
  publishResume(input: Omit<PublishChildSessionExecution, "runBinding" | "forkHistory" | "assignment"> & ResumeCommitPoint & { readonly expectedSeq: number; readonly maxTurns: TurnBudget }): Promise<PublishedChildSessionExecution>
}

/** The commit point of the Resume that a publication continues
 *  (`ResumeWindow.commit`, PI-AGENT-140). The authority calls it after its
 *  checks, just before its first durable write, so a Resume that its
 *  deadline withdrew changes nothing. */
interface ResumeCommitPoint {
  readonly commit?: () => void
}

export interface ChildSessionWork {
  /** Store positions delimiting assignments that accepted a publication report. */
  readonly publicationWindows: readonly { readonly start: number; readonly end: number }[]
  /** The runs as `readRuns` reads them. */
  readonly runs: readonly ChildSessionRun[]
  /** The active time that the child's session recorded over all of its runs,
   *  without the time it rested between them. Zero when none is recorded. */
  readonly activeMs: number
}

/** The runs of one child to read: the ones that new facts of the child name, and the ones named by id. */
export interface ChildRunSelection {
  readonly facts: readonly StoredFact[]
  readonly runIds: readonly string[]
}

export interface ModuleChildSessionHistory {
  /** Pull request URLs claimed in a publication handoff, before checking its result. */
  reportedPullRequests(input: { readonly [key: string]: unknown }): readonly string[]
  readonly factTypes: readonly string[]
  /** The types among them that end a run with a result. */
  readonly endFactTypes: readonly string[]
  /** Finds conservative candidate sessions whose latest execution marker is open. */
  openRunCandidates(dbFile: string): readonly string[]
  /** The retained child's persona identity, read once by the serving projection. */
  readAgentType(reader: AsyncEventStateReadSurface, sessionId: string): Promise<string | undefined>
  loadRuns(events: readonly StoredFact[]): readonly ChildSessionRun[]
  readRuns(reader: AsyncEventStateReadSurface, sessionId: string): Promise<readonly ChildSessionRun[]>
  /** The runs and the active time of each named child, from one read of
   *  every child. Unreadable history rejects only its own child's outcome. */
  readWorkOfEach(reader: AsyncEventStateReadSurface, sessionIds: readonly string[]): Promise<ReadonlyMap<string, PromiseSettledResult<ChildSessionWork>>>
  /** Records a resumable stop of the child's latest created run. */
  preparePaused(sessionId: string, childRunId: string, by: PausedBy): EventStoreAppend
  /** The runs of each named child of `parentSessionId`, from one held fold
   *  of the parent's children: every run of a child that maps to undefined,
   *  and the selected runs and attempts superseded by retries of the others. */
  readParentReconciliationRuns(reader: AsyncEventStateReadSurface, parentSessionId: string, children: ReadonlyMap<string, ChildRunSelection | undefined>): Promise<ReadonlyMap<string, {
    /** Direct calls keep their launch result. A waiting script follows retries until the first completion. */
    readonly runs: readonly (ChildSessionRun & { readonly isLaunchRun: boolean })[]
    readonly latestRunId: string | undefined
  }>>
  /** Keeps the fold that `readParentReconciliationRuns` advances for an open
   *  parent until the returned release, which is idempotent. */
  holdParentReconciliationRuns(reader: AsyncEventStateReadSurface, parentSessionId: string): () => void
  prepareCompleted(sessionId: string, input: {
    readonly childRunId: string
    readonly status: "completed" | "failed" | "cancelled" | "stopped"
    readonly isError: boolean
    readonly content: string
    readonly durationMs: number
  }): EventStoreAppend
  createAuthority(input: SessionStorePorts & {
    readonly manager: Pick<SessionManager, "allocateId" | "publishSubagent" | "read" | "publishActivation">
    readonly attachProjection?: AttachChildSessionProjection
  }): ChildSessionAuthority
}

/** The installed owner names the sessions whose control admission a fact changes. */
export interface ModuleSessionAdmission {
  affectedSessions(fact: StoredFact): readonly string[]
}

/** core: the normal coding surface, participates in explicit selection.
 *  ambient: runtime context, inspection, or settlement surfaces that an
 *  ordinary selected-tool allowlist does not remove.
 *  opt-in: requires explicit selection plus declared runtime dependencies. */
export type ToolExposureCategory = "core" | "ambient" | "opt-in"

/** What every tool factory receives: the request's kernel facts and the
 *  runtimes of the enabled modules, read through typed handles. */
export interface ToolDeps {
  readonly kernel: KernelToolDeps
  readonly modules: ModuleRuntimes
}

/** A tool's final form once every registration is constructed: the tool it
 *  settles on given the planned set, or the reason it withdraws. */
type RefinedTool =
  | {
    readonly tool: RuntimeTool
    readonly reason?: undefined
    /** A planned tool whose grant this tool also needs for nested dispatch. */
    readonly requiresGrant?: string
  }
  | { readonly tool?: undefined; readonly reason: string }

/** One namespace of code-only tools, by the name that starts the names of its tools. */
export interface CodeNamespace {
  readonly name: string
  /** One line for the system prompt, clean of line breaks and markup. */
  readonly description: string
  /** What the namespace says about the use of its tools, in full. Only a script that searches the namespace reads it. */
  readonly instructions?: string
}

/** Builds a tool over the request's final eligible set, after every other
 *  registration and every module's code-only tools are planned, with the
 *  namespaces the modules declare before their tools arrive. `denied` names
 *  refusal wrappers to exclude from this agent's discovery, not from the
 *  shared advertisement. `functions` holds the script-only registrations by
 *  function name. It reports tools it cannot carry as named omissions. */
export type DeferredToolFactory = (eligible: ReadonlyMap<string, RuntimeTool>, namespaces: readonly CodeNamespace[], denied?: ReadonlySet<string>, functions?: ReadonlyMap<string, ScriptFunction>) => {
  readonly tool: RuntimeTool
  readonly omissions: readonly { readonly name: string; readonly reason: string }[]
}

export interface ToolFactoryResult {
  readonly tool?: RuntimeTool
  /** The tool is omitted for this reason. */
  readonly reason?: string
  /** The tool's per-agent surface is missing. A tree-hosted runner advertises
   *  `tool` and refuses its call with `reason`; any other runner omits it with
   *  `reason`. The definition names no surface, so its bytes are the same
   *  whether the agent holds the surface (see `KernelToolDeps.treeHosted`). */
  readonly unusable?: { readonly tool: AdvertisedTool; readonly reason: string }
  /** Named sub-omissions a present tool reports, such as one input it cannot advertise. */
  readonly omissions?: readonly { readonly name: string; readonly reason: string }[]
  /** The modules whose part of the advertised tool, such as one input, this agent's calls are refused because the
   *  agent's own selection turned them off (`ToolExposurePlan.turnedOff`). */
  readonly turnedOff?: readonly ModuleId[]
  /** The registration's tool is built last, over the final eligible set. Its
   *  presence admits the modules' code-only tools, whose capability
   *  authority it becomes. One request plans at most one. */
  readonly deferred?: DeferredToolFactory
  /** Runs after every registration is constructed, with the planned set. */
  readonly refine?: (planned: ReadonlyMap<string, RuntimeTool>) => RefinedTool
}

/** What a tool is outside the engine. Settings, persona grants, the selected
 *  allowlist, clone inheritance, and the audit read the tool by its name, so
 *  one tool states this policy once, whatever registrations serve it. */
export interface ToolPolicy {
  /** What the tool does, for policy: workflow `toolScoping` grants and
   *  persona `excludeActions` read it. Clients never see it
   *  they render and group by the display action in the tool display
   *  registry, which can differ on purpose. */
  readonly action: ToolAction
  readonly category: ToolExposureCategory
  readonly cloneInheritance: "inherit" | "reconstruct"
  readonly learningReviewExecutable: boolean
  readonly semanticBundle: "file-media" | null
  readonly personaBaseline: boolean
  readonly personaOrder?: number
  readonly registryOrder: number
  /** Where a tree offers the tool in short form (ARCH-CONTEXT-038), which the tree's attendance and the agent's place
   *  fix: `always`, in every tree; `unattended`, to every agent of an unattended tree; `except-attended-root`, to
   *  every agent of an unattended tree and to every agent and side call below the root of an attended tree, which the
   *  tree's one agent host serves (`KernelToolDeps.treeHosted`), so only the root of an attended tree keeps the full
   *  form. `summary` is the one line that the short form carries; a line that names an optional
   *  capability renders from the tree check (ARCH-CONTEXT-033). Absent: always in full form. */
  readonly shortForm?: { readonly trees: "always" | "unattended" | "except-attended-root"; readonly summary: string | ((has: CapabilityCheck) => string) }
}

/** One executable form of a tool. Its id is the registration id that
 *  conversation history and the request audit record, so it never changes. */
export interface ToolRegistration<Capability extends string = string> {
  readonly capabilities: readonly Capability[]
  /** Offered directly only when the serving model selects this presentation contract. */
  readonly interactionContract?: ToolInteractionContract
  /** Another registration id of this tool to offer only to scripts when this one is selected. */
  readonly scriptSibling?: string
  /** Offers this registration only to scripts, as a function that a script calls by this name, such as `agent`. No
   *  agent gets it as a direct tool. It is admitted and granted as its declaration's tool, and its tool carries the
   *  name that the records of a call use, so a function that is a form of a direct tool shows as that tool, and one
   *  whose calls read differently, such as `fetch` of the shell tool, takes a name with a display of its own. Its
   *  description joins the script tool's own (ARCH-TOOLS-083). */
  readonly scriptFunction?: string
  /** Set for a script function whose result must reach its reader. The record of a successful call then waits until the
   *  script took the result, and a call whose script never took it is recorded as failed or interrupted. Without it,
   *  the record is written as soon as the call ends. */
  readonly recordsWhenTaken?: true
  /** The part of a script function's input that names a call to a reader. Live progress and the call list of a failed
   *  script show only that part, so data that the script passes stays with it. The call's own record keeps the whole
   *  redacted input. Without it, both show the whole input. */
  readonly callSummary?: (input: RuntimeToolInput) => RuntimeToolInput
  /** Whether a call that was cut before it had an outcome can run again, because it only reads. `input` is the recorded
   *  input of the call. A script that continues after a planned replacement repeats such a call. Without it, the script
   *  gets the cut call as one with an unknown outcome (ARCH-TOOLS-050). */
  readonly safeToRepeat?: true | ((input: Readonly<RuntimeToolInput>) => boolean)
  /** Provider-visible name when it differs from the registration id. */
  readonly exposedName?: string
  /** A shell registration's command and the absolute directory it runs in,
   *  so a rule judges a call, live or recorded, whatever input names this
   *  registration gives them. The tool's own execution starts in the same
   *  directory. Pure: it reads only the input and the execution directory.
   *  Undefined when the input carries no command string. */
  readonly shellCommand?: (input: Readonly<RuntimeToolInput>, executionCwd: string) => ShellCommand | undefined
  readonly create: (deps: ToolDeps) => ToolFactoryResult
}

/** A tool as its owner declares it: its policy once, and the registrations
 *  the serving model's interaction profile selects among. */
export interface ToolDeclaration<Capability extends string = string> extends ToolPolicy {
  readonly registrations: { readonly [registrationId: string]: ToolRegistration<Capability> }
}

/** One registry entry: a registration with the name and policy of its tool. */
export interface RegisteredTool<Capability extends string = ModuleId> extends ToolPolicy, ToolRegistration<Capability> {
  readonly tool: string
}

/** What a module contributes to the definition registry. `kind` names the kind of
 *  definition it serves, in the definition provenance vocabulary (`DefinitionKind`). */
export type DefinitionContribution =
  | { readonly kind: "skill"; readonly retainInstalled: true }
  /** `disabledTypes` reads the agent types that a configuration turns off (ARCH-STRUCTURE-044). */
  | { readonly kind: "agent"; readonly roles: true; readonly retainInstalled: true; readonly disabledTypes: (config: { readonly [section: string]: unknown }) => readonly string[] }
  | { readonly kind: "workflow" }
  /** A module-owned definition root. The registry loads its skills and retains
   *  its workflow directory for file brief resolution (ARCH-STRUCTURE-031). `requires` names the further modules that
   *  every method of the bundle needs, so each is hidden while one of them is off. */
  | { readonly kind: "bundle"; readonly root: string; readonly requires?: readonly ModuleId[] }
