import type { RepositoryObserver } from "../module-contract/module-seams.js"
import type { ProjectStateDir } from "../../infra/platform/files/project-state-directory.js";
import type { ConnectionState } from "../../infra/substrate/events/output-blocks.js";
import type { ChatInput } from "../../infra/substrate/events/chat-input.js";
import type { NotificationEpisodeInput } from "../../infra/substrate/events/notification-episode.js";
import type { SessionNoticeOperation } from "../../infra/substrate/events/session-notice.js";
import type { ProviderRequestOptions } from "../../infra/providers/llm/access/provider-options.js";
import type { ModelSpeed } from "../../infra/providers/llm/models/model-speed.js";
import type { ReasoningEffort } from "../../infra/providers/llm/models/models.js";
import type { AsyncEventStateReadSurface } from "../../infra/substrate/store/event-store-types.js";
import type { SessionFactWriter } from "../session/persistence/session-fact-writer.js";
import type { CommittedTree } from "../session/conversation/conversation-projection.js";
import type { HandoffRejection, HandoffToolSchema } from "./tools/sessions/handoff-tool-schema.js";
import type { InputSource, LogicalTurnStartedContext, TurnEndedContext, TurnParkedContext } from "../../infra/substrate/events/agent-loop-events.js";
import type { ProviderRequestAuditWriter } from "./llm/provider-request-audit.js";
import type { UsageSettlementContext } from "./request/usage/attempt-settlement.js";
import type { RequestPurpose } from "../../infra/providers/llm/usage/request-purpose.js";
import type { BackgroundExecutionOwner } from "./background-execution/background-execution-owner.js";
import type { AfterToolCallHook } from "./loop/tool-calls/agent-loop-tools.js";
import type { CacheRetention, RequestCaller, ServingAttempt, StreamEvent, TurnModelClient } from "./llm/types.js";
import type { ContentBlock, ConversationMessage } from "../../infra/providers/llm/conversation/conversation-message.js";
import type { SystemPromptTiers } from "./llm/system-prompt-tiers.js";
import type { PromptPrefixHold } from "./loop/turn/prompt-prefix-hold.js";
import type { ModelInteractionProfile } from "./request/prompt/model-interaction-profile.js";
import type { ModuleRuntimes } from "../../infra/definitions/modules/module-runtime.js";
import type { CapabilityAccess, ToolAttributionIdentity } from "./tools/types.js";
import type { RequestToolSurfaceOwner } from "./request/request-tool-surface.js";
import type { CurrentTurnInterruption } from "./loop/turn/run-lifecycle.js";
import type { LauncherScope } from "../../infra/process-supervisor.js";
import type { PersistentProcessClient } from "../../infra/supervision/persistent/persistent-process-manager.js";
import type { BridgedPersistentProcessClient } from "../../infra/supervision/persistent/persistent-process-bridge.js";
import type { ReadCommandEvidence, ReadToolResults } from "../../workflows/output-contract/evidence.js";
import type { StreamingEditValidationService } from "./tools/edit/streaming-edit-validation.js";
import type { ExecutionEnvironment, WorkCopy } from "./tools/environment/execution-environment.js";
import type { RestoredAgentWait } from "../session/conversation/turn-end-record.js";
import type { FinalizedCheckpointSwap } from "../session/conversation/tree/conversation-tree-writer.js";
import type { AgentRunTally, PersonWait, TurnModelCalls } from "./loop/agent-loop-state.js";

interface HandoffContent {
  [key: string]: unknown;
}

type UserMessageOrigin = "user" | "system";

/** What follows a context reset: the next model request (`continue`), or
 *  the input wait with no request (`park`), as after a /compact the person
 *  asked for while the session was parked. */
export type CompactionAfter = "continue" | "park";

/** Durable-compaction record boundary for the event-sourced path. Records each
 *  successful context reset so resume from the session tree reconstructs
 *  from the reset branch. `tokensBefore` is the runtime's pre-compaction
 *  estimate of the whole next prompt (read from the running token anchor).
 *  `additions` are the messages that open the fresh context, which the
 *  record commits with the reset; `after` says whether a request answers
 *  them. The returned messages (when present) end with the additions and
 *  replace the loop's working history with the tree's reconstruction. */
export type RecordCompaction = (input: {
  tokensBefore: number;
  additions: readonly ConversationMessage[];
  after: CompactionAfter;
  /** The loop waits for the person on the last turn's recorded turn end, so
   *  the reset carries that record past itself. Absent means false. */
  carryTurnEnd?: boolean;
  measureTokensAfter: (messages: readonly ConversationMessage[]) => number;
  /** Withdraws a voluntary reset before writer admission, never after acceptance. */
  signal?: AbortSignal;
}) => Promise<ReadonlyArray<ConversationMessage> | undefined>;

/** A prepared installation: the messages that open the fresh context, and
 *  the measure of a post-reset history, without mutating history before
 *  durable commit. */
export interface CompactionInstallation {
  readonly additions: readonly ConversationMessage[];
  /** Tokens of the whole next prompt over `messages`, which end with the additions. */
  measure(messages: readonly ConversationMessage[]): number;
  /** Installs the post-reset history. `recorded` says that `messages` are the
   *  durable record's reconstruction, which holds the additions already;
   *  otherwise the installation appends them. */
  install(messages: ConversationMessage[], recorded: boolean): Promise<number>;
}

export interface HistorySink {
  append(message: ConversationMessage, entryId?: string): void | Promise<void>;
  reserveId?: () => Promise<string>;
  releaseId?: (id: string) => void;
}

/** How the loop's conversation history is made durable. The sink is constructed
 *  for one of two durability shapes:
 *  - event-sourced (chat, workflow workers): every pushed message is appended
 *    to the durable conversation tree through `history`; compaction goes through
 *    `recordCompaction`.
 *    The agent runtime never imports session-tree modules; these callbacks are
 *    the boundary.
 *  - none: nothing outlives the loop. */
export interface AgentLoopPersistence {
  history: HistorySink;
  /** Validated source for a child fork when history has a durable authority. */
  captureCommittedForkMessages?: () => Promise<ReadonlyArray<ConversationMessage>>;
  /** Durably records that a person interrupted the running turn and returns
   *  the model-visible record, so the parked loop holds the same history a
   *  restarted one rebuilds from the tree. Absent where nothing outlives the
   *  loop. */
  recordInterruption?: () => Promise<ConversationMessage>;
  /** Durably appends a copy of the recorded turn end that waits for the
   *  person behind a compaction's exchange that made no reset, and returns
   *  it, or undefined when no such record waits. */
  carryTurnEnd?: () => Promise<ConversationMessage | undefined>;
  recordCompaction?: RecordCompaction;
  /** The durable tree as the storage that `history` writes holds it, so a
   *  reader at loop start folds no second copy of the conversation. Absent
   *  where no durable tree holds the history. */
  committedTree?: () => Promise<CommittedTree>;
}

/** Where the first turn's user message comes from:
 *  - `fresh`: the loop starts with no history and appends `instruction` as
 *    the first user message.
 *  - `continue`: the loop starts with `priorMessages`, which nothing has
 *    answered with a user message yet, and appends `instruction` as the next
 *    user message. A pre-start of a chat's next send seeds so, because the
 *    person's message that it stands for is not in the tree.
 *  - `resume`: `priorMessages` already end with the current turn's user
 *    message (chat and workers commit it to the tree before the runner
 *    starts), so the seed step is skipped. */
export type AgentLoopSeed =
  | { kind: "fresh" }
  | { kind: "continue"; priorMessages: ConversationMessage[] }
  | { kind: "resume"; priorMessages: ConversationMessage[] };

/** Where a maintenance runner starts. A maintenance runner starts from an
 *  already parked session to run a queued compaction or to hold the runtime
 *  for work under the session: its first compact or hold returns to the input
 *  wait instead of continuing the task. `personWait` is present when the
 *  session's last turn waits for the person, as an interrupt, an unexpected
 *  exit, or a stall leaves it. The loop then starts in that wait
 *  (`PersonWait`): it needs the person's message or Resume before a request,
 *  as a park after an interrupt does, and a message from another session or
 *  a background notification folds into history. */
export interface AgentLoopMaintenance {
  readonly personWait?: PersonWait;
}

interface AgentLoopLifecycle {
  /** The agent's handoff was admitted and its changes landed, so it reads no more input. */
  onHandoffStarted?: () => void;
  /** The changes of a corrected handoff were refused, so the agent reads input again (ARCH-SESSIONS-024). */
  onHandoffReopened?: () => void;
  /** A runtime-cut background wait, rebuilt from its committed tool batch. */
  readonly restoredWait?: RestoredAgentWait;
  /** The open wait of a running turn that a planned replacement cut
   *  (`continuedWaitOf`). The successor's Resume continues the turn, and
   *  this wait with it, where a person's Resume would end the wait. A run
   *  that continues the turn with no Resume input, as a child's
   *  continuation does, opens it before its first request. Input that
   *  starts the turn first supersedes the cut and drops it. */
  readonly continuedWait?: RestoredAgentWait;
  /** Set for a maintenance runner (`AgentLoopMaintenance`). */
  readonly maintenance?: AgentLoopMaintenance;
  onTurnEnded?: (ctx: TurnEndedContext) => void | Promise<void>;
  /** Fires after each tool batch settles, before the loop drains queued input:
   *  a runtime notice enqueued here reaches the next request with the batch's results.
   *  It does not fire in the save round of a planned compaction. */
  onToolBatchSettled?: () => void | Promise<void>;
  /** The gate where a child that lent its slot takes one again. It opens each cycle of the loop, whether the cycle then
   *  sends one model request, several, as an exhausted budget does, or none. It also opens each attempt of the cycle's
   *  request, because the calls of a response that failed have run before the attempt that repeats it. The loop waits
   *  only for a returned promise, and input and an abort that arrive meanwhile meet the cycle as usual. */
  requestGate?: () => Promise<void> | undefined;
  /** Fires after the loop installs its input wait reservation. Distinct from
   *  onTurnEnded, which fires for both the 'continue' and 'park' branches;
   *  this only fires when the loop is actually about to block. The bridge
   *  layers translate this into `agent.turn.parked` on the event bus. */
  onTurnParked?: (ctx: TurnParkedContext) => void | Promise<void>;
  /** Symmetric with onTurnParked: fires immediately after the input wait
   *  returns non-null input that the loop will consume. Bridge layers
   *  translate this into `agent.turn.resumed` on the event bus, which drives
   *  the idle → streaming transition on the entry. The loop consumes the
   *  input once a returned promise settles. */
  onTurnResumed?: () => void | Promise<void>;
  /** Brackets an account login wait outside the provider stream lifetime. */
  onLoginWait?: (waiting: boolean) => void;
  /** Fires when the loop consumes a queued/resumed message as a new logical
   *  model-input turn. Resume-seeded callers emit their own start event
   *  because the user message is already in priorMessages. */
  onLogicalTurnStarted?: (ctx: LogicalTurnStartedContext) => void;
}

export interface AgentLoopOptions {
  /** Stable model metadata and the fixed client used by direct loop callers.
   *  Runtime assembly replaces it at the wire boundary with the client pinned
   *  by `tools` for each request. */
  client: TurnModelClient;
  /** Profile captured with the initial runtime request. Direct loop callers omit it and resolve from `client`. */
  initialInteractionProfile?: ModelInteractionProfile;
  /** Attempt planned by the initial request admission. */
  initialPlannedAttempt?: ServingAttempt;
  /** One request-composition owner for modules, tools, prompt bytes, provider
   *  clients and planning, execution gates, and billing. */
  tools: RequestToolSurfaceOwner;
  /** Builds the request-stable prompt from the planned serving attempt, the
   *  one interaction profile captured for this request, and the history that
   *  the request sends, whose context the prompt is fixed for (ARCH-CONTEXT-044). */
  systemPrompt: SystemPromptTiers | ((attempt: ServingAttempt, profile: ModelInteractionProfile, messages: readonly ConversationMessage[]) => SystemPromptTiers | Promise<SystemPromptTiers>);
  /** The system-origin messages for the next request, decided from the history: the modules' standing-mode
   *  reminders (turn-reminders.ts), then the capability narrowing statement when one is due (capability-narrowing.ts),
   *  then the updates of the fixed system prompt (prompt-baseline.ts). */
  turnReminders?: (messages: readonly ConversationMessage[]) => Promise<readonly ConversationMessage[]>;
  /** False for a run whose requests state nothing about their host: neither the route's messages, such as the
   *  environment, nor the turn reminders join its history. */
  hostMessages?: false;
  /** A compaction replaced the history with a fresh context, whose next request renders its own fixed system prompt
   *  (ARCH-CONTEXT-044). */
  onContextReset?: () => void;
  /** Holds the first request of this run behind a sibling that writes the
   *  same cached prompt prefix. Only the runtimes of agents of a workflow carry it
   *  (prompt-prefix-hold.ts). */
  promptPrefixHold?: PromptPrefixHold;
  /** `null` is a respawn wake: valid only with a `resume` seed, where the
   *  mailbox holds the input this life exists to drain. */
  instruction: string | null;
  /** Standing context of the first logical turn. The first request records it once, as a system-origin entry after
   *  the turn reminders, and a reset records it again after its opening (ARCH-CONTEXT-042). A person turn ends it. */
  initialRequestContext?: string;
  /** Directory this loop's tools execute in when it starts. */
  executionCwd: string;
  /** `AgentOptions.currentExecutionCwd`: read at each use through `liveExecutionCwd`. */
  currentExecutionCwd?: () => string;
  /** What the agent works in (`RuntimeToolSurfaces.executionEnvironment`). */
  executionEnvironment?: ExecutionEnvironment;
  /** Runtime-owned advisory validator shared by every runner in this generation. */
  streamingEditValidation?: StreamingEditValidationService;
  /** Canonical directory that owns the project's durable state: memory, skill
   *  store, instructions, and the learning audits attributed to this project.
   *  Distinct from `executionCwd`, and never derived from it. */
  projectRoot: string;
  stateDir: ProjectStateDir;
  /** Startup-owned account root, passed unchanged to shell write policy. */
  userDataRoot: string;
  /** Canonical credential roots that linked descendants of a requested filesystem root cannot enter. */
  protectedTraversalRoots?: readonly string[];
  /** Validated handoff capture and its co-varying runtime behavior. */
  handoff?: {
    onContent: (content: HandoffContent) => void;
    /** The work copy that the agent's own launch opened, whose changes land before a handoff counts. An agent that shares
     *  its parent's copy has none, because only the parent's landing brings that work back (ARCH-SESSIONS-058). */
    workCopy?: WorkCopy;
    /** Receives each handoff that the tool refused. */
    onRejected?: (rejection: HandoffRejection) => void;
    readCommandEvidence?: ReadCommandEvidence;
    readToolResults?: ReadToolResults;
    schema?: HandoffToolSchema;
  };
  signal?: AbortSignal;
  /** Run-scoped disposal signal. Unlike signal, this survives turn interrupt/ESC. */
  disposalSignal?: AbortSignal;
  /** The host that owns this loop's background work (see `background` in
   *  AgentOptions): its kill signal, its task registry, and the lifetime
   *  every background dispatch is admitted into. Absent when no host owns any:
   *  the loop then has no background dispatch surface. */
  background?: BackgroundExecutionOwner;
  onEvent: (event: StreamEvent) => void;
  /** The run publishes no context measurement (`context_update`): its requests, such as a side question or a work
   *  summary, are not the conversation's own context. */
  hidesContextUsage?: boolean;
  onSystemMessage?: (message: string, level?: "info" | "error") => void;
  onNotice?: (operation: SessionNoticeOperation) => void;
  onNotification?: (episode: NotificationEpisodeInput) => void;
  onUserMessage?: (content: string | ContentBlock[], origin: UserMessageOrigin, identity?: Pick<ChatInput, "submissionIds" | "dispatchIds"> & { readonly backgroundNotificationIds?: readonly string[] }) => void;
  onTurnAssistantMessage?: (content: ContentBlock[], entryId?: string) => void;
  inputSource?: InputSource;
  /** Injects the park clock. Returns cleanup for the single wait expiry. */
  scheduleWaitExpiry?: (seconds: number, expire: () => void) => () => void;
  /** Complete after the bounded run reaches idle, even when its input source can park. `seal` accepts the final
   *  reply as the result and returns false when input arrived first, so the loop takes that input instead. */
  completeOnIdle?: { readonly seal?: ((finalReply: string) => boolean) | undefined };
  /** Enable reply reminders for a human-facing loop; child replies go to their dispatcher. */
  humanFacing?: boolean;
  persistence: AgentLoopPersistence;
  seed: AgentLoopSeed;
  /** Inherited words that remain selectable when the launch is outside the active window. */
  standingPersonWords?: string | undefined;
  lifecycle?: AgentLoopLifecycle;
  /** Used for fixed-selection calls without a request role. */
  reasoningEffort?: () => Promise<ReasoningEffort | undefined>;
  /** The run's own prompt-cache lifetime (`defaultCacheRetention`), before a provider policy replaces it. */
  cacheRetention?: CacheRetention;
  providerOptions?: ProviderRequestOptions;
  /** The speed of a fixed-selection call. A request role states its own. */
  speed?: ModelSpeed;
  maxLLMCalls?: number;
  /** The budget that replaces `maxLLMCalls` while the run is parked. */
  turnBudgetOverride?: () => TurnBudgetOverride | undefined;
  /** The model requests of the turn. The loop and the scripts of its calls count in it, so the budget trailer and the
   *  hard cap read one count across the runs that recovery starts. */
  modelCalls?: TurnModelCalls;
  requestCaller?: RequestCaller;
  /** Counts the loop keeps for the run's completion record. */
  tally?: AgentRunTally;
  /** Stable provider session identity of this run: session headers, provider
   *  connection lifetime, and audit. Never a durable conversation or session
   *  identity, and never the prompt-cache key. */
  providerSessionKey: string;
  /** The prompt-cache group of every request of this run: the chat tree whose
   *  agents and side calls share a prefix (`StreamOptions.promptCacheKey`). */
  promptCacheKey: string;
  /** Durable Flywheel session identity when this run belongs to one. */
  sessionId?: string;
  /** Stable directory scope for saved tool output. */
  artifactScopeId: string;
  /** Stable scope for remote search result references. */
  retrievalSessionId: string;
  /** Session-scoped scratchpad directory (`<sessionDir>/scratch`). Threaded
   *  into the tool context and rendered into the system prompt; disposable
   *  agent workspace, never a read substrate. */
  scratchDir?: string;
  /** Scoped checkpoint authority, independent of the current conversation branch. */
  checkpoint?: import("../session/conversation-records/conversation-checkpoint.js").ConversationCheckpointOwner;
  /** The recorded brief of an unattended agent, which every reset opening
   *  restates (PI-AGENT-089). Read once per reset; absent or undefined omits it. */
  standingBrief?: () => Promise<import("../session/conversation/tree/brief-entry.js").StandingBrief | undefined>;
  /** The bounded text that the enabled modules add to every reset opening. It
   *  only reads, because the loop also calls it to measure a fresh context
   *  that it does not open. Absent or undefined omits it. */
  resetContribution?: () => Promise<string | undefined>;
  /** Launch authority handed to the tool context. See AgentOptions. */
  launcher?: LauncherScope;
  /** The runtimes of this runner's enabled modules, handed to the tool context. See ToolContext. */
  moduleRuntimes?: ModuleRuntimes;
  repositoryObservers?: () => readonly RepositoryObserver[];
  persistentProcesses?: PersistentProcessClient | BridgedPersistentProcessClient;
  allowPersistentProcesses?: () => boolean | Promise<boolean>;
  afterToolCall?: AfterToolCallHook;
  /** Provider request audit boundary. Records the exact prompt, tool surface,
   *  model request, response id, and failure outcome for each streamed turn. */
  requestAudit?: ProviderRequestAuditWriter;
  /** In-memory request attribution registry. Admission consumes each identity once. */
  requestAttribution?: {
    resolve(requestId: string): ToolAttributionIdentity | undefined;
    retire(requestId: string): void;
  };
  sessionEventWriter?: SessionFactWriter;
  usageSettlement?: UsageSettlementContext;
  /** Why Flywheel sends this run's requests (`requestPurposeOf`). Absent for a run that is a conversation, whose
   *  requests name a purpose only while they save a checkpoint for a compaction. */
  requestPurpose?: RequestPurpose;
  /** The shared runtime event store; tools writing non-session aggregates
   *  funnel through its single writer lane instead of opening a connection. */
  sessionEventStore?: AsyncEventStateReadSurface;
  sessionEventReader?: AsyncEventStateReadSurface;
  /** Capability boundary handed to every tool call of this loop (ARCH-RUNTIME-066, ARCH-RUNTIME-068).
   *  Absent in a realm that owns no capability policy. */
  capabilityAccess?: CapabilityAccess;
  conversationId?: string;
  /** Tool-use id this loop's runner nests under; see ToolContext.parentToolUseId. */
  parentToolUseId?: string;
  /** Host-owned durability barrier: commit the pending turn to the branch. */
  flushCanonicalMessages?: (
    protectedToolUseIds?: ReadonlySet<string>,
    finalizedCheckpointSwaps?: readonly FinalizedCheckpointSwap[],
  ) => Promise<void>;
  /** Wait until runtime display facts emitted before model-history settlement are durable. */
  awaitDurableFacts?: () => Promise<void>;
  waitForEventCapacity?: (signal?: AbortSignal) => void | Promise<void>;
  onConnectionState?: (state: ConnectionState) => void;
  currentTurn?: CurrentTurnInterruption;
}

/** Why the loop exited. Every return site states its own reason; nothing
 *  downstream reconstructs liveness from side-channel flags.
 *  - `completed`: the closure condition was satisfied (oneshot model yield,
 *    or a required handoff was written).
 *  - `budget_exhausted`: the hard LLM-call cap forced a final summary turn.
 *  - `context_overflow`: reactive overflow recovery was exhausted.
 *  - `aborted`: the durable runner signal fired (runner.abort / session end).
 *  - `interrupted`: the per-turn interrupt fired and the loop has no park
 *    destination (no inputSource), so it exited instead of waiting.
 *  - `input_closed`: the parked wait yielded null while the durable signal was
 *    still live. Input sources only resolve null on abort, so outside tests
 *    with hand-rolled sources this indicates a broken input source.
 */
export type AgentLoopTerminal =
  | { kind: "completed" }
  | { kind: "budget_exhausted" }
  | { kind: "context_overflow" }
  | { kind: "aborted" }
  | { kind: "interrupted" }
  | { kind: "input_closed" };

/** A turn budget that an explicit Resume gave a parked run (PI-AGENT-139).
 *  `revision` grows with each replacement, so the loop adopts each one once.
 *  `calls` is the most model calls that the run may make from the call
 *  where the loop adopts it; undefined is no cap. */
export interface TurnBudgetOverride {
  readonly revision: number;
  readonly calls: number | undefined;
}
