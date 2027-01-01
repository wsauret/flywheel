import type { ChildSessionRow, FrontendActivity, ProtocolChatInputObject, RuntimeHealth, SessionCatalogError, SessionCatalogRow, SessionRow, SessionTitlePatch } from "../../../../src/protocol/runtime/app-service-types.js"
import type { PendingQuestionView, WaitingSessionsView } from "../../../../src/protocol/session/question-protocol-types.js"
import type { UnreadChatsView } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { ListedTurns } from "../../../../src/protocol/client/session/session-list-groups.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthProfileWriteScope } from "../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import type { UpdateStatusView } from "../../../../src/protocol/runtime/update-protocol-types.js"
import type { RuntimeUiSnapshot } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { GitAiAttributionStatus } from "../../../../src/protocol/git/git-ai-attribution-protocol-types.js"
import type { HeldGitView } from "../../../../src/protocol/git/held-git-directories.js"
import type { BudgetSummary } from "../../../../src/protocol/client/host/host-contract.js"
import type { ProviderSummary } from "../../../../src/protocol/client/providers/provider-summary.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import type { BackgroundIndexState } from "../../../../src/protocol/client/work/background-index.js"
import type { TranscriptChange, TranscriptStore } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import type { ProjectFilesRequest, ProjectFilesResult, TranscriptSearchRequest, TranscriptSearchResult } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { CommandOutcome } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import type { ProviderSetup } from "../../../../src/protocol/client/providers/provider-setup.js"
import type { ChatSubmissions, LocalChatSubmission, UnsentChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { ActionLedger } from "./workspace/action-ledger.js"
import type { CommandRoster } from "../commands/command-choices.js"
import type { WorkspaceSettings } from "../session-settings.js"
import type { DesktopNotifier } from "../notifications/desktop-notifier.js"
import type { ModuleDomainViews } from "../domains/module-domain-views.js"
import type { Reading } from "../../../../src/protocol/runtime/reading.js"
import type { SessionInput } from "./session-input.js"
import type { SessionDrafts } from "./workspace/session-drafts.js"
import type { SessionMemory } from "./residents/session-residents.js"
import type { ShownReadings } from "./residents/shown-readings.js"
import type { SessionDestination, SessionLink } from "./navigation/session-navigation.js"

/** What every view of one connection shares (ARCH-PROTOCOL-088).
 *
 *  Session state is read from the protocol's catalog rather than tracked here.
 *  The runtime owns lifecycle, and a client that keeps its own copy of it
 *  eventually disagrees with the runtime about which sessions exist. So the
 *  workspace holds the views of the sessions it keeps resident, and reads
 *  everything else.
 *
 *  It keeps the eight most recently shown sessions resident
 *  (`session-residents.ts`), so a return shows what it kept at once and reads
 *  nothing (PI-REMOTE-008). It holds the runners of the root chats of those
 *  sessions (ARCH-RUNTIME-023) and releases a root only when no resident
 *  session descends from it. */
export interface Workspace {
  /** Opens a view, which shows a session of its own over this workspace. The
   *  first view is the center: it takes the first message of a new chat, and
   *  its chat's runner attaches first. */
  openView(options?: SessionViewOptions): SessionView
  /** Ends a view beside the center. Its session stays resident for a return. */
  closeView(view: SessionView): void
  /** The running actions, so that two views of one session agree about what is busy. */
  readonly ledger: ActionLedger
  /** The directory that owns this workspace's durable state (ARCH-DIRECTORIES-001). Project
   *  identity only; where a session's tools execute is `executionCwd`. */
  readonly projectRoot: string | undefined
  readonly projectShell?: RuntimeUiSnapshot["projectShell"]
  /** The runtime's own build version, from the session snapshot. */
  readonly runtimeVersion: string | undefined
  /** The runtime's build identifier; null when it names none, undefined before the first snapshot. */
  readonly runtimeBuildId: string | null | undefined
  /** Git metadata for the project and attached sessions' execution directories. */
  readonly git: HeldGitView
  /** Whether the runtime answers this page; recovery is never a state here. */
  readonly health: RuntimeHealth
  readonly sessions: readonly SessionCatalogRow[]
  /** Sessions whose metadata cannot be read. These remain catalog errors rather
   *  than synthetic rows because no lifecycle or kind is available. */
  readonly sessionErrors: readonly SessionCatalogError[]
  /** Children this client has opened. A child is never a catalog row
   *  (ARCH-PROTOCOL-048): its row is read through `sessionDetail` when it is selected,
   *  and then follows its ordered `session_detail` patches. */
  readonly children: readonly ChildSessionRow[]
  /** The row this page holds for a session: its catalog row, or the detail
   *  of a held child. Undefined for a session the page holds no row for. */
  row(sessionId: string): SessionRow | undefined
  /** The runtime's status view for every live session, by id. Fed by the
   *  status patches on the event stream and seeded whenever the catalog is
   *  read, so a session row can show work in progress without being selected. */
  readonly statuses: ReadonlyMap<string, StatusView>
  /** Follows one session's status, such as a child that a transcript card
   *  shows, until the returned release runs. */
  subscribeStatus(sessionId: string, listener: (view: StatusView | undefined) => void): () => void
  /** The question that a shown session, or a session the page keeps for
   *  a return, waits on, by its id, from the durable question projection,
   *  for the dock. A session that is only listed reads no question. */
  readonly pendingQuestions: ReadonlyMap<string, PendingQuestionView>
  /** Every session of the project that waits on a question, closed ones
   *  included (ARCH-PROTOCOL-068), with the time its docked question opened,
   *  or undefined before the first read. Every waiting mark of a listed row
   *  reads this set, never a question read for the row. */
  readonly waitingSessions: WaitingSessionsView | undefined
  /** The project's stopped unread chats and working chats with unread
   *  messages (ARCH-PROTOCOL-072), or undefined before the first read. */
  readonly unreadChats: UnreadChatsView | undefined
  /** The latest turn times of `unreadChats`, or undefined while
   *  `unreadChats` is undefined. */
  readonly chatTurns: ListedTurns
  sessionDetail(sessionId: string): SessionRow | undefined
  /** Holds a visible card's detail without opening its runner. Releases at the last listener. */
  subscribeSessionDetail(sessionId: string, listener: (row: SessionRow | undefined) => void): () => void
  /** Current role assignments for a child linked from a transcript card. */
  roleAssignments(sessionId: string): RoleAssignmentView | undefined
  /** Follows one child's ordered role reading until the returned release runs. */
  subscribeRoleAssignments(sessionId: string, listener: (view: RoleAssignmentView | undefined) => void): () => void
  /** Reads the role readings of children that no surface shows yet, and keeps
   *  them until the returned release runs. */
  keepRoleAssignments(sessionIds: readonly string[]): () => void
  /** The runtime's command catalog as this client reads it. */
  readonly commands: CommandRoster
  /** Records a command for the terminal menu ranking. */
  recordCommandUse(name: string): Promise<void>
  /** The workspace's settings, or undefined before the first read. They hold
   *  for every chat, so a move to another one never withdraws them. */
  readonly settings: WorkspaceSettings | undefined
  /** Refresh workspace settings and the seats targeted by a mutation. */
  refreshSettings(scope: RuntimeAuthProfileWriteScope): Promise<void>
  /** The effective profile for new chats, independent of the open chat. */
  readonly defaultAuthStatus: Reading<RuntimeAuthStatusSnapshotResult>
  /** Refresh the affected auth cursors. */
  refreshAuth(scope: RuntimeAuthProfileWriteScope): Promise<void>
  /** The runtime's update view, live on the workspace `updates` cursor, or
   *  undefined before the first read. */
  readonly update: UpdateStatusView | undefined
  /** Whether Git AI attribution can record in this runtime, live on the
   *  workspace `gitAiAttribution` cursor, or undefined before the first read. */
  readonly gitAiAttribution: GitAiAttributionStatus | undefined
  /** The browser's notification surface, which pages the person when a
   *  session asks a question or a chat stops for the person unread, while the
   *  desktop notifications setting is on. */
  readonly desktopNotifier: DesktopNotifier
  /** What the page's surfaces left in a resident session, or undefined for a
   *  session the page does not keep. */
  memory(sessionId: string): SessionMemory | undefined
  /** What the person has not sent, in every session, whichever composers are on the page. */
  readonly drafts: SessionDrafts
  /** Which returned inputs this window sent, for its composer returns, and
   *  each change of the messages it sent to any session, shown or not. */
  readonly submissions: Pick<ChatSubmissions, "ownsSubmission" | "settleReturned" | "subscribe">
  /** The recalled messages, whose queued rows no longer show
   *  (`ChatSubmissions.recalled`). */
  readonly recalledSubmissions: ReadonlySet<string>
  /** The messages this page sent that the runtime has not answered, for the
   *  next page however this one goes away. A message that itself starts a
   *  new chat stays out: it never goes out again by itself. */
  unsent(): readonly UnsentChatSubmission[]
  /** The first messages, in order, that no chat has taken and the person has not taken back.
   *  The runtime has received none of them, so each can become a draft again. */
  readonly newChatInput: readonly ProtocolChatInputObject[]
  onTranscriptChange(listener: (sessionId: string, change: TranscriptChange) => void): () => void
  /** Ranked hits over the words of one session's transcript or every
   *  session's, from the runtime's index. */
  searchTranscripts(request: TranscriptSearchRequest): Promise<TranscriptSearchResult>
  projectFiles(request: ProjectFilesRequest): Promise<ProjectFilesResult>
  /** Updates the supplied session titles and preserves omitted fields. */
  rename(sessionId: string, patch: SessionTitlePatch): Promise<void>
  /** Removes a chat permanently. The runtime tombstones it; there is no undo,
   *  which is why every caller confirms first. */
  remove(sessionId: string): Promise<void>
  /** Tears down a chat's live runtime and keeps its record, the way closing a
   *  tab does. Idempotent by design in the runtime, so it never needs a
   *  confirmation. */
  close(sessionId: string): Promise<void>
  /** Moves a chat in the list. `beforeSessionId` is the chat it should land in
   *  front of, or null to send it to the end. */
  reorder(sessionId: string, beforeSessionId: string | null): Promise<void>
  dispose(): void
}

export interface SessionViewOptions {
  /** Tells the view apart from the center, which has no name, and stays the same over a reload. */
  readonly name?: string
  /** Present for a view that shows one session and no other in its place. The
   *  view asks to be closed when the runtime says that its session is gone. */
  readonly close?: () => void
  /** A replacement restores the unsent new-chat surface, not a default session. */
  readonly initialNewChat?: boolean
  /** The session a reloaded page or a direct address names. The first
   *  catalog opens it instead of the default, listed or not, through the one
   *  open path: a child shows as opening until its detail arrives, and an
   *  open that fails says why in the pane. The reload never shows another
   *  session on its way back. */
  readonly initialSessionId?: string
  /** The way back that the page's history entry records for a session, asked
   *  for each move that names no view (`SessionDestination.openedFrom`). */
  readonly recordedWayBack?: (sessionId: string) => readonly string[] | undefined
  /** Gives the page's current history entry to `shown` when it still names
   *  `gone`, an unused session that the page left, so Back and Forward skip
   *  a session that no longer exists. */
  readonly reuseHistoryEntry?: (gone: string, shown: string) => void
}

/** One thing the runtime wants the user to know about the current session. */
export interface SessionNoticeSummary {
  readonly scope: string
  readonly severity: string
  readonly title: string
  readonly message: string
  readonly actionLabel?: string
  readonly actionCommand?: string
}

/** One session on screen: which one it is, where Back returns, its readings,
 *  and the input and controls that act on it (`SessionInput`). It changes for
 *  its own session and for what the workspace shares, never for the session of
 *  another view. */
export interface SessionView extends ShownReadings, SessionInput {
  readonly workspace: Workspace
  /** `SessionViewOptions.name`. */
  readonly name: string | undefined
  readonly sessionId: string | undefined
  /** The chat at the top of the shown session's parent chain, or undefined while
   *  a link of the chain is unknown. Work started for the selection, such as
   *  a workflow launch, names this chat as its origin, never a child. It
   *  states ownership, so it decides runner holds and never where Back goes. */
  readonly rootSessionId: string | undefined
  /** The chat that the pane's view is over, or the selected chat itself: where
   *  the views it was opened from end (ARCH-PROTOCOL-085). A child opened from
   *  a forked chat is over the fork, while `rootSessionId` names its source.
   *  Undefined while the catalog has not told which of those views is a chat. */
  readonly chatSessionId: string | undefined
  /** The place the last move took the pane: the views it returns to, and the
   *  name the tap knew until the session's own row says it. */
  readonly destination: SessionDestination
  /** The destination while the pane cannot show it yet, or undefined when
   *  there is nothing to wait for. */
  readonly opening: SessionDestination | undefined
  /** Counts pane moves, including a return to the same session after navigation. */
  readonly navigationVersion: number
  readonly transcript: TranscriptStore | undefined
  readonly executionCwd: string | undefined
  /** True while the selected session is doing work. */
  readonly busy: boolean
  /** What the selected session is doing right now, as the runtime's own
   *  activity phase, or undefined before the first status read. */
  readonly activity: FrontendActivity | undefined
  /** Spend and context pressure for the selected session, or undefined before
   *  the first turn has produced any. */
  readonly budget: BudgetSummary | undefined
  /** Notices raised against the selected session, and the pane's own notice
   *  when the pane moved without the person, such as off a session that
   *  another client deleted. */
  readonly notices: readonly SessionNoticeSummary[]
  /** Model providers and whether any is usable. A panel that lets someone type
   *  a message with nothing connected has only one outcome, and it is a failure
   *  they cannot act on from where they are standing. */
  readonly providers: readonly ProviderSummary[]
  /** Whether a model provider can serve a send, by the one shared rule. */
  readonly providerSetup: ProviderSetup
  /** The background index of the shown session, which its resident views
   *  follow, or undefined while no session is shown. */
  readonly backgroundIndex: BackgroundIndexState | undefined
  /** Reads the background index of the shown session again now, as for Retry. */
  rereadBackground(): void
  /** The view of every module domain in the protocol registry: a workspace
   *  domain's as the runtime publishes it, a session domain's for the open
   *  session, null where none has landed. Any chat may carry a session view,
   *  so each follows the selection itself rather than a session kind. */
  readonly modules: ModuleDomainViews
  /** The open session's sent messages the runtime has not shown back yet,
   *  oldest first. The array changes identity only when its entries change. */
  readonly localSubmissions: readonly LocalChatSubmission[]
  /** Runs a built-in by id or alias, without a session when no chat is open.
   *  It executes in the runtime and answers an outcome for the caller to
   *  present; a session the outcome asks to focus is opened here, and a
   *  refused revision re-reads the roster. A name no published command owns
   *  answers the unknown-command notice and reaches no runtime. */
  invokeCommand(sessionId: string | undefined, name: string, args?: string): Promise<CommandOutcome>
  /** Moves to a new session at once and creates it behind the move, or joins
   *  the creation that runs. An unused session in front is the new session
   *  already, so the pane stays on it (PI-INTERACTION-012). A failure shows in the pending destination; it
   *  rejects only when the person has already left that destination, so the
   *  failure still reaches them. */
  openNew(): Promise<void>
  /** Moves to the new chat at once like `openNew`, and answers the created
   *  chat's id, or rejects with why the runtime could not create it. */
  newChat(): Promise<string>
  /** Moves the selection to `sessionId` at once. A session that is not listed
   *  shows as opening until its detail arrives. `link` is what the tap knew,
   *  its name and the session that Back returns to; a failed open shows its
   *  cause, and selecting the same session again tries again. */
  select(sessionId: string, link?: SessionLink): Promise<void>
  /** Opens a session on a chat entry or an exact block identity and returns
   *  its identity for the view to mark. Linked watch output lives on its
   *  command, which can be outside the window that contains the hit. */
  openAround(sessionId: string, id: string, mode?: "block"): Promise<string | undefined>
  loadOlder(): Promise<boolean>
  /** Pages the shown window forwards from where it left the live end. */
  loadNewer(): Promise<boolean>
  /** Reads the shown transcript around an absolute block index. Answers
   *  `held` once the window holds it, `gone` when the transcript is too short
   *  to have it, and `unread` when the read did not answer or `signal` withdrew it. */
  loadAround(blockIndex: number, signal: AbortSignal): Promise<"held" | "gone" | "unread">
  /** Whether the shown chat reads the rest of its history in the background
   *  (`TranscriptStore.readAhead`). It applies to whichever chat is shown:
   *  a chat that stops showing stops reading ahead. */
  readAhead(on: boolean): void
  /** Clears one notice. A notice the client raised about the pane needs no
   *  session; a notice the runtime raised needs the session it names. */
  dismissNotice(sessionId: string | undefined, scope: string): Promise<void>
  onChange(listener: () => void): () => void
}
