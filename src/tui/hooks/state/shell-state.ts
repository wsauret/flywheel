import { createBackgroundIndexFollower, type BackgroundIndexView } from "./create-background-index.js"
import type { Accessor } from "solid-js"
import { batch, createContext, createEffect, createMemo, createSignal, on, onCleanup, untrack, useContext } from "solid-js"
import type { BackoffOptions } from "../../../infra/timing/backoff.js"
import { errorMessage as extractErrorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ToolStreamingText } from "../../../infra/substrate/events/output-blocks.js"
import type { OutputView } from "../../../protocol/transcript/output-protocol-types.js"
import type { OutputTranscriptCache, OutputTranscriptView } from "../../transcript/transcript-store/output-transcript-cache-types.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { keepEqual, shownOf, type Held } from "../../../protocol/runtime/reading.js"
import type { BudgetView } from "../../../protocol/session/budget-protocol-types.js"
import { waitingSessionsCursor, type PendingQuestionView, type WaitingSessionsView } from "../../../protocol/session/question-protocol-types.js"
import { foldUnreadChatsPatch, unreadChatsCursor, type UnreadChatsView } from "../../../protocol/session/unread-protocol-types.js"
import { holdGitDirectories, type HeldGitView } from "../../../protocol/git/held-git-directories.js"
import type { ListedTurns } from "../../../protocol/client/session/session-list-groups.js"
import { noticeText, selectPrimarySessionNotice, sessionNoticeChannel, type SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { createToastPresenter } from "../../context/toast-presenter.js"
import type { RuntimeChatDefault, SessionCatalogError, SessionCatalogRow, SessionInputMode, SessionRow, AttachedRuntimeClient, RuntimeClient, RuntimeHealth, RuntimeStartupStatus } from "../../../protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"
import type { StatusView } from "../../../protocol/session/status-protocol-types.js"
import type { UpdateStatusView } from "../../../protocol/runtime/update-protocol-types.js"
import type { RuntimeModulesView } from "../../../protocol/runtime/module-protocol-types.js"
import type { RuntimeConfigValues } from "../../../protocol/settings/runtime-config-protocol-types.js"
import { gitAiAttributionCursor, type GitAiAttributionStatus } from "../../../protocol/git/git-ai-attribution-protocol-types.js"
import { gitCursor, type GitView } from "../../../protocol/git/git-protocol-types.js"
import type { RuntimeIdentity } from "../../../protocol/client/runtime/runtime-identity.js"
import type { CommandCatalogReadiness } from "../../../protocol/client/commands/slash-route.js"
import { commandUsageCursor, type CommandUsageView } from "../../../protocol/commands/command-usage-protocol-types.js"
import type { BuiltInCommandDescriptor, OffCommandDescriptor } from "../../../protocol/commands/command-catalog-protocol-types.js"
import type { SessionLifecycleState } from "../../../orchestration/session/metadata/types.js"
import type { RuntimeDomainIntakeBindings } from "../../../protocol/rpc/runtime-delivery-policy.js"
import { createHeldView } from "../../../protocol/client/runtime/held-view.js"
import { selectNeedsYou, type NeedsYou } from "../../../protocol/client/session/needs-you.js"
import { chatMarks, type ChatMark } from "../../components/notices/chat-marks.js"
import { agentsHeader, runningCommandCount, type AgentsHeader } from "../../../protocol/client/work/background-index.js"
import { childCardStatus, type ChildCardStatus } from "../../../protocol/client/work/session-controls.js"
import { runtimeHealth as deriveRuntimeHealth } from "../../../protocol/client/runtime/runtime-health.js"
import { createOutputTranscriptCache } from "../../transcript/transcript-store/create-output-transcript-cache.js"
import { createBudgetCache } from "./sessions/create-budget-cache.js"
import { createModuleDomainIntakes, ensureModuleSessionDomains, type ModuleDomainIntakes } from "./domains/create-module-domain-intakes.js"
import { createQuestionCache } from "./sessions/create-question-cache.js"
import { createUpdateStatusCache } from "./runtime/create-update-status-cache.js"
import { PROJECT_OPEN_MUTATIONS } from "../../../protocol/modules.js"
import { createModuleCache } from "./domains/create-module-cache.js"
import { createCommandCatalog } from "./create-command-catalog.js"
import { createSessionCatalog, type SessionCatalog } from "./create-session-catalog.js"
import { createStatusCache } from "./sessions/create-status-cache.js"
import { createAuthStatusCache } from "./create-auth-status-cache.js"
import { createRoleCache } from "./sessions/create-role-cache.js"
import { createRuntimeHealth } from "./runtime/create-runtime-health.js"
import { createRuntimeStartupStatus } from "./runtime/create-runtime-startup-status.js"
import { createBackgroundHydration } from "../transcript/create-background-hydration.js"
import { RESIDENT_BLOCK_BUDGET } from "../../transcript/transcript-store/output-transcript-cache-types.js"
import { sessionLoadFailure } from "../../adapters/session-load-failure.js"
import { withSnapshotHydrationLimit } from "./sessions/snapshot-hydration-limit.js"
import { createTranscriptVisibilityRefresh } from "../transcript/create-transcript-visibility-refresh.js"
import { createSettingsStore, type SettingsStore } from "./create-settings-store.js"
import type { RuntimeConfigCache } from "./runtime/create-runtime-config-cache.js"
import { createSessionSurface, type SessionSurface } from "./sessions/create-session-surface.js"
import { createSessionDetailCache, type SessionDetailCache } from "../../adapters/session-detail-cache.js"
import { isEmptyNewChat } from "./session-empty-state.js"
import type { SpinnerStatusSource } from "../../components/activity/create-spinner-status.js"
import { providerSetup } from "../../../protocol/client/providers/provider-setup.js"
import { sessionModelLabel, UNREAD_MODEL_LABEL } from "./active-model-label.js"
import type { ForegroundTarget, ProjectPlace } from "../../terminal/terminal-places.js"

interface StreamingToolTextById {
  [toolUseId: string]: ToolStreamingText
}

type AgentState = "idle" | "active"

/** The configuration values the shell displays. Each reads the settings
 *  store's published view, with the setting's reset value in force until the
 *  first view. */
interface ShellDisplay {
  readonly showBuild: boolean
  readonly fontTipDismissed: boolean
  readonly showThinking: boolean
  readonly diffColors: RuntimeConfigValues["diffColors"]
  readonly sessionListSide: RuntimeConfigValues["sessionListSide"]
  readonly reduceMotion: boolean
  /** Undefined until the first view: the context gauge waits for the
   *  person's threshold instead of measuring against a default. */
  readonly compactionThreshold: number | undefined
}

/** Pure reactive state: signals and derived memos. */
export interface ShellSignals {
  spinnerStatusSource: SpinnerStatusSource
  /** The background indexes of the foreground session and of the child
   *  session whose work a child viewer lists. */
  backgroundIndex: BackgroundIndexView
  agentState: Accessor<AgentState>
  /** Whether the foreground session has something an Interrupt cuts now:
   *  a running turn or agent, or a park on background work. Escape, the
   *  prompt hint, and every Interrupt control read this one rule. */
  interruptible: Accessor<boolean>
  /** True while the foreground runner is parked waiting on background work
   *  (an explicit wait on a backgrounded command, or subagents at park time).
   *  A working agent alone does not signal a park. */
  waitingOnBackgroundWork: Accessor<boolean>
  /** Active background commands projected for the foreground session. */
  /** How many commands of the foreground session's agents list run. */
  runningCommands: Accessor<number>
  /** What the prompt bar says about the foreground session's Agents tab, or undefined when it is empty. */
  agentsHeader: Accessor<AgentsHeader | undefined>
  /** The single foreground transcript read surface OutputWindow renders. Live
   *  deltas and derived-history range reads both write into this one transcript store. */
  outputTranscript: Accessor<OutputTranscriptView>
  /** Per-session output from the transcript store. Undefined until the first
   *  output patch; a session with no output cannot be blocked. */
  outputView: (sessionId: string) => OutputView | undefined
  /** Undefined until the session's first status snapshot or patch. */
  statusView: (sessionId: string) => StatusView | undefined
  /** Undefined until the session's first budget snapshot or patch. */
  budgetView: (sessionId: string) => BudgetView | undefined
  /** Every module domain in the protocol registry, by domain name. A module's
   *  terminal home reads its own through a `DomainReader`; the shell names none. */
  modules: ModuleDomainIntakes
  /** The listed chats that need the person, questions first and then the
   *  chats that stopped unread, and the listed chats with unread messages:
   *  the one source of every such row, mark, and count (ARCH-PROTOCOL-068,
   *  ARCH-PROTOCOL-072). Closed chats are included. */
  needsYou: Accessor<NeedsYou>
  /** The latest turn time of each chat, which orders the session list
   *  (PI-INTERACTION-189), undefined until the first read of the unread set
   *  answers and when it failed. */
  chatTurns: Accessor<ListedTurns>
  /** The mark that a chat's tab and row carry, from `needsYou`. */
  chatMark: (sessionId: string) => ChatMark | undefined
  /** Session role assignments from the ordered roles cache. */
  roleView: (sessionId: string) => RoleAssignmentView | undefined
  /** Starts following ordered role cursors in one batched snapshot. */
  ensureRoleViews: (sessionIds: readonly string[]) => void
  /** Starts following the role and status cursors of the children that
   *  cards show, each in one batched snapshot. */
  ensureChildViews: (sessionIds: readonly string[]) => void
  /** What a child waits on for its card, read from its status, with the
   *  session whose transcript shows the card as its parent. */
  childStatus: (childSessionId: string, parentSessionId: string) => ChildCardStatus
  /** Whether the runtime answers this terminal. Recovery is never a state
   *  here; only a fault, which the shell shows with its remedy. */
  runtimeHealth: Accessor<RuntimeHealth>
  /** Blocking startup work or startup failure, for the pre-ready viewport.
   *  Null once the runtime connects. */
  startupStatus: Accessor<RuntimeStartupStatus | null>
  /** The auth of the chat in front, as `AuthStatusCache.view` states it. */
  auth: Accessor<Held<RuntimeAuthView>>
  refreshAuth: () => Promise<void>
  /** The runtime's update state and effective auto-install policy, from the
   *  one workspace projection. Undefined until its first snapshot; the shell
   *  keeps no copy of the policy. */
  updateStatus: Accessor<UpdateStatusView | undefined>
  /** The runtime's optional-capability selection, the derived Workflows mode,
   *  and any configuration error, from the one workspace projection. Undefined
   *  until its first snapshot; the shell holds no selection of its own. */
  moduleSelection: Accessor<RuntimeModulesView | undefined>
  /** Whether the terminal pages the desktop: the desktop switch is on and
   *  the module that claims it is in force. */
  desktopPaging: Accessor<boolean>
  /** Whether a live alert belongs in the same list as the aggregate status. */
  listed(sessionId: string): boolean
  display: ShellDisplay
  gitAiAttribution: Accessor<GitAiAttributionStatus | undefined>
  /** Reads the branch for a session, or the project directory before its row is known. */
  branch(sessionId?: string): string | undefined
  /** Whether that branch is the last known one, which the service has not read again. */
  branchUpdating(sessionId?: string): boolean
  /** A session's catalog row, or the held detail row of a session the
   *  catalog does not list, such as a child. */
  sessionRow(sessionId: string): SessionRow | undefined
  /** The model the foreground session serves, or the new-chat default without
   *  a session or an assignment. An ellipsis while the session's is not read. */
  activeModelLabel: Accessor<string | undefined>
  /** Slash token -> lifetime use count, account-global, as the runtime publishes it. */
  commandUsage: Accessor<ReadonlyMap<string, number>>
  /** Built-in command metadata contributed by enabled capability modules. */
  builtInCommands: Accessor<readonly BuiltInCommandDescriptor[]>
  /** Commands that only a turned-off module provides, for their refusal only. */
  offCommands: Accessor<readonly OffCommandDescriptor[]>
  /** The catalog publication the rendered built-in roster came from. */
  commandCatalogRevision: Accessor<number>
  sessionCatalogRows: Accessor<readonly SessionCatalogRow[]>
  sessionCatalogErrors: Accessor<readonly SessionCatalogError[]>
  /** The rows the Sessions list shows: every catalog row except the
   *  foreground's empty new chat, which its tab already stands for, and the
   *  chats in `pendingDiscards`. */
  listedSessions: Accessor<readonly SessionCatalogRow[]>
  /** The sessions that the Sessions list leaves out: the empty new chat in
   *  front, and each chat whose discard waits on the runtime. */
  hiddenSessions: Accessor<ReadonlySet<string>>
  /** The empty chats whose discard this terminal requested and the runtime
   *  has not answered. Navigation treats them as gone: the tab bar, tab
   *  switching, close fallback, activation, and the Sessions list skip them.
   *  Tab membership and runner holds keep them, so a chat the runtime keeps
   *  returns to its place. */
  pendingDiscards: Accessor<ReadonlySet<string>>
  /** How many sessions the Sessions list shows. */
  sessionCount: Accessor<number>
  /** The account projection's exact resolved assignment for a new chat. */
  chatDefault: Accessor<RuntimeChatDefault>
  /** The serving backend's identity, from the attach and then each snapshot. */
  runtimeIdentity: Accessor<RuntimeIdentity | undefined>
  /** True after the first complete session catalog snapshot is applied. */
  catalogReady: Accessor<boolean>
  streamingToolText: Accessor<Readonly<StreamingToolTextById>>
  sessionNotices: Accessor<readonly SessionNotice[]>
  /** Progress notices for the spinner status line. */
  statusNotice: Accessor<SessionNotice | null>
  sessionShortTitle: Accessor<string>
  foregroundId: Accessor<string | undefined>
  foregroundTarget: Accessor<ForegroundTarget | undefined>
  setForegroundTarget: (value: ForegroundTarget | undefined) => void
  setForegroundId: (value: string | undefined) => void
  /** Write count of the terminal's front, whichever project it moves to. It advances on every write,
   *  including a same-value one, so an asynchronous caller that captured it at
   *  dispatch can tell "still my selection" from "the user chose again". */
  foregroundRevision: Accessor<number>
  /** The selected session's catalog row. Live rows carry current statistics;
   *  inactive rows retain their final durable statistics. */
  foregroundSummary: Accessor<SessionRow | null>
  /** The selected session's live status: whether a turn runs now. */
  foregroundStatus: Accessor<StatusView | undefined>
  sessionKind: Accessor<"chat" | "subagent" | "workflow-agent" | null>
  /** Canonical prompt-routing contract from the session catalog. It is
   *  available before the asynchronous detailed session view loads. */
  sessionInputMode: Accessor<SessionInputMode | null>
  sessionState: Accessor<SessionLifecycleState | null>
  /** The project directory the runtime opened. Project identity only. */
  projectRoot: Accessor<string>
  projectShell: SessionCatalog["projectShell"]
  /** Execution directory of the selected session, from its own metadata, so an
   *  inactive or historical session reports where it actually ran. Null when no
   *  session is selected: the shell never substitutes its own directory. */
  sessionExecutionCwd: Accessor<string | null>
  pendingQuestion: Accessor<PendingQuestionView | undefined>
  compactionStartedAt: Accessor<number | null>
  /** Wall-clock now, ticked every second. Drives elapsed-time displays. */
  now: Accessor<number>
  /** Cumulative active time of the foreground session. Ticks while the
   *  active-clock anchor (streamingStartedAt) is set — streaming or parked
   *  waiting on subagents — and stays put when it is the user's turn. */
  elapsed: Accessor<number | undefined>
}

export interface ShellServices {
  /** Starts the readings that wait for the first frame and runtime
   *  readiness: the background indexes of the foreground session and the open tabs. */
  startDeferredReadings: () => void
  showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => void
  seedSessionCatalogRow: (row: SessionCatalogRow) => void
  /** Adds a chat to `pendingDiscards` when its discard request goes out, and
   *  answers the call that settles it. Settling with `removed` true drops the
   *  chat's catalog row in the same update, because the reply can arrive
   *  before the ordered removal patch; settling with false restores it. Each
   *  chat settles on its own. Neither changes the foreground. */
  beginDiscard: (sessionId: string) => (removed: boolean) => void
  startKnownEmptyTranscript: OutputTranscriptCache["startKnownEmpty"]

  /** The command layer's response to OutputWindow's onNearEdge: page the
   *  foreground transcript toward the approached edge. OutputWindow never pages
   *  itself - it is a render boundary that only signals the direction. */
  pageForegroundOutput: SessionSurface["pageOutput"]
  /** Re-reads the command catalog whole, after the runtime refused a stale revision. */
  refreshCommandCatalog: () => Promise<void>
  /** Whether the command catalog has arrived, for routing a slash command typed before it. */
  commandCatalogReadiness: CommandCatalogReadiness
  appService: Pick<RuntimeClient, "query" | "dispatch">
  /** The bulkheaded client that background reads go through, so they never
   *  take every call slot from a person's action. */
  hydration: Pick<RuntimeClient, "query">
  createSessionSurface: (sessionId: Accessor<string | undefined>) => SessionSurface
  /** Any session's resident transcript and disclosure intent, which a
   *  terminal hands to the build that replaces it. */
  transcripts: Pick<OutputTranscriptCache, "visibleRange" | "disclosures" | "setDisclosure" | "isCurrent" | "residentStore">
  /** Any session's held detail row, for a reader that names a session no
   *  surface shows. */
  sessionDetails: Pick<SessionDetailCache, "retain" | "view">
  /** The settings view and writes over the runtime configuration. */
  settings: SettingsStore
  /** Registers a reader of the transcript cache's adoption and change notices
   *  until the returned release runs. The readers use this state, so they
   *  register after it exists; no notice arrives before the first output read. */
  observeOutput(observer: TranscriptCacheObserver): () => void
}
export interface ShellState { readonly signals: ShellSignals; readonly services: ShellServices }

type TranscriptCacheObserver = Pick<Parameters<typeof createOutputTranscriptCache>[0], "onBlocksAdopted" | "onTranscriptChange">

const ShellStateContext = createContext<ShellState>()
/** Gives the shell's owners the one shell state that the shell creates. */
export const ShellStateProvider = ShellStateContext.Provider

export function useShellState(): ShellState {
  const state = useContext(ShellStateContext)
  if (state === undefined) throw new Error("The shell state is read outside its provider")
  return state
}


function createGitAiAttributionCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }) {
  const [status, setStatus] = createSignal<GitAiAttributionStatus | undefined>()
  const held = createHeldView<GitAiAttributionStatus>({
    client: deps.appService,
    cursor: gitAiAttributionCursor(),
    read: async () => {
      const snapshot = await deps.appService.query({ type: "gitAiAttributionSnapshot" })
      return { view: snapshot.status, position: snapshot.snapshotPosition }
    },
    adopt: (payload) => (payload.kind === "gitAiAttribution.changed" ? payload.status : undefined),
    changed: (next) => setStatus(next),
    label: "Git AI attribution status",
  })
  onCleanup(held.dispose)
  return { status }
}

/** The Git state of each directory as last read, held by the rule of `holdGitDirectories`. */
function createGitCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }) {
  const [view, setView] = createSignal<HeldGitView>({ directories: {} })
  const held = createHeldView<GitView>({
    client: deps.appService,
    cursor: gitCursor(),
    read: async () => {
      const snapshot = await deps.appService.query({ type: "gitSnapshot" })
      return { view: snapshot.git, position: snapshot.snapshotPosition }
    },
    adopt: (payload) => (payload.kind === "git.changed" ? payload.git : undefined),
    changed: (next) => setView((last) => holdGitDirectories(last, next)),
    label: "Git",
  })
  onCleanup(held.dispose)
  return { view }
}

/** The project's sessions that wait on a question, held live. Undefined
 *  until the first read answers. */
function createWaitingSessionsCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }) {
  const [view, setView] = createSignal<WaitingSessionsView | undefined>()
  const held = createHeldView<WaitingSessionsView>({
    client: deps.appService,
    cursor: waitingSessionsCursor(),
    read: async () => {
      const snapshot = await deps.appService.query({ type: "waitingSessionsSnapshot" })
      return { view: snapshot, position: snapshot.snapshotPosition }
    },
    adopt: (payload) => (payload.kind === "waitingSessions.changed" ? payload : undefined),
    changed: (next) => setView(next),
    label: "waiting sessions",
  })
  onCleanup(held.dispose)
  return { view }
}

/** The project's stopped unread chats and chats with unread messages, held
 *  live. Undefined until the first read answers. */
function createUnreadChatsCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }) {
  const [view, setView] = createSignal<UnreadChatsView | undefined>()
  const held = createHeldView<UnreadChatsView>({
    client: deps.appService,
    cursor: unreadChatsCursor(),
    read: async () => {
      const snapshot = await deps.appService.query({ type: "unreadChatsSnapshot" })
      return { view: snapshot, position: snapshot.snapshotPosition }
    },
    // A patch folds into the view that the snapshot read, which it follows.
    adopt: (payload, _position, current) => (payload.kind === "unreadChats.changed" && current !== undefined ? foldUnreadChatsPatch(current, payload) : undefined),
    changed: (next) => setView(next),
    label: "unread chats",
  })
  onCleanup(held.dispose)
  const turns = (): ListedTurns => view()?.turns
  return { view, turns }
}

function createCommandUsageCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }) {
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  const held = createHeldView<CommandUsageView>({
    client: deps.appService,
    cursor: commandUsageCursor(),
    read: async () => {
      const snapshot = await deps.appService.query({ type: "commandUsageSnapshot" })
      return { view: snapshot.usage, position: snapshot.snapshotPosition }
    },
    adopt: (payload) => (payload.kind === "commandUsage.changed" ? payload.usage : undefined),
    changed: (usage) => setCounts(new Map(usage.uses.map((use) => [use.name, use.count]))),
    label: "command usage",
  })
  onCleanup(held.dispose)
  return { counts }
}

export function createShellState(deps: {
  /** The protocol boundary. Migrated session-domain reads (lifecycle, notices,
   *  title, input mode) flow from its snapshot+patch cache; live and historical output
   *  share the one transcript store, and status/budget/workflow-view each use their own cache. */
  appService: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane" | "watchOutput">
  runtimeConfig: RuntimeConfigCache
  /** Wall-clock now, ticked once per second. Owned by the composition root so
   *  test setups can supply a static accessor and skip the tick-pool context. */
  now: Accessor<number>
  /** Project identity from the startup selection, which seeds the display until
   *  the runtime reports the project root it opened (ARCH-DIRECTORIES-009). */
  projectRoot: string
  /** This project's part of the terminal's tabs and front. */
  place: Pick<ProjectPlace, "target" | "targets" | "revision" | "setTarget">
  showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => void
  /** Override the transcript recovery retry schedule at the composition boundary. */
  transcriptRecoveryBackoff?: BackoffOptions
  /** The identity of the service the terminal's attach reached, which the
   *  welcome card shows before the first catalog snapshot. Never rejects. */
  attachedIdentity?: Promise<RuntimeIdentity | undefined>
}): ShellState {
  // Bulkhead: cache hydration fans out per session and must not occupy every
  // worker RPC slot; interactive calls stay unqueued (see snapshot-hydration-limit.ts).
  const toasts = createToastPresenter(deps.showToast)
  const hydration = withSnapshotHydrationLimit(deps.appService)
  /** Compile-time intake gate: every protocol cursor domain must bind to a live
   *  receiver or be explicitly query-only. New domains use a per-session cache
   *  or the transcript store rather than a bespoke hook. */
  const { target: foregroundTarget, revision: foregroundRevision, setTarget: setForegroundTarget } = deps.place
  const foregroundId = createMemo(() => {
    const target = foregroundTarget()
    return target?.kind === "session" ? target.sessionId : undefined
  })
  const tabIds = createMemo(() => deps.place.targets().flatMap((target) => target.kind === "session" ? [target.sessionId] : []))
  function setForegroundId(value: string | undefined): void {
    setForegroundTarget(value === undefined ? undefined : { kind: "session", sessionId: value })
  }

  const settings = createSettingsStore(deps.runtimeConfig, deps.appService)
  const publishedValues = (): RuntimeConfigValues | undefined => {
    const state = settings.publication()
    return state.kind === "ready" ? state.view.values : undefined
  }
  const display: ShellDisplay = {
    get showBuild() { return settings.values.showBuild },
    get fontTipDismissed() { return publishedValues()?.fontTipDismissed ?? false },
    get showThinking() { return settings.values.showThinking },
    get diffColors() { return settings.values.diffColors },
    get sessionListSide() { return settings.values.sessionListSide },
    get reduceMotion() { return settings.values.reduceMotion },
    get compactionThreshold() { return publishedValues()?.proactiveCompactionThreshold },
  }
  const outputObservers = new Set<TranscriptCacheObserver>()

  const moduleIntakes = createModuleDomainIntakes({ appService: deps.appService, hydration })
  const sessionCatalog = createSessionCatalog({ appService: deps.appService, projectRoot: deps.projectRoot, attachedIdentity: deps.attachedIdentity })
  const intake = {
    background: createBackgroundIndexFollower({ client: deps.appService, hydration, foregroundId, tabIds }),
    session: sessionCatalog,
    // ONE output store: the same transcript cache owns the live delta intake and the
    // derived-history range reads. There is no separate projector and no cross-store bridge --
    // a live snapshot/delta and a paged range both write the one block list it holds.
    output: createOutputTranscriptCache({
      appService: deps.appService,
      onBlocksAdopted: (sessionId, blocks, window, via) => { for (const observer of outputObservers) observer.onBlocksAdopted?.(sessionId, blocks, window, via) },
      onTranscriptChange: (sessionId, change) => { for (const observer of outputObservers) observer.onTranscriptChange?.(sessionId, change) },
      // A real millisecond clock, NOT deps.now (the 1s-ticked display clock):
      // the cache forwards `now` to the live intake's 16ms frame batching, and a
      // second-quantized clock broke its flush-when-idle fast path (and made
      // every cache read that touches `now` a reactive subscriber of the ticker).
      now: () => Date.now(),
      activeSessions: () => new Set(sessionCatalog.rows().filter((row) => row.lifecycleState === "active").map((row) => row.id)),
      // The first reads can start before the config arrives. They ask for the text,
      // because a refresh reads only the tail again and leaves older pages blank.
      includeThinkingContent: () => publishedValues()?.showThinking ?? true,
      ...(deps.transcriptRecoveryBackoff ? { recoveryBackoff: deps.transcriptRecoveryBackoff } : {}),
    }),
    status: createStatusCache({ appService: hydration }),
    session_detail: createSessionDetailCache(hydration, deps.appService),
    budget: createBudgetCache({ appService: hydration }),
    question: createQuestionCache({ appService: hydration }),
    roles: createRoleCache({ appService: hydration }),
    runtime: createRuntimeHealth({ appService: deps.appService }),
    auth: createAuthStatusCache({
      appService: deps.appService,
      foregroundId,
    }),
    updates: createUpdateStatusCache({ appService: deps.appService }),
    modules: createModuleCache({
      appService: deps.appService,
    }),
    config: deps.runtimeConfig,
    commands: createCommandCatalog({ appService: deps.appService }),
    gitAiAttribution: createGitAiAttributionCache({ appService: deps.appService }),
    git: createGitCache({ appService: deps.appService }),
    commandUsage: createCommandUsageCache({ appService: deps.appService }),
    chat_default: sessionCatalog,
    executor: sessionCatalog,
    service: sessionCatalog,
    waitingSessions: createWaitingSessionsCache({ appService: deps.appService }),
    unreadChats: createUnreadChatsCache({ appService: deps.appService }),
    // Only a headless client waits on a chat's settlement; the terminal shows the work itself.
    settlement: "query-only",
    // Every module domain in the protocol registry, bound generically: a new
    // module domain needs no intake edit here, and a kernel domain still does.
    ...moduleIntakes,
  } satisfies RuntimeDomainIntakeBindings
  const { output: transcriptCache, status: statusCache, budget: budgetCache, question: questionCache, roles: roleCache, runtime: transportHealth, auth: authCache, updates: updateCache, modules: moduleCache, config, commands: commandCatalog, gitAiAttribution, git, commandUsage } = intake
  const sessionRow = (sessionId: string): SessionRow | undefined => sessionCatalog.row(sessionId) ?? intake.session_detail.view(sessionId)?.row
  const gitDirectory = (sessionId = foregroundId()) => {
    const row = sessionId === undefined ? undefined : sessionRow(sessionId)
    return git.view().directories[row?.executionCwd ?? sessionCatalog.projectRoot()]
  }
  // The chats that this terminal opened. Each starts on the new-chat default, so its model is known before its roles are read.
  const openedHere = new Set<string>()
  const activeModelLabel = createMemo(() => {
    if (providerSetup(shownOf(authCache.view())) === "none") return "no model"
    const id = foregroundId()
    if (id !== undefined && !openedHere.has(id) && roleCache.reading(id).kind !== "ready") return UNREAD_MODEL_LABEL
    return sessionModelLabel(id === undefined ? undefined : roleCache.view(id), sessionCatalog.chatDefault())
  })
  const [pendingDiscards, setPendingDiscards] = createSignal<ReadonlySet<string>>(new Set())
  function beginDiscard(sessionId: string): (removed: boolean) => void {
    setPendingDiscards((ids) => new Set(ids).add(sessionId))
    return (removed) => batch(() => {
      if (removed) sessionCatalog.remove(sessionId)
      setPendingDiscards((ids) => {
        const remaining = new Set(ids)
        remaining.delete(sessionId)
        return remaining
      })
    })
  }
  // The one rule for which sessions the Sessions list shows. The status line
  // counts these rows, so the count never includes a row the list hides.
  // Names the foreground only while it is an empty new chat, so a new
  // transcript block reruns the list only when it ends that state.
  const hiddenForeground = createMemo(() => {
    const foreground = foregroundId()
    return foreground !== undefined && isEmptyNewChat(sessionCatalog.row(foreground), transcriptCache.view(foreground)) ? foreground : undefined
  })
  const hiddenSessions = createMemo<ReadonlySet<string>>(() => {
    const hidden = hiddenForeground()
    return hidden === undefined ? pendingDiscards() : new Set(pendingDiscards()).add(hidden)
  })
  const listedSessions = createMemo(() => {
    const hidden = hiddenSessions()
    const rows = sessionCatalog.rows()
    return hidden.size === 0 ? rows : rows.filter((row) => !hidden.has(row.id))
  })
  const needsYou = createMemo(() => selectNeedsYou({ waiting: intake.waitingSessions.view(), unread: intake.unreadChats.view(), listed: listedSessions() }))
  const marks = createMemo(() => chatMarks(needsYou()))
  const runtimeHealth = createMemo(() => deriveRuntimeHealth(transportHealth(), sessionCatalog.service(), sessionCatalog.executor()))

  let transcriptFailureForeground = ""
  createEffect(() => {
    const id = foregroundId() ?? ""
    if (id === transcriptFailureForeground) return
    transcriptFailureForeground = id
    // A new foreground is a new context: its first failure is news even when
    // its message matches the previous session's.
    toasts.reset("transcript.load_failed")
  })

  function showTranscriptFailure(sessionId: string, cause: unknown): void {
    if (sessionId !== untrack(foregroundId)) return
    toasts.present("transcript.load_failed", { message: extractErrorMessage(cause), variant: "error", duration: 7000 })
  }
  function showMountedTranscriptFailure(sessionId: string, cause: unknown): void {
    // The child viewer already shows a failed read with Retry. A failed jump or page still needs a notice.
    const status = transcriptCache.visibleRange(sessionId)?.status
    const message = extractErrorMessage(cause)
    if (status?.kind === "recovery-failed" && status.message === message) return
    toasts.present("transcript.load_failed", { message, variant: "error", duration: 7000, dedupeKey: sessionId })
  }

  createTranscriptVisibilityRefresh({
    config: config.view,
    transcriptCache,
  })

  const backgroundHydration = createBackgroundHydration({ transcriptCache, residentBlockBudget: RESIDENT_BLOCK_BUDGET })
  const sessionSurfaceDeps = {
    detailCache: intake.session_detail,
    appService: deps.appService,
    transcriptCache,
    statusCache,
    budgetCache,
    questionCache,
    row: sessionCatalog.row,
    catalogReady: sessionCatalog.catalogReady,
    now: deps.now,
    hydrateToHead: backgroundHydration.hydrateToHead,
    onTranscriptFailure: showTranscriptFailure,
  }
  const foregroundSurface = createSessionSurface(sessionSurfaceDeps, () => foregroundId())

  const foregroundSummary = foregroundSurface.summary
  const foregroundStatus = foregroundSurface.status

  createEffect(() => {
    const rows = sessionCatalog.rows()
    const activeIds = rows.filter((summary) => summary.lifecycleState === "active").map((summary) => summary.id)
    for (const cache of [statusCache, budgetCache, roleCache]) cache.ensureMany(activeIds)
    const fgId = foregroundId()
    if (fgId) ensureModuleSessionDomains(moduleIntakes, fgId)
    if (fgId) roleCache.ensure(fgId)
  })

  const [deferredStarted, setDeferredStarted] = createSignal(false)
  for (const { id, projectOpen } of PROJECT_OPEN_MUTATIONS) {
    const active = createMemo(() => deferredStarted() && moduleCache.current()
      && moduleCache.view()?.modules.some(row => row.id === id && row.effective) === true)
    createEffect(on(active, enabled => {
      if (enabled) void deps.appService.dispatch(projectOpen).catch(() => undefined)
    }))
  }

  // The desktop switch exists only while the module that claims it is in
  // force, so paging follows the module as well as the setting, as the web
  // client's `desktopNotificationsOn` does.
  const desktopPaging = createMemo(() => (deps.runtimeConfig.view()?.values.notificationsDesktop ?? false)
    && (moduleCache.view()?.modules.some((module) => module.effective && module.configSettings?.some((setting) => setting.control === "config-boolean" && !("section" in setting) && setting.setting === "notificationsDesktop")) ?? false))

  const loadFailure = () => {
    return sessionLoadFailure({
      foregroundId: foregroundId(),
      hasCatalogRow: (id) => sessionCatalog.row(id) !== undefined,
      loaded: foregroundSurface.loadResult(),
    })
  }

  // Unloadable foreground sessions are operational UI failures, not transcript content.
  // Surface each foreground failure once as a transient toast while suppressing repeated refetches.
  createEffect(() => {
    const message = loadFailure()
    if (!message) {
      toasts.reset("session.load_failed")
      return
    }
    toasts.present("session.load_failed", { message, variant: "error", duration: 7000, dedupeKey: `${foregroundId() ?? ""}\0${message}` })
  })

  const now = deps.now
  const elapsed = foregroundSurface.elapsed
  const streamingToolText = foregroundSurface.streamingToolText
  const outputTranscript = () => foregroundSurface.transcript
  const sessionNotices = () => foregroundSummary()?.notices ?? []
  const noticesOn = (channel: ReturnType<typeof sessionNoticeChannel>) =>
    sessionNotices().filter((notice) => sessionNoticeChannel(notice) === channel)
  const statusNotice = () => selectPrimarySessionNotice(noticesOn("status"))
  const toastNotices = () => noticesOn("toast")
  // A toast-channel notice is fire-once: showing it consumes it from the
  // store, so it cannot re-toast, linger, or reach a second surface.
  const toastedNoticeKeys = new Set<string>()
  createEffect(() => {
    const sessionId = foregroundId()
    if (!sessionId) return
    for (const notice of toastNotices()) {
      const key = `${notice.id}:${notice.updatedAt}`
      if (toastedNoticeKeys.has(key)) continue
      toastedNoticeKeys.add(key)
      deps.showToast({ message: noticeText(notice), variant: notice.severity, duration: 7000 })
      void deps.appService.dispatch({ type: "session.dismiss_notice", sessionId, scope: notice.scope })
    }
  })
  const toastedTranscriptFailures = new Set<string>()
  createEffect(() => {
    const sessionId = foregroundId()
    if (!sessionId) return
    const status = transcriptCache.visibleRange(sessionId)?.status
    if (status?.kind !== "unavailable") return
    const key = `${sessionId}:${status.notice.updatedAt}`
    if (toastedTranscriptFailures.has(key)) return
    toastedTranscriptFailures.add(key)
    deps.showToast({ message: noticeText(status.notice), variant: status.notice.severity, duration: 7000 })
  })


  const agentState = foregroundSurface.agentState
  const waitingOnBackgroundWork = foregroundSurface.waitingOnBackgroundWork
  const foregroundIndex = () => { const id = foregroundId(); return id === undefined ? undefined : intake.background.state(id) }
  const runningCommands = createMemo(() => runningCommandCount(foregroundIndex()))
  const foregroundAgents = createMemo<AgentsHeader | undefined>((shown) => keepEqual(shown, agentsHeader(foregroundIndex(), shown, foregroundSurface.pendingQuestion() !== undefined)))
  const builtInCommands = commandCatalog.builtInCommands

  // Empty string means absent: the tab consumer falls back through `||`, so it
  // does not distinguish a missing shortTitle from an empty one.
  const sessionShortTitle = () => foregroundSummary()?.shortTitle ?? ""
  const pendingQuestion = foregroundSurface.pendingQuestion

  const sessionKind = foregroundSurface.sessionKind
  const sessionInputMode = () => foregroundSummary()?.inputMode ?? null
  const sessionState = foregroundSurface.sessionState
  const sessionExecutionCwd = () => foregroundSummary()?.executionCwd ?? null


  const compactionStartedAt = () => foregroundStatus()?.compactionStartedAt ?? null
  const spinnerStatusSource: SpinnerStatusSource = {
    sessionId: foregroundId,
    status: foregroundStatus,
    streamingOutputChars: foregroundSurface.streamingOutputChars,
    unreadWatchLines: () => foregroundSurface.transcript.unreadWatch?.()?.newLines ?? 0,
    agentState,
    waitingOnBackgroundWork,
    parentSessionId: () => foregroundSummary()?.parentSessionId,
    compactionStartedAt,
    notice: statusNotice,
  }

  const signals = {
    spinnerStatusSource,
    agentState,
    interruptible: foregroundSurface.interruptible,
    waitingOnBackgroundWork,
    runningCommands,
    agentsHeader: foregroundAgents,
    outputTranscript,
    outputView: transcriptCache.view,
    statusView: statusCache.view,
    budgetView: budgetCache.view,
    modules: moduleIntakes,
    needsYou,
    chatTurns: intake.unreadChats.turns,
    chatMark: (sessionId: string) => marks().get(sessionId),
    roleView: roleCache.view,
    ensureRoleViews: roleCache.ensureMany,
    ensureChildViews: (sessionIds: readonly string[]) => {
      roleCache.ensureMany(sessionIds)
      statusCache.ensureMany(sessionIds)
    },
    childStatus: (childSessionId: string, parentSessionId: string) => childCardStatus(statusCache.view(childSessionId), parentSessionId),
    runtimeHealth,
    startupStatus: createRuntimeStartupStatus({ appService: deps.appService }),
    backgroundIndex: intake.background,
    auth: authCache.view,
    refreshAuth: authCache.refresh,
    updateStatus: updateCache.view,
    moduleSelection: moduleCache.view,
    desktopPaging,
    listed: (id: string) => sessionCatalog.row(id) !== undefined && !hiddenSessions().has(id),
    display,
    gitAiAttribution: gitAiAttribution.status,
    branch: (sessionId?: string) => gitDirectory(sessionId)?.branch,
    branchUpdating: (sessionId?: string) => gitDirectory(sessionId)?.updating ?? false,
    sessionRow,
    activeModelLabel,
    commandUsage: commandUsage.counts,
    builtInCommands,
    offCommands: commandCatalog.offCommands,
    commandCatalogRevision: commandCatalog.revision,
    sessionCatalogRows: sessionCatalog.rows,
    sessionCatalogErrors: sessionCatalog.errors,
    listedSessions,
    hiddenSessions,
    pendingDiscards,
    sessionCount: () => listedSessions().length,
    chatDefault: sessionCatalog.chatDefault,
    runtimeIdentity: sessionCatalog.runtimeIdentity,
    catalogReady: sessionCatalog.catalogReady,
    streamingToolText,
    sessionNotices,
    statusNotice,
    sessionShortTitle,
    foregroundId, setForegroundId, foregroundTarget, setForegroundTarget, foregroundRevision,
    foregroundSummary,
    foregroundStatus,
    sessionKind,
    sessionInputMode,
    sessionState,
    projectRoot: sessionCatalog.projectRoot,
    projectShell: () => moduleCache.current() ? sessionCatalog.projectShell() : undefined,
    sessionExecutionCwd,
    pendingQuestion,
    compactionStartedAt,
    now,
    elapsed,
  }

  const services = {
    showToast: deps.showToast,
    seedSessionCatalogRow: sessionCatalog.seed,
    beginDiscard,
    startKnownEmptyTranscript: (sessionId: string) => {
      openedHere.add(sessionId)
      transcriptCache.startKnownEmpty(sessionId)
    },
    pageForegroundOutput: foregroundSurface.pageOutput,
    refreshCommandCatalog: commandCatalog.refresh,
    commandCatalogReadiness: commandCatalog,
    startDeferredReadings: () => { intake.background.start(); setDeferredStarted(true) },
    appService: deps.appService,
    hydration,
    transcripts: transcriptCache,
    sessionDetails: intake.session_detail,
    settings,
    observeOutput: (observer: TranscriptCacheObserver) => {
      outputObservers.add(observer)
      return () => { outputObservers.delete(observer) }
    },
    createSessionSurface: (id: Accessor<string | undefined>) => createSessionSurface({ ...sessionSurfaceDeps, onTranscriptFailure: showMountedTranscriptFailure }, id),
  }

  return { signals, services }
}
