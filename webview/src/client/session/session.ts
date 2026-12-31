import type { ChatSearchRequest, ChatSearchResult, ProjectFilesRequest, ProjectFilesResult, TranscriptSearchRequest, TranscriptSearchResult } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import type { CommandOutcome } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { isActiveActivity, type FrontendActivity, type FrontendEvent, type FrontendMutation, type ProtocolChatInputObject, type RuntimeTransportHealth, type SessionCatalogRow, type SessionRow, type SessionTitlePatch } from "../../../../src/protocol/runtime/app-service-types.js"
import { createWorkspaceStatusViews, WORKSPACE_STATUS_DOMAINS } from "./workspace/workspace-status-views.js"
import { holdGitDirectories, type HeldGitView } from "../../../../src/protocol/git/held-git-directories.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { isLaneBreak } from "../../../../src/protocol/client/runtime/cursor-intake.js"
import { runtimeHealth } from "../../../../src/protocol/client/runtime/runtime-health.js"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { offCommandRefusal } from "../../../../src/protocol/client/commands/off-command.js"
import { isGlobalRuntimeInvalidation } from "../../../../src/protocol/rpc/runtime-invalidation.js"
import { createCommandRoster, handlerRefusal } from "../commands/command-choices.js"
import { readWorkspaceSettings, type WorkspaceReading } from "../session-settings.js"
import type { RuntimeAuthProfileWriteScope } from "../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { browserDesktopNotifier, type DesktopNotifier } from "../notifications/desktop-notifier.js"
import { createSessionCatalog } from "./workspace/session-catalog.js"
import { createWorkspaceReader } from "./workspace/session-workspace.js"
import { createHeldSessionDetails } from "../../../../src/protocol/client/session/held-session-details.js"
import { createHeldRoles } from "./residents/session-roles.js"
import { createSessionReadings } from "./session-readings.js"
import { createAuthMonitor } from "./workspace/auth-monitor.js"
import { createModuleDomainMonitors } from "../domains/module-domain-views.js"
import { createShownReadings } from "./residents/shown-readings.js"
import { CHAT_SLOT } from "./residents/active-model.js"
import { createResidentHolds, type SessionDrafts } from "./residents/session-holds.js"
import { createUnusedSessions } from "./residents/unused-sessions.js"
import { isWindowCurrent } from "./view-state.js"
import { createResidency } from "../../../../src/protocol/client/session/residency.js"
import { createResidentSession, trimResidentBodies, WEB_RESIDENT_SESSIONS, type ResidentSession, type SessionMemory } from "./residents/session-residents.js"
import { createSeatReading, type SeatReading } from "./residents/session-seat.js"
import { capacityWaitText } from "../../../../src/protocol/client/copy/capacity-wait-copy.js"
import { formatMoment } from "../format/format-time.js"
import { withDetailEvidence } from "../../../../src/protocol/client/work/session-controls.js"
import { createSessionInput, NEW_CHAT_ENTRIES, type SessionInput } from "./session-input.js"
import type { SessionNoticeSummary, SessionState } from "./session-state.js"
import { openChat } from "../../../../src/protocol/client/chat/chat-open.js"
import { adoptedBlocks, adoptionOf, type ChatSubmissions, type UnsentChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import { createSessionNavigation, type SessionLink, type SessionMove } from "./navigation/session-navigation.js"
import { READING, type Reading, type Unanswered } from "../../../../src/protocol/runtime/reading.js"
import { failedReading } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { backgroundReads } from "../../../../src/protocol/client/runtime/background-reads.js"

/** The scope of the pane's own notice, which says why the pane moved. The
 *  runtime raises no notice under the `client.` prefix, so a dismiss of this
 *  scope stays on this page. */
const PANE_NOTICE_SCOPE = "client.pane-move"

/** What the page is looking at: one selected session, its transcript, and
 *  the catalog it was chosen from.
 *
 *  Session state is read from the protocol's catalog rather than tracked here.
 *  The runtime owns lifecycle, and a client that keeps its own copy of it
 *  eventually disagrees with the runtime about which sessions exist. So this
 *  holds a selection and the views of the sessions it keeps resident, and
 *  reads everything else.
 *
 *  The page keeps its eight most recently shown sessions resident
 *  (`session-residents.ts`), so a return shows what it kept at once and reads
 *  nothing (PI-REMOTE-008). The page holds the runners of the root chats of
 *  those sessions (ARCH-RUNTIME-023) and releases a root only when no
 *  resident session descends from it.
 *
 *  It assembles the state its views read (`SessionState`), the input and
 *  controls it dispatches (`SessionInput`), and its own navigation and
 *  catalog controls. */
export interface RuntimeSession extends SessionState, SessionInput {
  /** Which returned inputs this window sent, for its composer returns. */
  readonly submissions: Pick<ChatSubmissions, "ownsSubmission" | "settleReturned">
  onTranscriptChange?(listener: (sessionId: string, change: import("../../../../src/protocol/client/chat/transcript/transcript-store.js").TranscriptChange) => void): () => void
  /** Counts pane moves, including a return to the same session after navigation. */
  readonly navigationVersion: number
  /** Runs a built-in by id or alias, without a session when no chat is open.
   *  It executes in the runtime and answers an outcome for the caller to
   *  present; a session the outcome asks to focus is opened here, and a
   *  refused revision re-reads the roster. A name no published command owns
   *  answers the unknown-command notice and reaches no runtime. */
  invokeCommand(sessionId: string | undefined, name: string, args?: string): Promise<CommandOutcome>
  /** Holds a visible card's detail without opening its runner. Releases at the last listener. */
  subscribeSessionDetail(sessionId: string, listener: (row: SessionRow | undefined) => void): () => void
  sessionDetail(sessionId: string): SessionRow | undefined
  /** Refresh workspace settings and the seats targeted by a mutation. Defaults to the shown seat. */
  refreshSettings(scope?: RuntimeAuthProfileWriteScope): Promise<void>
  /** Records a command for the terminal menu ranking. */
  recordCommandUse(name: string): Promise<void>
  /** The row this page holds for a session: its catalog row, or the detail
   *  of a held child. Undefined for a session the page holds no row for. */
  row(sessionId: string): SessionRow | undefined
  /** What the page's surfaces left in a resident session, or undefined for a
   *  session the page does not keep. */
  memory(sessionId: string): SessionMemory | undefined
  readonly drafts: SessionDrafts
  /** The messages this page sent that the runtime has not answered, for the
   *  next page however this one goes away. A message that itself starts a
   *  new chat stays out: it never goes out again by itself. */
  unsent(): readonly UnsentChatSubmission[]
  /** The first messages, in order, that no chat has taken and the person has not taken back.
   *  The runtime has received none of them, so each can become a draft again. */
  readonly newChatInput: readonly ProtocolChatInputObject[]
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
  /** Ranked hits over the words of one session's transcript or every
   *  session's, from the runtime's index. */
  searchTranscripts(request: TranscriptSearchRequest): Promise<TranscriptSearchResult>
  /** The root chats whose messages best match, one per chat, from the same index. `signal` withdraws the search. */
  searchChats(request: ChatSearchRequest, signal?: AbortSignal): Promise<ChatSearchResult>
  projectFiles(request: ProjectFilesRequest): Promise<ProjectFilesResult>
  /** Refresh the affected auth cursors. Omit scope for the currently shown one. */
  refreshAuth(scope?: RuntimeAuthProfileWriteScope): Promise<void>
  /** Reads the background index of the shown session again now, as for Retry. */
  rereadBackground(): void
  /** Updates the supplied session titles and preserves omitted fields. */
  rename(sessionId: string, patch: SessionTitlePatch): Promise<void>
  /** Removes a chat permanently. The runtime tombstones it; there is no undo,
   *  which is why every caller confirms first. */
  remove(sessionId: string): Promise<void>
  /** Tears down a chat's live runtime and keeps its record, the way closing a
   *  tab does. Idempotent by design in the runtime, so it never needs a
   *  confirmation. */
  close(sessionId: string): Promise<void>
  /** Clears one notice. A notice the client raised about the pane needs no
   *  session; a notice the runtime raised needs the session it names. */
  dismissNotice(sessionId: string | undefined, scope: string): Promise<void>
  /** Moves a chat in the list. `beforeSessionId` is the chat it should land in
   *  front of, or null to send it to the end. */
  reorder(sessionId: string, beforeSessionId: string | null): Promise<void>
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
  onChange(listener: () => void): () => void
  dispose(): void
}

export interface RuntimeSessionOptions {
  /** A replacement restores the unsent new-chat surface, not a default session. */
  readonly initialNewChat?: boolean
  readonly connection: RuntimeConnection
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
  /** The row that the first read of a session's transcript should include,
   *  asked each time a session becomes resident. Undefined, or an undefined
   *  answer, reads the live end. */
  readonly initialBlockIndex?: (sessionId: string) => number | undefined
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
  /** The browser's notification surface. The page's own browser when absent. */
  readonly notifier?: DesktopNotifier
  /** The messages the page this one replaced handed over unanswered. */
  readonly unsent?: readonly UnsentChatSubmission[]
}

export function createRuntimeSession(options: RuntimeSessionOptions): RuntimeSession {
  let restoredNewChat = options.initialNewChat === true
  const { connection } = options
  const listeners = new Set<() => void>()
  const transcriptListeners = new Set<(sessionId: string, change: import("../../../../src/protocol/client/chat/transcript/transcript-store.js").TranscriptChange) => void>()
  const diagnostic = options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }
  backgroundReads(connection).diagnose(options.onDiagnostic, connection.reportDiagnostic)

  const catalog = createSessionCatalog({
    connection,
  })
  const commands = createCommandRoster()
  let workspace: Reading<WorkspaceReading> = READING
  const workspaceSettings = (): WorkspaceReading | undefined => workspace.kind === "ready" ? workspace.value : undefined
  const workspaceUnanswered = (newer: Unanswered): void => { workspace = workspace.kind === "ready" ? { ...workspace, newer } : newer }
  let sessionId: string | undefined
  let transportHealth: RuntimeTransportHealth = connection.health
  let initialSessionId = options.initialSessionId
  let git: HeldGitView = { directories: {} }
  let disposed = false

  // Every resident's readers listen through the residency, which makes a
  // hidden one dormant when the lane breaks, so the shown session reads first.
  const residents = createResidency<ResidentSession>({
    capacity: WEB_RESIDENT_SESSIONS,
    lanes: connection,
    dormancy: true,
    onEvict: (resident) => resident.dispose(),
  })
  /** The shown session's resident views and the handle that keeps them. */
  let shown: { readonly id: string; readonly resident: ResidentSession; readonly handle: { release(): void } } | undefined
  const visible = (): ResidentSession | undefined => shown?.resident
  let readingAhead = false
  // The seat a new chat takes, which the defaults decide.
  const defaultsSeat = createSeatReading({ connection, sessionId: undefined, slot: () => CHAT_SLOT, changed: () => emit() })
  const currentSeat = (): SeatReading => visible()?.seat ?? defaultsSeat
  function invalidateSeats(): void {
    defaultsSeat.invalidate()
    for (const id of residents.ids()) residents.get(id)?.seat.invalidate()
  }

  const emit = (): void => {
    const transcript = visible()?.transcript
    const barrier = sessionId === undefined ? undefined : readings.statuses.get(sessionId)?.settledOutputPosition
    // The empty view reports atTail before a reload reads the saved position.
    // Only a current window can tell whether the live end needs recovery.
    if (barrier !== undefined && barrier !== null && transcript?.windowCurrent && transcript.view.atTail) {
      transcript.recoverSettlement(typeof barrier === "object" ? barrier.recovery : barrier)
    }
    for (const listener of listeners) listener()
  }
  const modules = createModuleDomainMonitors({ connection, onChange: emit })
  const readings = createSessionReadings({ connection, changed: emit, keeps: (id) => residents.get(id) !== undefined })
  const roles = createHeldRoles({ connection })
  const { refreshStatus } = readings
  const detailListeners = new Map<string, Set<(row: SessionRow | undefined) => void>>()
  const children = createHeldSessionDetails({
    client: connection,
    onChange: (id) => {
      for (const listener of detailListeners.get(id) ?? []) listener(children.detail(id))
      listedSource = undefined
      readings.reconcile([...catalog.rows, ...children.rows])
      if (children.lost(id) !== undefined) navigation.forget(id)
      // Before the holds are synced: a deleted child must hand the pane to
      // the view under it, not release the root that the view still needs.
      leaveGone()
      holds.evictGone()
      holds.sync()
      const selected = sessionId
      if (selected && children.detail(selected)) void children.hold(selected).then(() => {
        if (sessionId === selected) holds.sync()
      })
      emit()
    },
  })
  /** The catalog rows, each with its detail's evidence when this client has
   *  read it (`withDetailEvidence`); the catalog row stays the authority for
   *  the rest.
   *  Recomputed only when the catalog or a held detail changes, so the
   *  view's per-paint summaries keep their identity. */
  let listed: readonly SessionCatalogRow[] = []
  let listedSource: readonly SessionCatalogRow[] | undefined
  const listedRows = (): readonly SessionCatalogRow[] => {
    if (listedSource === catalog.rows) return listed
    listedSource = catalog.rows
    listed = catalog.rows.map(row => ({
      ...withDetailEvidence(row, children.detail(row.id)),
      get step() { return catalog.step(row.id) },
    }))
    return listed
  }
  // A held detail counts for any session, a chat the catalog has not listed
  // yet among them.
  const rowOf = (id: string): SessionRow | undefined => listedRows().find((row) => row.id === id) ?? children.detail(id)
  /** True for the shown session that the runtime just created for this page. */
  const justCreated = (id: string): boolean => id === sessionId && navigation.destination.created === true
  const { submissions, ...input } = createSessionInput({
    connection, selected: () => sessionId, row: rowOf, refreshStatus, hold: children.hold, newChat: () => navigation.newChat(),
    created: justCreated,
    position: (id) => { const store = residents.get(id)?.transcript; return store?.status === "ready" ? store.view.totalBlocks : undefined },
    transcript: (id) => { const store = residents.get(id)?.transcript; return store?.status === "ready" ? store.view : undefined },
    providerSetup: () => currentAuth().providerSetup,
    providerSetupKnown: () => currentAuth().ready,
    ...(options.unsent === undefined ? {} : { unsent: options.unsent }),
  })
  submissions.subscribe(emit)
  const isListed = (id: string): boolean => catalog.rows.some((row) => row.id === id)
  const knows = (id: string): boolean => catalog.records(id) || children.has(id)
  /** The session a page opens with nothing else to open: the first live
   *  chat, else the first chat, never `gone`, a session the pane leaves
   *  before the catalog has dropped it, and never a discarded one. */
  const defaultSession = (gone?: string): string | undefined => {
    const rows = catalog.rows.filter((row) => row.id !== gone && !unused.discarded(row.id))
    return (rows.find((row) => row.lifecycleState === "active") ?? rows[0])?.id
  }
  /** Sessions this page is deleting. Their delete moves the pane itself, so
   *  the runtime's removal reaching this page first is not news to show. */
  const deleting = new Set<string>()
  const unused = createUnusedSessions({
    connection, rowOf,
    created: justCreated,
    transcript: (id) => residents.get(id)?.transcript,
    waiting: (id) => submissions.pending(id).length,
    drafts: () => holds.drafts,
    ...diagnostic,
  })
  /** Dispatches a catalog control and reads the catalog again. A refusal
   *  rejects with the runtime's words, so the control says why. */
  const settleCatalog = async (mutation: Extract<FrontendMutation, { readonly type: "session.rename" | "session.close" | "session.dismiss_notice" | "session.reorder" }>): Promise<void> => {
    const result = await connection.dispatch(mutation)
    if (!result.ok) throw new Error(result.error)
    await refreshCatalog()
  }
  /** Leaves the selected session once the runtime says it no longer has it,
   *  as after another client's delete: its held detail turned null, or the
   *  catalog dropped `unlisted`, its last catalog row, which is the only
   *  record of a chat whose detail never read. A row that became a catalog
   *  error is not dropped: the session is still there. A tap on a session
   *  that was already gone is not this move: that pane says it cannot find
   *  it. */
  function leaveGone(unlisted?: SessionRow): void {
    const gone = sessionId
    if (gone === undefined || catalog.records(gone) || deleting.has(gone)) return
    const last = children.lost(gone) ?? unlisted
    if (last === undefined) return
    options.onDiagnostic?.("selected session removed by the runtime", { sessionId: gone, parentSessionId: last.parentSessionId })
    navigation.leave(gone, last.parentSessionId ?? undefined, true)
  }
  const notifier = options.notifier ?? browserDesktopNotifier()
  const holds = createResidentHolds({
    connection, residents, children, rowOf,
    listed: (id) => catalog.records(id),
    known: knows,
    selected: () => sessionId,
    created: justCreated,
    focusReady: shownTranscriptReady,
    passiveDetails: () => [...detailListeners.keys()],
    ...diagnostic,
  })
  const selectedRoot = (): string | undefined => (sessionId === undefined ? undefined : holds.rootOf(sessionId))
  /** The nearest chat on the pane's way back, the shown one included. With no
   *  chat on it, no place is known and the owning chat stands in. A way back
   *  names chats and children alike until the catalog answers, so its chat is
   *  unknown until then. */
  const chatInFront = (): string | undefined => {
    const { openedFrom = [] } = navigation.destination
    const chat = (sessionId === undefined ? [] : [sessionId, ...openedFrom]).find(isListed)
    return chat ?? (openedFrom.length > 0 && !catalog.answered ? undefined : selectedRoot())
  }
  /** Answers once the shown transcript is current on the open lane, so the
   *  hidden roots activate behind it rather than beside it. */
  function shownTranscriptReady(): Promise<void> {
    const ready = (): boolean => disposed || isWindowCurrent(visible()?.transcript)
    if (ready()) return Promise.resolve()
    return new Promise((resolve) => {
      const check = (): void => {
        if (!ready()) return
        listeners.delete(check)
        resolve()
      }
      listeners.add(check)
    })
  }

  async function holdSelection(next: string): Promise<void> {
    const requested = navigation.version
    const outcome = await children.hold(next)
    if (sessionId !== next) return
    holds.sync()
    navigation.settle(next, requested, outcome)
  }

  /** Opens `next` in the pane: a resident session shows what it kept, and
   *  any other becomes resident and reads. A session that is neither listed
   *  nor held yet opens as a destination in progress, named by `open.label`,
   *  until its detail arrives or its read fails. */
  function openTranscript(next: string | undefined, open: SessionMove = {}): void {
    restoredNewChat = false
    const left = shown
    const use = left === undefined || left.id === next || deleting.has(left.id) ? "used" : unused.use(left.id)
    if (left !== undefined && use === "unused" && next !== undefined) options.reuseHistoryEntry?.(left.id, next)
    navigation.moved(next, open)
    sessionId = next
    readings.select(next)
    shown = undefined
    if (next !== undefined) {
      const kept = residents.get(next) !== undefined
      const resident = residents.use(next, (lanes) => createResidentSession({
        connection, lanes, sessionId: next, roles,
        initialBlockIndex: options.initialBlockIndex?.(next),
        // A chat the runtime just created is empty, so its intro shows without a read.
        ...(open.created === true ? { knownEmpty: true } : {}),
        transcriptChanged(change, store) {
          for (const listener of transcriptListeners) listener(next, change)
          const via = adoptionOf(change)
          if (via !== undefined) submissions.observe(next, adoptedBlocks(change), store.view, via)
          if (change.kind === "body" && store.view.bodies[change.blockId] !== undefined) trimResidentBodies(residents.ids().flatMap((id) => residents.get(id) ?? []), visible())
        },
        evidenceChanged: () => trimResidentBodies(residents.ids().flatMap((id) => residents.get(id) ?? []), visible()),
        changed: emit,
        ...diagnostic,
      }))
      shown = { id: next, resident, handle: residents.retain(next) }
      // A kept transcript decides whether this open reads it again, once the
      // retain has woken it; a new one reads when its lane opens.
      if (kept) void resident.transcript.open()
    }
    left?.handle.release()
    if (left !== undefined && left.resident !== shown?.resident) left.resident.transcript.readAhead(false)
    shown?.resident.transcript.readAhead(readingAhead)
    if (left !== undefined && left.id !== next) left.resident.show(false)
    defaultsSeat.show(next === undefined)
    shown?.resident.show(true)
    // The discard goes out before the release of the runner, because the
    // runtime asks the session that the runner serves what it holds.
    if (left !== undefined && use !== "used") void unused.discard(left.id)
    if (left !== undefined && use === "unused") residents.evict(left.id)
    holds.evictGone()
    holds.sync()
    emit()
    // Every way a session opens passes here: a person's selection, the row a
    // page opens on load, and the chat a first message creates. Its detail
    // is the reader of admitted actions and their ordered replacements.
    if (next !== undefined) void holdSelection(next)
  }


  /** The catalog's rows before its latest change, so a change can tell
   *  that it dropped the selected session. */
  let catalogBefore: readonly SessionCatalogRow[] = []
  /** What follows the catalog changing, whether a snapshot or a patch moved
   *  it. A selection that no longer names a live session is a selection of
   *  nothing, not a stale pointer to keep rendering; with nothing selected the
   *  address the page opened on, else the first open session, else the first
   *  row, is opened. Per-row readings follow the catalog rather than riding
   *  with it: the list paints from the rows at once, and each row's status,
   *  budget, and question fill in behind it, read once on each lane and kept
   *  current by their own patches. */
  const unsubscribeCatalog = catalog.onChange(() => {
    if (disposed) return
    const unlisted = catalogBefore.find((row) => row.id === sessionId)
    for (const row of catalogBefore) if (!catalog.records(row.id)) navigation.forget(row.id)
    catalogBefore = catalog.rows
    readings.reconcile([...catalog.rows, ...children.rows])
    leaveGone(unlisted)
    if (sessionId !== undefined && !knows(sessionId)) openTranscript(undefined)
    holds.evictGone()
    holds.sync()
    // A pending destination, a new chat or one that failed, stays until the
    // person leaves it; the catalog moving opens nothing in its place.
    if (sessionId === undefined && navigation.opening === undefined && !restoredNewChat) {
      // The address opens like any tap, even a child that no catalog lists:
      // it shows as opening until its detail answers, and a read that fails
      // says why there rather than opening another session in its place.
      // Only the runtime's answer that the session is gone opens the default
      // session, with a notice that says so.
      const preferred = initialSessionId ?? defaultSession()
      if (preferred) openTranscript(preferred, initialSessionId === undefined ? {} : { address: true })
    }
    initialSessionId = undefined
    emit()
  })

  const refreshCatalog = (): Promise<void> => catalog.resnapshot()

  /** Creates an empty chat, through any number of lost connections. The
   *  messages sent to the new chat while the runtime created it move to it,
   *  so they show there and retire there. The chat takes over a draft whose
   *  session is gone, so the drafts settle beside the creation. */
  async function createChat(): Promise<string> {
    const [created] = await Promise.all([openChat(connection), holds.settleDrafts()])
    submissions.move(NEW_CHAT_ENTRIES, created)
    return created
  }

  const navigation = createSessionNavigation({
    show: openTranscript,
    selected: () => sessionId,
    recorded: options.recordedWayBack,
    isListed,
    isHeld: (id) => children.detail(id) !== undefined,
    hold: children.hold,
    createChat,
    unused,
    missing: holds.missing,
    reuseEntry: options.reuseHistoryEntry,
    refreshCatalog,
    transcript: () => visible()?.transcript,
    fallback: defaultSession,
    emit,
    disposed: () => disposed,
  })

  const readWorkspace = createWorkspaceReader({ connection, isDisposed: () => disposed, changed: emit })

  const refreshGit = () => readWorkspace("git", () => connection.query({ type: "gitSnapshot" }), (snapshot) => { git = holdGitDirectories(git, snapshot.git) })

  // The seat in use depends on which providers are usable, so a landed auth
  // patch reads it again; a read answers with the seat's own read beside it.
  const defaultsAuth = createAuthMonitor({
    connection, scope: { kind: "defaults" },
    changed: (source) => { if (source === "patch") defaultsSeat.invalidate(); emit() },
  })
  const currentAuth = () => visible()?.auth ?? defaultsAuth
  const statusViews = createWorkspaceStatusViews({ connection, changed: emit })

  /** The workspace's settings rows, refreshed on each lane, on module and
   *  config patches, and after a mutation, never per keystroke or per
   *  switch. The compaction cap the budget gauge divides by rides them. */
  const refreshWorkspaceSettings = () => readWorkspace("settings", () => readWorkspaceSettings(connection), (value) => { workspace = { kind: "ready", value } }, (cause) => { workspaceUnanswered(failedReading(cause)) })
  // A write can finish in a different tab. Never substitute the new tab for a released target.
  async function refreshScope(scope: RuntimeAuthProfileWriteScope | undefined, field: "auth" | "seat"): Promise<void> {
    const defaults = field === "auth" ? defaultsAuth : defaultsSeat
    if (scope === undefined) return (visible()?.[field] ?? defaults).refresh()
    await Promise.all([
      scope.kind === "session" ? undefined : defaults.refresh(),
      scope.kind === "defaults" ? undefined : residents.get(scope.sessionId)?.[field].refresh(),
    ])
  }
  const readingsShown = createShownReadings({ sessionId: () => shown?.id, auth: currentAuth, seat: currentSeat, workspace: () => workspace })

  const refreshCommands = () => readWorkspace("command catalog", () => connection.query({ type: "commandCatalog" }), (published) => commands.accept(published))

  const selectedActivity = (): FrontendActivity | undefined => (sessionId === undefined ? undefined : readings.statuses.get(sessionId)?.activity)

  /** Reads every workspace reading again, because the runtime may have
   *  changed any of them while this page could not hear it. The auth and
   *  update views and the held session details read themselves. */
  // Each lane seeds the page, and nothing reads before the first lane opens.
  // A cold load opens the session its address names beside the catalog read,
  // not after it: the connection sends the transcript read first, and the
  // open reads the settings and the seat for that session itself.
  function seedWorkspace(): void {
    roles.refresh()
    // A seat may have changed while this page could not hear it: the shown
    // one reads now, a hidden one when it is shown.
    invalidateSeats()
    const known = initialSessionId
    if (known !== undefined && sessionId === undefined && navigation.opening === undefined) {
      initialSessionId = undefined
      openTranscript(known, { address: true })
    }
    for (const read of [refreshCatalog, refreshCommands, refreshWorkspaceSettings, refreshGit]) void read()
  }
  const stopLanes = connection.onLane(() => { if (!disposed) seedWorkspace() })

  const unsubscribe = connection.subscribe((event: FrontendEvent) => {
    if (disposed || event.type !== "patch") return
    if (isGlobalRuntimeInvalidation(event.patch)) {
      // A lane break reads nothing: the next lane reads everything.
      if (isLaneBreak(event.patch)) catalog.accept(event.patch)
      else seedWorkspace()
      return
    }
    if (event.patch.cursor.domain === "modules" || event.patch.cursor.domain === "config") {
      void refreshWorkspaceSettings()
      invalidateSeats()
      if (event.patch.cursor.domain === "modules") void refreshCommands()
      return
    }
    if (event.patch.cursor.domain === "auth" || WORKSPACE_STATUS_DOMAINS.has(event.patch.cursor.domain)) return
    if (event.patch.cursor.scope === "session" && event.patch.cursor.domain === "roles") {
      roles.accept(event.patch)
      return
    }
    if (event.patch.cursor.domain === "git") {
      void refreshGit()
      return
    }
    if (event.patch.cursor.domain === "commands") {
      void refreshCommands()
      return
    }
    if (event.patch.cursor.domain === "executor" || event.patch.cursor.domain === "service") {
      catalog.accept(event.patch)
      return
    }
    const { patch } = event
    if (patch.cursor.domain === "session") catalog.accept(patch)
  })

  const unsubscribeState = connection.onHealthChange((next) => {
    transportHealth = next
    emit()
  })

  // A page that took over messages its predecessor had not delivered opens
  // their chat now rather than on the first lane, which a connection that
  // stays down never opens: the messages stay queued in view while the page
  // attaches (PI-INTERACTION-024). The open is the address's open, so a
  // session the runtime no longer has opens the default chat and says so.
  const restored = initialSessionId ?? (restoredNewChat ? undefined : options.unsent?.[0]?.sessionId)
  if (sessionId === undefined && restored !== undefined && options.unsent?.some((entry) => entry.sessionId === restored)) {
    initialSessionId = undefined
    openTranscript(restored, { address: true })
  }

  return {
    get desktopNotifier() { return notifier },
    get commands() { return commands },
    get projectRoot() { return catalog.projectRoot },
    get projectShell() { return catalog.projectShell },
    get runtimeVersion() { return catalog.runtimeVersion },
    get runtimeBuildId() { return catalog.runtimeBuildId },
    get git() { return git },
    get seat() { return readingsShown.seat },
    get seatEfforts() { return readingsShown.seatEfforts },
    async recordCommandUse(name) {
      await connection.dispatch({ type: "command_usage.record", name })
    },
    get budget() { return readings.budgetSummary(workspaceSettings()?.compactionThreshold, rowOf) },
    get settings() { return workspaceSettings() },
    get panelSettings() { return readingsShown.panelSettings },
    get update() { return statusViews.update },
    get gitAiAttribution() { return statusViews.gitAiAttribution },
    async refreshSettings(scope) {
      if ((workspace.kind === "ready" ? workspace.newer : workspace)?.kind === "failed") {
        workspaceUnanswered(READING)
        emit()
      }
      await Promise.all([refreshWorkspaceSettings(), refreshScope(scope, "seat")])
    },
    get pendingQuestions() { return readings.pendingQuestions },
    get waitingSessions() { return statusViews.waitingSessions },
    get unreadChats() { return statusViews.unreadChats },
    get chatTurns() { return statusViews.chatTurns },
    get backgroundIndex() { return visible()?.background },
    row: rowOf,
    get modules() { return modules.views(visible()?.modules) },
    memory: (target) => residents.get(target)?.memory,
    drafts: holds.drafts,
    get notices() {
      const row = sessionId === undefined ? undefined : rowOf(sessionId)
      const moved = navigation.destination.notice
      return [...(moved === undefined ? [] : [{ scope: PANE_NOTICE_SCOPE, severity: "info", ...moved }]), ...(row?.notices ?? []).map((notice): SessionNoticeSummary => ({
        scope: notice.scope,
        severity: notice.severity,
        title: notice.title,
        // The runtime's own message holds the time on its computer's clock.
        message: notice.wait === undefined ? notice.message : capacityWaitText(notice.wait, row?.kind === "chat", formatMoment),
        ...(notice.action?.label === undefined ? {} : { actionLabel: notice.action.label }),
        ...(notice.action?.command === undefined ? {} : { actionCommand: notice.action.command }),
      }))]
    },
    get providers() { return currentAuth().providers },
    get authStatus() { return readingsShown.authStatus },
    get defaultAuthStatus() { return defaultsAuth.reading },
    get providerSetup() { return currentAuth().providerSetup },
    get sessionId() { return sessionId },
    get navigationVersion() { return navigation.version },
    get rootSessionId() { return selectedRoot() },
    get chatSessionId() { return chatInFront() },
    get destination() { return navigation.destination },
    get opening() { return navigation.opening },
    get sessions() { return listedRows() },
    get children() { return children.rows },
    sessionDetail: (id) => children.detail(id),
    subscribeSessionDetail(id, listener) {
      let subscribers = detailListeners.get(id)
      if (subscribers === undefined) { subscribers = new Set(); detailListeners.set(id, subscribers) }
      subscribers.add(listener)
      void children.holdSession(id)
      return () => {
        subscribers.delete(listener)
        if (subscribers.size === 0) detailListeners.delete(id)
        holds.sync()
      }
    },
    roleAssignments: (targetSessionId) => roles.get(targetSessionId),
    subscribeRoleAssignments: (targetSessionId, listener) => roles.subscribe(targetSessionId, listener),
    keepRoleAssignments: roles.keep,
    get sessionErrors() { return catalog.errors },
    get transcript() { return visible()?.transcript },
    get health() { return runtimeHealth(transportHealth, catalog.service, catalog.executor) },
    get executionCwd() { return sessionId === undefined ? undefined : rowOf(sessionId)?.executionCwd },
    get busy() { return isActiveActivity(selectedActivity()) },
    get activity() { return selectedActivity() },
    get statuses() { return readings.statuses },
    subscribeStatus: (targetSessionId, listener) => readings.subscribeStatus(targetSessionId, listener),
    ...input,
    get localSubmissions() { return submissions.pending(sessionId ?? NEW_CHAT_ENTRIES) },
    get recalledSubmissions() { return submissions.recalled() },
    get newChatInput() { return submissions.pending(NEW_CHAT_ENTRIES).map((entry) => entry.input) },
    unsent: () => submissions.unsent().filter((entry) => entry.sessionId !== NEW_CHAT_ENTRIES),
    openNew: navigation.openNew,
    newChat: navigation.newChat,
    refreshAuth: (scope) => refreshScope(scope, "auth"),
    rereadBackground: () => { visible()?.rereadBackground() },
    async invokeCommand(target, name, args) {
      const argument = args === undefined || args.length === 0 ? undefined : args
      const builtIn = commands.builtIn(name)
      if (!builtIn) return { kind: "unavailable", message: offCommandRefusal(commands.offCommands, name) ?? UNKNOWN_COMMAND_NOTICE }
      const refusal = handlerRefusal(builtIn, target === undefined ? undefined : rowOf(target))
      if (refusal !== undefined) return { kind: "unavailable", message: refusal }
      const placement = navigation.version
      const outcome = await connection.dispatch({
        type: "command.invoke", id: builtIn.id, revision: builtIn.revision,
        ...(target === undefined ? {} : { sessionId: target }),
        ...(argument === undefined ? {} : { argument }),
      })
      if (disposed) return outcome
      if (outcome.kind === "focus-session") {
        if (placement === navigation.version) openTranscript(outcome.sessionId)
        await refreshCatalog()
      }
      else if (outcome.kind === "stale") await refreshCommands()
      return outcome
    },
    rename: (target, patch) => settleCatalog({ type: "session.rename", sessionId: target, ...patch }),
    async remove(target) {
      const parentSessionId = rowOf(target)?.parentSessionId ?? undefined
      deleting.add(target)
      try {
        const result = await connection.dispatch({ type: "session.delete", sessionId: target })
        // A refused delete leaves the session, its detail, and the pane as they were.
        if (!result.ok) throw new Error(result.error)
        navigation.forget(target)
        children.forget(target)
        // The person may have moved on while the delete ran. Only a pane that
        // still shows the deleted session moves, by the same rule as a delete
        // that another client made, but with no notice: the person did this.
        if (target === sessionId) navigation.leave(target, parentSessionId, false)
        // The composer kept the draft as the pane moved. The person deleted it with its session.
        holds.drafts.inactive.delete(target)
      } finally { deleting.delete(target) }
      await refreshCatalog()
    },
    async close(target) {
      // A close removes a chat that holds nothing of the person's
      // (PI-INTERACTION-075). A pane that still shows it then moves as after
      // a delete, with no notice: the person did this.
      deleting.add(target)
      try {
        await settleCatalog({ type: "session.close", sessionId: target })
        if (target === sessionId && !catalog.records(target)) navigation.leave(target, undefined, false)
      } finally { deleting.delete(target) }
    },
    async dismissNotice(target, scope) {
      if (scope === PANE_NOTICE_SCOPE) { navigation.dismissNotice(); return }
      if (target !== undefined) await settleCatalog({ type: "session.dismiss_notice", sessionId: target, scope })
    },
    reorder: (target, beforeSessionId) => settleCatalog({ type: "session.reorder", sessionId: target, beforeSessionId }),
    select: navigation.select,
    async openAround(next, target, mode) {
      // A search hit is a tap like any other: the pane moves to its session
      // at once, and the landing reads the new transcript behind the move.
      if (next !== sessionId) void navigation.select(next)
      const resident = visible()
      if (!resident) return undefined
      const { transcript, memory } = resident
      const id = await transcript.openAround(target, mode)
      delete memory.watchHit
      if (!id?.startsWith("system:")) return id
      const hit = transcript.view.blocks.find(block => blockIdentity(block) === id)
      if (hit?.kind !== "system" || hit.watch?.toolUseId === undefined) return id
      const command = await transcript.openAround(hit.watch.toolUseId)
      if (command !== undefined) memory.watchHit = hit
      return command
    },
    searchTranscripts: (request) => connection.query({ type: "transcriptSearch", request }),
    searchChats: (request, signal) => connection.query({ type: "chatSearch", request }, signal ? { signal } : undefined),
    projectFiles: (request) => connection.query({ type: "projectFiles", request }),
    async loadOlder() {
      return await visible()?.transcript.loadOlder() ?? false
    },
    async loadNewer() {
      return await visible()?.transcript.loadNewer() ?? false
    },
    async loadAround(blockIndex, signal) {
      const transcript = visible()?.transcript
      if (await transcript?.openAround({ blockIndex, signal }) !== undefined) return "held"
      return transcript?.windowCurrent && !signal.aborted && blockIndex >= transcript.view.totalBlocks ? "gone" : "unread"
    },
    readAhead(on) {
      readingAhead = on
      visible()?.transcript.readAhead(on)
    },
    submissions,
    onTranscriptChange(listener) { transcriptListeners.add(listener); return () => { transcriptListeners.delete(listener) } },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose() {
      disposed = true
      readWorkspace.dispose()
      stopLanes()
      holds.dispose()
      defaultsAuth.dispose()
      statusViews.dispose()
      unsubscribe()
      unsubscribeState()
      unsubscribeCatalog()
      submissions.dispose()
      catalog.dispose()
      children.dispose()
      roles.dispose()
      readings.dispose()
      residents.dispose()
      defaultsSeat.dispose()
      modules.dispose()
      listeners.clear()
      transcriptListeners.clear()
    },
  }
}

