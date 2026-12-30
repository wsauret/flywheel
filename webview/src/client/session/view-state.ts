import type { PendingQuestionView, WaitingSessionsView } from "../../../../src/protocol/session/question-protocol-types.js"
import { rowMark } from "../../../../src/protocol/client/session/row-marks.js"
import type { StoppedChat, UnreadChatsView } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { ListedTurns } from "../../../../src/protocol/client/session/session-list-groups.js"
import { selectNeedsYou, type NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { BuiltInCommandDescriptor, OffCommandDescriptor } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { projectNameOf } from "../../../../src/protocol/client/format.js"
import type { FrontendActivity, FrontendOutputBlock, FrontendToolEntry, FrontendToolStreamingText, RuntimeHealth, SessionCatalogError, SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { TranscriptStore } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import type { TranscriptStatus } from "../../../../src/protocol/client/chat/transcript/transcript-view.js"
import type { ProcessStatus } from "../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { undeliveredNotice, type LocalChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { HydratedOutputBlockBody } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { isInterruptible, offeredSessionControls, replyWaitLabel, type OfferedSessionControls } from "../../../../src/protocol/client/work/session-controls.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import type { GitAiAttributionStatus } from "../../../../src/protocol/git/git-ai-attribution-protocol-types.js"
import type { GitView } from "../../../../src/protocol/git/git-protocol-types.js"
import type { UpdateStatusView } from "../../../../src/protocol/runtime/update-protocol-types.js"
import { isWorkingStatus, type StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import type { BackgroundIndexState } from "../../../../src/protocol/client/work/background-index.js"
import type { PanelSettings, WorkspaceSettings } from "../session-settings.js"
import type { DesktopPermission } from "../notifications/desktop-notifier.js"
import type { BudgetSummary } from "../../../../src/protocol/client/host/host-contract.js"
import type { ProviderSummary } from "../../../../src/protocol/client/providers/provider-summary.js"
import type { ModuleDomainViews } from "../domains/module-domain-views.js"
import type { ActiveModel } from "./residents/active-model.js"
import type { SessionNoticeSummary, SessionState } from "./session-state.js"

/** One frame of everything the client renders.
 *
 *  The reconciler (`RuntimeSession`) owns ordering, recovery, and session
 *  state, and publishes a change signal. This is the projection the components
 *  read: built whole on each signal, so the view never holds a second opinion
 *  about what is current, and cheap enough to rebuild per paint because every
 *  field is a reference into state the reconciler already holds. */
export interface ClientViewState {
  /** What the surface should be showing. Decided here, because this is the side
   *  that knows whether a runtime answered and whether a provider works; a view
   *  that inferred it from missing data would guess wrong while a read was
   *  still in flight and flash a setup screen at everyone. */
  readonly stage: "starting" | "needs_provider" | "ready"
  readonly providers: readonly ProviderSummary[]
  /** The auth snapshot behind the providers summary, absent until the first read. */
  readonly authStatus?: RuntimeAuthStatusSnapshotResult
  /** The effective default for new chats. Never use it as a pending chat's profile. */
  readonly defaultAuthStatus?: RuntimeAuthStatusSnapshotResult
  /** The built-in commands the runtime publishes, in publication order. */
  readonly builtInCommands: readonly BuiltInCommandDescriptor[]
  readonly offCommands: readonly OffCommandDescriptor[]
  readonly budget?: BudgetSummary
  /** The workspace's settings, absent until the first read lands. A surface
   *  that needs no login reads these, so it stays as it is while a chat opens. */
  readonly settings?: WorkspaceSettings
  /** The command panel's settings rows, absent until the login of the shown chat is read. */
  readonly panelSettings?: PanelSettings
  /** Whether this browser lets the page show desktop notifications. */
  readonly desktopPermission: DesktopPermission
  /** The runtime's update view (ARCH-PROTOCOL-043): its status, including a waiting
   *  replacement, and the auto-install policy. Absent until the first read. */
  readonly update?: UpdateStatusView
  /** Whether Git AI attribution can record in this runtime. */
  readonly gitAiAttribution?: GitAiAttributionStatus
  readonly notices: readonly SessionNoticeSummary[]
  readonly groups: { readonly [groupBlockId: string]: { readonly children: readonly FrontendToolEntry[]; readonly total: number } }
  /** Whether the runtime answers this page. A fault is the one thing shown. */
  readonly health: RuntimeHealth
  readonly status: TranscriptStatus
  /** The destination the pane shows a loading screen for, or the failure that
   *  stopped it opening, while it has nothing of the selected session to show:
   *  a new chat the runtime is creating, a session whose detail is still being
   *  read, or a transcript whose first read has not answered or failed. */
  readonly opening?: PaneOpening
  /** The name of the place the pane shows: the selected session's title, else
   *  what the person tapped to get there, such as "New session". */
  readonly destinationName?: string
  /** The session Back returns to: the one the person opened the selected
   *  session from, else its own parent when no place is known. */
  readonly parentSessionId?: string
  readonly unavailable?: string
  readonly sessionId?: string
  /** The selection's root chat, as `SessionState.rootSessionId` states it. */
  readonly rootSessionId?: string
  /** The chat that the view is over, as `SessionState.chatSessionId` states it. */
  readonly chatSessionId?: string
  readonly executionCwd?: string
  /** The catalog: every session the lists draw. */
  readonly sessions: readonly SessionSummary[]
  /** The listed chats that need the person, in the order the list shows
   *  them, and the listed chats with unread messages (PI-INTERACTION-057,
   *  PI-INTERACTION-188). The object keeps its identity while its inputs do. */
  readonly needsYou: NeedsYou
  /** The latest turn time of each chat, which orders the session list
   *  (PI-INTERACTION-189), absent until the unread set's first read answers
   *  and when it failed. */
  readonly turns?: ListedTurns
  /** The newest known open time among waiting questions, absent when none are known. */
  readonly newestQuestionOpenedAt: number | undefined
  /** The question the open session waits on, from the durable question
   *  projection, absent when none waits. The dock shows it. */
  readonly pendingQuestion?: PendingQuestionView
  /** The background index of the open session, held from its selection, so
   *  the background sheet opens on rows. Absent while no session is open. */
  readonly backgroundIndex?: BackgroundIndexState
  /** Children this client has opened, never listed; `summaryOf` reads them
   *  after the catalog. */
  readonly children: readonly SessionSummary[]
  roleAssignments(sessionId: string): RoleAssignmentView | undefined
  subscribeRoleAssignments(sessionId: string, listener: (view: RoleAssignmentView | undefined) => void): () => void
  /** Follows one session's status, for a child card that names what its child waits on. */
  subscribeStatus(sessionId: string, listener: (view: StatusView | undefined) => void): () => void
  readonly sessionErrors: readonly SessionCatalogError[]
  /** Every module domain's view: the workspace's, or the open session's for
   *  session scope, null where none has landed. */
  readonly modules: ModuleDomainViews
  readonly blocks: readonly FrontendOutputBlock[]
  /** Messages sent into the open session that the runtime has not shown back
   *  yet. The transcript shows them after `blocks`, as queued. */
  readonly localSubmissions: readonly LocalChatSubmission[]
  /** The recalled messages, whose queued rows in `blocks` no longer show. */
  readonly recalledSubmissions: ReadonlySet<string>
  /** Absolute index of `blocks[0]`, or null while nothing is resident. */
  readonly startBlockIndex: number | null
  /** Changes when a read replaces the resident window outright. */
  readonly windowGeneration: number
  readonly streamingToolText: { readonly [toolUseId: string]: FrontendToolStreamingText }
  /** Full bodies fetched on demand, keyed by block id. A block whose wire form
   *  was truncated renders its preview plus what was omitted until one of these
   *  arrives. */
  readonly bodies: { readonly [blockId: string]: HydratedOutputBlockBody }
  /** Absolute count of transcript-visible messages in the selected session. */
  readonly visibleMessageCount: number
  readonly hasBefore: boolean
  readonly atTail: boolean
  readonly hasNewer: boolean
  /** Whether the selected transcript owner is present and readable. */
  readonly transcriptAvailable: boolean
  /** The selected status owner's final output cursor for the settled turn. */
  readonly settledOutputPosition: StatusView["settledOutputPosition"]
  /** The selected transcript owner's highest installed output cursor. */
  readonly appliedOutputPosition: number | null
  /** False while the pane shows a window that is not proven current: a
   *  window still on its first read, or a kept tail that has not merged on
   *  the open lane, such as a resident session the person returns to after
   *  the lane broke. Another client may have answered its question or
   *  resumed its run meanwhile, so the controls that rest on it wait. */
  readonly windowCurrent: boolean
  /** True while the agent is working, so the composer can show it and offer to
   *  interrupt rather than leaving the user guessing at a quiet screen. */
  readonly busy: boolean
  /** True while the selected session has something an Interrupt cuts: a
   *  running turn, or a park that waits on background work, which is still
   *  the agent's turn (`isInterruptible`). Escape and every Interrupt
   *  control read this, not `busy`. */
  readonly interruptible: boolean
  /** The runtime's own activity phase, so the live status row can say what the
   *  work is (thinking, generating, executing) instead of a generic "working". */
  readonly activity?: FrontendActivity
  readonly activityStartedAt?: number | null
  /** The characters that the selected session's current response has streamed. */
  readonly streamingOutputChars: number
  /** What the selected session waits on while it is parked on a reply,
   *  such as "Waiting on parent"; the status row shows it. */
  readonly waitingOn?: string
  /** Live process membership for transcript markers and process controls. */
  readonly processStatus?: ProcessStatus
  /** The selected session's active time, which a workflow's card header
   *  reads through `sessionActiveMs`, as the terminal does. */
  readonly activeTime?: Pick<StatusView, "accumulatedActiveMs" | "streamingStartedAt">
  readonly projectRoot?: string
  readonly projectShell?: SessionState["projectShell"]
  readonly runtimeVersion?: string
  readonly runtimeBuildId?: string | null
  readonly git: GitView
  /** The open session's branch, when its execution directory is on one. */
  readonly branch?: string
  /** The model, effort, and speed the composer names: the running agent's in a workflow, or
   *  the chat's. Absent until the runtime has resolved a seat. */
  readonly activeModel?: ActiveModel
}

interface PaneOpening {
  /** Why it could not open. Absent while it is still opening. */
  readonly failure?: string
}

export interface SessionSummary {
  /** The pending question, otherwise what the session does or waits on while it works. */
  readonly step?: string
  /** True when this chat is blocked on a question. */
  readonly awaitingAnswer?: boolean
  readonly notices?: SessionRow["notices"]
  readonly id: string
  /** The full session title, or the compact name of a child agent. */
  readonly title: string
  /** The actual compact title, absent when the session has none. */
  readonly shortTitle?: string
  readonly kind: SessionRow["kind"]
  readonly lifecycleState: SessionRow["lifecycleState"]
  readonly active: boolean
  /** True while the session's runner is doing work, by the same rule the
   *  terminal's tab spinner uses. */
  readonly working: boolean
  /** ISO timestamp of the last change, the list's time for a chat with no
   *  latest turn and no creation time. */
  readonly lastUpdated: string
  /** ISO timestamp of the session's creation. */
  readonly createdAt?: string
  readonly totalsLoading: boolean
  /** Present while the totals are the last known ones and the runtime
   *  recalculates them (PI-INTERACTION-237). */
  readonly totalsUpdating?: true
  readonly totalCost?: number
  readonly priceUnavailable?: boolean
  /** The time the session worked, as its row recorded it; a header shows it
   *  once no runner reports active time (`sessionHeaderTime`). */
  readonly durationMs?: number
  readonly diffStats?: SessionRow["diffStats"]
  readonly parentSessionId?: string
  /** The parent's tool call this session answers; Cancel terminates it. */
  readonly parentToolUseId?: string
  /** Who canceled this child; a canceled child is final and admits no Resume, Interrupt, or message. */
  readonly stoppedBy?: SessionRow["stoppedBy"]
  readonly runOutcome?: Extract<SessionRow, { kind: "subagent" }>["runOutcome"]
  /** The actions the runtime admits: always for a child, and for a listed
   *  session once its detail was read (a listing row admits no Resume). */
  readonly admittedActions?: SessionRow["admittedActions"]
  readonly workflowMembership?: Extract<SessionRow, { kind: "workflow-agent" }>["workflowMembership"]
}

export interface MarkSource {
  readonly session: SessionSummary
  readonly stopped: StoppedChat | undefined
  readonly error?: boolean | undefined
}

/** Account rows supply the feed error. A catalog session carries its notices. */
export function sessionMark({ session, stopped, error }: MarkSource, pinned = false) {
  return rowMark({
    question: session.awaitingAnswer === true,
    stopped,
    error: error ?? session.notices?.some(notice => notice.severity === "error") ?? false,
    working: session.working,
    pinned,
  })
}

/** The one read for a session by id: a listed session from the catalog, else
 *  a child this client has opened. */
export function summaryOf(state: Pick<ClientViewState, "sessions" | "children">, sessionId: string | undefined): SessionSummary | undefined {
  if (sessionId === undefined) return undefined
  return state.sessions.find((session) => session.id === sessionId) ?? state.children.find((session) => session.id === sessionId)
}

/** What a person calls a session of `kind`. Only their own reads as a session; a child reads as what it is. */
export function sessionNoun(kind: SessionRow["kind"] | undefined): "session" | "subagent" | "workflow agent" {
  if (kind === "workflow-agent") return "workflow agent"
  return kind === "subagent" ? "subagent" : "session"
}

/** The two lists a frame carries: the catalog, and the children this client opened. */
interface SessionSummaryLists {
  readonly sessions: readonly SessionSummary[]
  readonly children: readonly SessionSummary[]
}

/** The readings a session's summary varies with between two catalog reads. */
interface SessionReading {
  readonly awaitingAnswer: boolean
  readonly working: boolean
  readonly question: string | undefined
}

/** One client's frame projection.
 *
 *  A frame is rebuilt on every publish, and a turn publishes many times a
 *  second. The session list keys its rows by identity, so a summary minted
 *  afresh each frame made every session row in every mounted list rebuild per
 *  token. Summaries therefore keep their identity while what they show holds:
 *  a row the catalog replaced for a reading the list does not draw, such as
 *  cost or tokens moving while a turn streams, yields the summary already
 *  held, and the list keeps its identity while every summary does. */
/** Whether `transcript`'s window is proven current (`windowCurrent`). A
 *  transcript that cannot open has no window to distrust. */
export function isWindowCurrent(transcript: Pick<TranscriptStore, "windowCurrent"> | undefined): boolean {
  return transcript === undefined || transcript.windowCurrent
}

/** The run controls the pane offers for `row`: the shared rule, with Resume
 *  held back while the window is not current (`windowCurrent`). */
export function offeredControls(state: Pick<ClientViewState, "interruptible" | "windowCurrent">, row: Parameters<typeof offeredSessionControls>[0]): OfferedSessionControls {
  const offered = offeredSessionControls(row, state.interruptible)
  return offered.primary === "resume" && !state.windowCurrent ? { ...offered, primary: null } : offered
}

/** Index the waiting set once per publication, including older entries without text. */
interface HeldWaiting {
  readonly view: WaitingSessionsView | undefined
  readonly byId: ReadonlyMap<string, WaitingSessionsView["sessions"][number]>
}

/** The Needs you selection and the inputs it was selected from. */
interface HeldNeedsYou {
  readonly waiting: WaitingSessionsView | undefined
  readonly unread: UnreadChatsView | undefined
  readonly listed: readonly SessionSummary[]
  readonly value: NeedsYou
}

export function createViewProjection(): (session: SessionState) => ClientViewState {
  const held = new Map<string, { readonly row: SessionRow; readonly reading: SessionReading; readonly summary: SessionSummary }>()
  let sessions: readonly SessionSummary[] = []
  let children: readonly SessionSummary[] = []
  let waiting: HeldWaiting = { view: undefined, byId: new Map() }
  let needsYou: HeldNeedsYou | undefined

  // Selected again only when one of its inputs changed identity, so a frame
  // per token neither walks the list nor hands the list a new value.
  function needsYouOf(session: SessionState, listed: readonly SessionSummary[]): NeedsYou {
    const kept = needsYou
    if (kept !== undefined && kept.waiting === session.waitingSessions && kept.unread === session.unreadChats && kept.listed === listed) return kept.value
    const value = selectNeedsYou({ waiting: session.waitingSessions, unread: session.unreadChats, listed })
    needsYou = { waiting: session.waitingSessions, unread: session.unreadChats, listed, value }
    return value
  }

  function summarize(session: SessionState): SessionSummaryLists {
    if (waiting.view !== session.waitingSessions) {
      waiting = { view: session.waitingSessions, byId: new Map(session.waitingSessions?.sessions.map(entry => [entry.sessionId, entry])) }
    }
    const seen = new Set<string>()
    const listed = summarizeRows(session, session.sessions, seen)
    const opened = summarizeRows(session, session.children, seen)
    for (const id of held.keys()) if (!seen.has(id)) held.delete(id)
    if (listed !== undefined) sessions = listed
    if (opened !== undefined) children = opened
    return { sessions, children }
  }

  /** Summaries for one list of rows, or undefined when every summary and its
   *  place are what the list already holds. */
  function summarizeRows(session: SessionState, rows: readonly SessionRow[], seen: Set<string>): readonly SessionSummary[] | undefined {
    let changed = false
    const next = rows.map((row) => {
      seen.add(row.id)
      const pending = waiting.byId.get(row.id)
      const working = isWorkingStatus(session.statuses.get(row.id))
      const reading: SessionReading = { awaitingAnswer: pending !== undefined, working, question: pending?.question }
      const current = held.get(row.id)
      if (current !== undefined && current.row === row && sameReading(current.reading, reading)) return current.summary
      const summary = toSummary(row, reading)
      if (current !== undefined && sameSummary(current.summary, summary)) {
        held.set(row.id, { row, reading, summary: current.summary })
        return current.summary
      }
      changed = true
      held.set(row.id, { row, reading, summary })
      return summary
    })
    const current = rows === session.sessions ? sessions : children
    if (!changed && next.length === current.length && next.every((summary, index) => summary === current[index])) return undefined
    return next
  }

  return (session) => {
    const lists = summarize(session)
    return buildViewState(session, lists, needsYouOf(session, lists.sessions))
  }
}

function outputPositionsOf(sessionId: string | undefined, transcript: TranscriptStore | undefined, status: StatusView | undefined): Pick<ClientViewState, "settledOutputPosition" | "appliedOutputPosition"> {
  return {
    settledOutputPosition: typeof status?.settledOutputPosition === "object" && status.settledOutputPosition !== null
      && transcript?.settledOutputRecovery === status.settledOutputPosition.recovery ? null : status?.settledOutputPosition ?? null,
    appliedOutputPosition: sessionId === undefined ? null : transcript?.view.appliedOutputPosition ?? null,
  }
}

function buildViewState(session: SessionState, lists: SessionSummaryLists, needsYou: NeedsYou): ClientViewState {
  const transcript = session.transcript
  const status = session.sessionId === undefined ? undefined : session.statuses.get(session.sessionId)
  // Starting means there is nothing to show yet, not that the socket is down
  // right now. A lost connection after the first snapshot leaves the surface
  // exactly as the reader left it while the client reattaches on its own;
  // replacing the surface would throw away every open row and the scroll
  // position for a reattach that takes a second, and a fault gets one notice.
  const stage = session.projectRoot === undefined
    ? "starting" as const
    : session.providerSetup === "none"
      ? "needs_provider" as const
      : "ready" as const
  const blocks = transcript?.view.blocks ?? []
  const pendingQuestion = session.sessionId === undefined ? undefined : session.pendingQuestions.get(session.sessionId)
  const opening = paneOpening(session)
  const branch = sessionLocationOf(session).branch
  return {
    stage,
    providers: session.providers,
    ...(session.authStatus === undefined ? {} : { authStatus: session.authStatus }),
    ...(session.defaultAuthStatus === undefined ? {} : { defaultAuthStatus: session.defaultAuthStatus }),
    builtInCommands: session.commands.builtInCommands,
    offCommands: session.commands.offCommands,
    notices: session.notices,
    groups: transcript?.view.groups ?? {},
    ...(session.budget === undefined ? {} : { budget: session.budget }),
    ...(session.settings === undefined ? {} : { settings: session.settings }),
    ...(session.panelSettings === undefined ? {} : { panelSettings: session.panelSettings }),
    desktopPermission: session.desktopNotifier.permission(),
    ...(session.update === undefined ? {} : { update: session.update }),
    ...(session.gitAiAttribution === undefined ? {} : { gitAiAttribution: session.gitAiAttribution }),
    health: session.health,
    status: transcript?.status ?? "idle",
    ...(opening === undefined ? {} : { opening }),
    ...destinationOf(session, lists),
    ...(transcript?.unavailable === undefined ? {} : { unavailable: transcript.unavailable.message }),
    ...(session.sessionId === undefined ? {} : { sessionId: session.sessionId }),
    ...(session.rootSessionId === undefined ? {} : { rootSessionId: session.rootSessionId }),
    ...(session.chatSessionId === undefined ? {} : { chatSessionId: session.chatSessionId }),
    ...(session.executionCwd === undefined ? {} : { executionCwd: session.executionCwd }),
    sessions: lists.sessions,
    needsYou,
    ...(session.chatTurns === undefined ? {} : { turns: session.chatTurns }),
    newestQuestionOpenedAt: newestQuestionOpenedAt(needsYou, pendingQuestion),
    ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
    ...(session.backgroundIndex === undefined ? {} : { backgroundIndex: session.backgroundIndex }),
    children: lists.children,
    roleAssignments: session.roleAssignments,
    subscribeRoleAssignments: session.subscribeRoleAssignments,
    subscribeStatus: session.subscribeStatus,
    sessionErrors: session.sessionErrors,
    modules: session.modules,
    blocks,
    localSubmissions: session.localSubmissions,
    recalledSubmissions: session.recalledSubmissions,
    startBlockIndex: transcript?.view.startBlockIndex ?? null,
    windowGeneration: transcript?.windowGeneration ?? 0,
    streamingToolText: transcript?.view.streamingToolText ?? {},
    bodies: transcript?.view.bodies ?? {},
    visibleMessageCount: transcript?.view.visibleMessageCount ?? 0,
    hasBefore: transcript?.view.hasBefore ?? false,
    atTail: transcript?.view.atTail ?? true,
    hasNewer: transcript?.view.hasNewer ?? false,
    transcriptAvailable: session.sessionId !== undefined && transcript !== undefined && transcript.status !== "unavailable" && transcript.status !== "recovery-failed",
    ...outputPositionsOf(session.sessionId, transcript, status),
    windowCurrent: isWindowCurrent(transcript),
    busy: session.busy,
    interruptible: isInterruptible(status),
    ...(session.activity === undefined ? {} : { activity: session.activity }),
    ...(status === undefined ? {} : { activityStartedAt: status.activityStartedAt }),
    streamingOutputChars: transcript?.view.streamingOutputChars ?? 0,
    ...waitingOnOf(status, summaryOf(lists, session.sessionId)?.parentSessionId),
    ...(status === undefined ? {} : { processStatus: status, activeTime: status }),
    ...(session.projectRoot === undefined ? {} : { projectRoot: session.projectRoot }),
    projectShell: session.projectShell,
    ...(session.runtimeVersion === undefined ? {} : { runtimeVersion: session.runtimeVersion }),
    ...(session.runtimeBuildId === undefined ? {} : { runtimeBuildId: session.runtimeBuildId }),
    git: session.git,
    ...(branch === undefined ? {} : { branch }),
    ...(session.activeModel === undefined ? {} : { activeModel: session.activeModel }),
  }
}

/** Names the open session's working location. A host label overrides only the project name. */
export function sessionLocationOf(state: Pick<ClientViewState, "executionCwd" | "projectRoot" | "git">, projectLabel?: string) {
  const directory = state.executionCwd ?? state.projectRoot
  const git = directory === undefined ? undefined : state.git.directories[directory]
  const name = (path: string | undefined) => path === undefined ? undefined : projectNameOf(path)
  return { directory, project: projectLabel ?? name(state.projectRoot), worktree: name(git?.worktreeRoot), branch: git?.branch }
}

/** When the newest question that waits opened: the docked one, or that of
 *  a listed chat in the project's waiting set, closed chats included. A push
 *  offer compares it with when the person last dismissed the offer
 *  (PI-REMOTE-031). */
function newestQuestionOpenedAt(needsYou: NeedsYou, docked: PendingQuestionView | undefined): number | undefined {
  // Question rows come first, newest first.
  const listed = needsYou.rows[0]?.kind === "question" ? needsYou.rows[0].since : undefined
  if (docked === undefined) return listed
  return listed === undefined || docked.timestamp > listed ? docked.timestamp : listed
}

function waitingOnOf(status: StatusView | undefined, parentSessionId: string | undefined): Pick<ClientViewState, "waitingOn"> {
  const label = replyWaitLabel(status, parentSessionId) ?? (status?.activity === "idle" && status.waitingOnBackgroundWork ? "Waiting" : undefined)
  return label === undefined ? {} : { waitingOn: label }
}

/** The place the pane shows: the selected session's own name, else what the
 *  tap that moved there knew, and the session that Back returns to. */
function destinationOf(session: SessionState, lists: SessionSummaryLists): Pick<ClientViewState, "destinationName" | "parentSessionId"> {
  const selected = summaryOf(lists, session.sessionId)
  const name = selected?.title ?? session.destination.label
  const parent = session.destination.openedFrom?.[0] ?? selected?.parentSessionId
  return {
    ...(name === undefined ? {} : { destinationName: name }),
    ...(parent === undefined ? {} : { parentSessionId: parent }),
  }
}

function paneOpening(session: SessionState): PaneOpening | undefined {
  // The messages sent to a destination that cannot show yet are what the
  // person waits on there, so they show in place of the loading screen. A
  // destination that failed still says why, unless every message there
  // failed too and says why itself, for the person to edit and send again.
  const pending = session.opening
  const entries = session.localSubmissions
  if (entries.length > 0 && (pending?.failure === undefined || entries.every((entry) => undeliveredNotice(entry.delivery) !== undefined))) return undefined
  if (pending !== undefined) return pending.failure === undefined ? {} : { failure: pending.failure }
  const transcript = session.transcript
  const reading = session.sessionId !== undefined && (transcript === undefined || transcript.status === "idle" || transcript.status === "loading")
  return reading ? {} : undefined
}

function sameReading(left: SessionReading, right: SessionReading): boolean {
  return left.awaitingAnswer === right.awaitingAnswer && left.working === right.working && left.question === right.question
}

/** Field-equal summaries draw the same row. Every field is a primitive or a
 *  held reference except the line counts, which the catalog rebuilds per fold. */
function sameSummary(left: SessionSummary, right: SessionSummary): boolean {
  return left.id === right.id
    && left.title === right.title
    && left.shortTitle === right.shortTitle
    && left.kind === right.kind
    && left.lifecycleState === right.lifecycleState
    && left.active === right.active
    && left.working === right.working
    && left.step === right.step
    && left.awaitingAnswer === right.awaitingAnswer
    && left.notices === right.notices
    && left.lastUpdated === right.lastUpdated
    && left.createdAt === right.createdAt
    && left.totalsLoading === right.totalsLoading
    && left.totalsUpdating === right.totalsUpdating
    && left.totalCost === right.totalCost
    && left.priceUnavailable === right.priceUnavailable
    && left.durationMs === right.durationMs
    && left.parentSessionId === right.parentSessionId
    && left.parentToolUseId === right.parentToolUseId
    && left.stoppedBy === right.stoppedBy
    && left.runOutcome === right.runOutcome
    && left.admittedActions === right.admittedActions
    && left.workflowMembership === right.workflowMembership
    && sameDiffStats(left.diffStats, right.diffStats)
}

function sameDiffStats(left: SessionSummary["diffStats"], right: SessionSummary["diffStats"]): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.added === right.added && left.modified === right.modified && left.removed === right.removed
}

/** What a row says of a question that carries no words of its own. */
export const QUESTION_WITHOUT_TEXT = "Waiting for an answer"

function toSummary(row: SessionRow, detail: SessionReading): SessionSummary {
  return {
    ...(detail.awaitingAnswer ? { awaitingAnswer: true } : {}),
    get step() { return detail.awaitingAnswer ? detail.question || QUESTION_WITHOUT_TEXT : detail.working && row.kind === "chat" ? row.step : undefined },
    ...(row.notices === undefined ? {} : { notices: row.notices }),
    id: row.id,
    title: row.kind === "chat" && row.title ? row.title : row.shortTitle || row.title,
    ...(row.shortTitle ? { shortTitle: row.shortTitle } : {}),
    kind: row.kind,
    lifecycleState: row.lifecycleState,
    active: row.lifecycleState === "active",
    working: detail.working,
    lastUpdated: row.lastUpdated,
    ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
    totalsLoading: row.totalsLoading,
    ...(row.totalsUpdating === undefined ? {} : { totalsUpdating: row.totalsUpdating }),
    ...(row.totalCost === undefined ? {} : { totalCost: row.totalCost }),
    ...(row.priceUnavailable === undefined ? {} : { priceUnavailable: row.priceUnavailable }),
    ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
    ...(row.diffStats === undefined ? {} : { diffStats: row.diffStats }),
    ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
    ...(row.parentToolUseId === undefined ? {} : { parentToolUseId: row.parentToolUseId }),
    ...(row.stoppedBy === undefined ? {} : { stoppedBy: row.stoppedBy }),
    ...(row.kind === "subagent" && row.runOutcome !== undefined ? { runOutcome: row.runOutcome } : {}),
    ...(row.admittedActions === undefined ? {} : { admittedActions: row.admittedActions }),
    ...(row.kind === "workflow-agent" ? { workflowMembership: row.workflowMembership } : {}),
  }
}
