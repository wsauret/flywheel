import { isGlobalRuntimeInvalidation } from "../../../../src/protocol/rpc/runtime-invalidation.js"
import type { FrontendEvent, FrontendMutation, RuntimeTransportHealth, SessionCatalogRow, SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthProfileWriteScope } from "../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { holdGitDirectories, type HeldGitView } from "../../../../src/protocol/git/held-git-directories.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { isLaneBreak } from "../../../../src/protocol/client/runtime/cursor-intake.js"
import { runtimeHealth } from "../../../../src/protocol/client/runtime/runtime-health.js"
import { failedReading } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { backgroundReads } from "../../../../src/protocol/client/runtime/background-reads.js"
import { createHeldSessionDetails } from "../../../../src/protocol/client/session/held-session-details.js"
import { createResidency } from "../../../../src/protocol/client/session/residency.js"
import { openChat } from "../../../../src/protocol/client/chat/chat-open.js"
import { adoptedBlocks, adoptionOf, type UnsentChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { TranscriptChange, TranscriptStore } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { withDetailEvidence } from "../../../../src/protocol/client/work/session-controls.js"
import { READING, type Reading, type Unanswered } from "../../../../src/protocol/runtime/reading.js"
import { createActionLedger } from "./workspace/action-ledger.js"
import { createCommandRoster } from "../commands/command-choices.js"
import { readWorkspaceSettings, type WorkspaceReading } from "../session-settings.js"
import { browserDesktopNotifier, type DesktopNotifier } from "../notifications/desktop-notifier.js"
import { createModuleDomainMonitors } from "../domains/module-domain-views.js"
import { createHeldRoles } from "./residents/session-roles.js"
import { CHAT_SLOT } from "./residents/active-model.js"
import { createResidentHolds } from "./residents/session-holds.js"
import { createResidentSession, trimResidentBodies, WEB_RESIDENT_SESSIONS, type ResidentSession } from "./residents/session-residents.js"
import { createSeatReading } from "./residents/session-seat.js"
import { createUnusedSessions } from "./residents/unused-sessions.js"
import { createSessionReadings } from "./session-readings.js"
import type { Workspace } from "./session-state.js"
import type { ComposerCheckpoint } from "../input/input-reload-checkpoint.js"
import { createSessionView, type AttachedView } from "./session.js"
import { createAuthMonitor } from "./workspace/auth-monitor.js"
import { createOutbox, NEW_CHAT_ENTRIES } from "./workspace/outbox.js"
import { createSessionCatalog } from "./workspace/session-catalog.js"
import { createSessionDrafts } from "./workspace/session-drafts.js"
import { createWorkspaceReader } from "./workspace/session-workspace.js"
import { createWorkspaceStatusViews, WORKSPACE_STATUS_DOMAINS } from "./workspace/workspace-status-views.js"

export interface WorkspaceOptions {
  readonly connection: RuntimeConnection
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
  /** The unsent input that the page this one replaced left. */
  readonly drafts?: ComposerCheckpoint | undefined
}

export function createWorkspace(options: WorkspaceOptions): Workspace {
  const { connection } = options
  const transcriptListeners = new Set<(sessionId: string, change: TranscriptChange) => void>()
  const diagnostic = options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }
  backgroundReads(connection).diagnose(options.onDiagnostic, connection.reportDiagnostic)

  /** The open views, the center first. */
  const views: AttachedView[] = []
  const shows = (id: string | undefined): boolean => views.some(({ view }) => view.sessionId === id)
  /** Signals the views that show `id`, or every view for a change of what they
   *  share. A view with no session shows the messages of the new chat. */
  const signal = (id?: string): void => {
    for (const attached of views) if (id === undefined || (attached.view.sessionId ?? NEW_CHAT_ENTRIES) === id) attached.signal()
  }
  const changed = (): void => { signal() }

  const catalog = createSessionCatalog({ connection })
  const commands = createCommandRoster()
  const ledger = createActionLedger()
  let settings: Reading<WorkspaceReading> = READING
  const settingsUnanswered = (newer: Unanswered): void => { settings = settings.kind === "ready" ? { ...settings, newer } : newer }
  let transportHealth: RuntimeTransportHealth = connection.health
  let git: HeldGitView = { directories: {} }
  let laneOpened = false
  let disposed = false

  // Every resident's readers listen through the residency, which makes a
  // hidden one dormant when the lane breaks, so the shown sessions read first.
  const residents = createResidency<ResidentSession>({
    capacity: WEB_RESIDENT_SESSIONS,
    lanes: connection,
    dormancy: true,
    onEvict: (resident) => resident.dispose(),
  })
  // The seat a new chat takes, which the defaults decide.
  const defaultsSeat = createSeatReading({ connection, sessionId: undefined, slot: () => CHAT_SLOT, changed })
  function invalidateSeats(): void {
    defaultsSeat.invalidate()
    for (const id of residents.ids()) residents.get(id)?.seat.invalidate()
  }

  const modules = createModuleDomainMonitors({ connection, onChange: changed })
  const readings = createSessionReadings({ connection, changed: signal, shows, keeps: (id) => residents.get(id) !== undefined })
  const roles = createHeldRoles({ connection })
  const detailListeners = new Map<string, Set<(row: SessionRow | undefined) => void>>()
  const children = createHeldSessionDetails({
    client: connection,
    onChange: (id) => {
      for (const listener of detailListeners.get(id) ?? []) listener(children.detail(id))
      listedSource = undefined
      readings.reconcile([...catalog.rows, ...children.rows])
      if (children.lost(id) !== undefined) for (const attached of views) attached.forget(id)
      // Before the holds are synced: a deleted child must hand its view to
      // the one under it, not release the root that the view still needs.
      for (const attached of views) attached.leaveGone()
      holds.evictGone()
      holds.sync()
      for (const { view: { sessionId: shown } } of views) {
        if (shown !== undefined && children.detail(shown)) void children.hold(shown).then(() => { if (shows(shown)) holds.sync() })
      }
      signal()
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
  /** True for a shown session that the runtime just created for this page. */
  const justCreated = (id: string): boolean => views.some(({ view }) => view.sessionId === id && view.destination.created === true)
  const readTranscript = (id: string): TranscriptStore["view"] | undefined => { const store = residents.get(id)?.transcript; return store?.status === "ready" ? store.view : undefined }
  const authOf = (id: string) => residents.get(id)?.auth ?? defaultsAuth
  const submissions = createOutbox({
    connection, row: rowOf, refreshStatus: readings.refreshStatus, hold: children.hold,
    async newChat() {
      const [center] = views
      if (center === undefined) throw new Error("No view is open")
      return center.view.newChat()
    },
    created: justCreated,
    position: (id) => readTranscript(id)?.totalBlocks,
    transcript: readTranscript,
    providerSetup: (id) => authOf(id).providerSetup,
    providerSetupKnown: (id) => authOf(id).ready,
    ...(options.unsent === undefined ? {} : { unsent: options.unsent }),
  })
  submissions.subscribe(signal)
  const deleting = new Set<string>()
  const drafts = createSessionDrafts({ orphaned: (id) => holds.orphaned(id), saved: options.drafts })
  const unused = createUnusedSessions({
    connection, rowOf,
    created: justCreated,
    transcript: (id) => residents.get(id)?.transcript,
    waiting: (id) => submissions.pending(id).length,
    drafts,
    ...diagnostic,
  })
  /** Dispatches a catalog control and reads the catalog again. A refusal
   *  rejects with the runtime's words, so the control says why. */
  const settleCatalog = async (mutation: Extract<FrontendMutation, { readonly type: "session.rename" | "session.close" | "session.dismiss_notice" | "session.reorder" }>): Promise<void> => {
    const result = await connection.dispatch(mutation)
    if (!result.ok) throw new Error(result.error)
    await catalog.resnapshot()
  }
  const notifier = options.notifier ?? browserDesktopNotifier()
  const holds = createResidentHolds({
    connection, residents, children, rowOf, shows, drafts,
    listed: (id) => catalog.records(id),
    known: (id) => catalog.records(id) || children.has(id),
    focused: () => views.map(({ view }) => view.rootSessionId),
    created: justCreated,
    focusReady: async () => { await Promise.all(views.map((attached) => attached.ready())) },
    passiveDetails: () => [...detailListeners.keys()],
    ...diagnostic,
  })
  const trim = (): void => { trimResidentBodies(residents.ids().flatMap((id) => residents.get(id) ?? []), new Set(views.map((attached) => attached.resident))) }
  const reside = (id: string, created: boolean): ResidentSession => residents.use(id, (lanes) => createResidentSession({
    connection, lanes, sessionId: id, roles,
    initialBlockIndex: options.initialBlockIndex?.(id),
    // A chat the runtime just created is empty, so its intro shows without a read.
    ...(created ? { knownEmpty: true } : {}),
    transcriptChanged(change, store) {
      for (const listener of transcriptListeners) listener(id, change)
      const via = adoptionOf(change)
      if (via !== undefined) submissions.observe(id, adoptedBlocks(change), store.view, via)
      if (change.kind === "body" && store.view.bodies[change.blockId] !== undefined) trim()
    },
    evidenceChanged: trim,
    changed: () => { signal(id) },
    ...diagnostic,
  }))

  /** The catalog's rows before its latest change, so a change can tell
   *  that it dropped a shown session. */
  let catalogBefore: readonly SessionCatalogRow[] = []
  /** What follows the catalog changing, whether a snapshot or a patch moved
   *  it. Per-row readings follow the catalog rather than riding
   *  with it: the list paints from the rows at once, and each row's status,
   *  budget, and question fill in behind it, read once on each lane and kept
   *  current by their own patches. */
  const unsubscribeCatalog = catalog.onChange(() => {
    if (disposed) return
    const before = catalogBefore
    catalogBefore = catalog.rows
    for (const row of before) if (!catalog.records(row.id)) for (const attached of views) attached.forget(row.id)
    readings.reconcile([...catalog.rows, ...children.rows])
    for (const attached of views) attached.followCatalog(before)
    holds.evictGone()
    holds.sync()
    signal()
  })

  /** Creates an empty chat, through any number of lost connections. The
   *  messages sent to the new chat while the runtime created it move to it,
   *  so they show there and retire there. The chat takes over a draft whose
   *  session is gone, so the drafts settle beside the creation. */
  async function createChat(): Promise<string> {
    const [created] = await Promise.all([openChat(connection), holds.settleDrafts()])
    submissions.move(NEW_CHAT_ENTRIES, created)
    return created
  }

  const readWorkspace = createWorkspaceReader({ connection, isDisposed: () => disposed, changed })

  const refreshGit = () => readWorkspace("git", () => connection.query({ type: "gitSnapshot" }), (snapshot) => { git = holdGitDirectories(git, snapshot.git) })

  // The seat in use depends on which providers are usable, so a landed auth
  // patch reads it again; a read answers with the seat's own read beside it.
  const defaultsAuth = createAuthMonitor({
    connection, scope: { kind: "defaults" },
    changed: (source) => { if (source === "patch") defaultsSeat.invalidate(); signal() },
  })
  const defaults = { auth: defaultsAuth, seat: defaultsSeat }
  const statusViews = createWorkspaceStatusViews({ connection, changed })

  /** The workspace's settings rows, refreshed on each lane, on module and
   *  config patches, and after a mutation, never per keystroke or per
   *  switch. The compaction cap the budget gauge divides by rides them. */
  const refreshWorkspaceSettings = () => readWorkspace("settings", () => readWorkspaceSettings(connection), (value) => { settings = { kind: "ready", value } }, (cause) => { settingsUnanswered(failedReading(cause)) })
  // A write can finish in a different tab. Never substitute the new tab for a released target.
  async function refreshScope(scope: RuntimeAuthProfileWriteScope, field: "auth" | "seat"): Promise<void> {
    await Promise.all([
      scope.kind === "session" ? undefined : defaults[field].refresh(),
      scope.kind === "defaults" ? undefined : residents.get(scope.sessionId)?.[field].refresh(),
    ])
  }

  const refreshCommands = () => readWorkspace("command catalog", () => connection.query({ type: "commandCatalog" }), (published) => commands.accept(published))

  /** Reads every workspace reading again, because the runtime may have
   *  changed any of them while this page could not hear it. The auth and
   *  update views and the held session details read themselves. */
  // Each lane seeds the page, and nothing reads before the first lane opens.
  // A cold load opens the session its address names beside the catalog read,
  // not after it: the connection sends the transcript read first, and the
  // open reads the settings and the seat for that session itself.
  function seedWorkspace(): void {
    roles.refresh()
    // A seat may have changed while this page could not hear it: a shown
    // one reads now, a hidden one when it is shown.
    invalidateSeats()
    for (const attached of views) attached.openAddress()
    for (const read of [catalog.resnapshot, refreshCommands, refreshWorkspaceSettings, refreshGit]) void read()
  }
  const stopLanes = connection.onLane(() => {
    laneOpened = true
    if (!disposed) seedWorkspace()
  })

  const unsubscribe = connection.subscribe((event: FrontendEvent) => {
    if (disposed || event.type !== "patch") return
    const { patch } = event
    if (isGlobalRuntimeInvalidation(patch)) {
      // A lane break reads nothing: the next lane reads everything.
      if (isLaneBreak(patch)) catalog.accept(patch)
      else seedWorkspace()
      return
    }
    if (patch.cursor.domain === "modules" || patch.cursor.domain === "config") {
      void refreshWorkspaceSettings()
      invalidateSeats()
      if (patch.cursor.domain === "modules") void refreshCommands()
      return
    }
    if (patch.cursor.domain === "auth" || WORKSPACE_STATUS_DOMAINS.has(patch.cursor.domain)) return
    if (patch.cursor.scope === "session" && patch.cursor.domain === "roles") {
      roles.accept(patch)
      return
    }
    if (patch.cursor.domain === "git") {
      void refreshGit()
      return
    }
    if (patch.cursor.domain === "commands") {
      void refreshCommands()
      return
    }
    if (patch.cursor.domain === "executor" || patch.cursor.domain === "service" || patch.cursor.domain === "session") catalog.accept(patch)
  })

  const unsubscribeState = connection.onHealthChange((next) => {
    transportHealth = next
    signal()
  })

  const workspace: Workspace = {
    openView(viewOptions = {}) {
      const attached = createSessionView({
        workspace, connection, catalog, children, residents, holds, readings, modules, submissions, unused, defaults, shows, reside, deleting, createChat, refreshCommands,
        settings: () => settings,
        dismissNotice: (sessionId, scope) => settleCatalog({ type: "session.dismiss_notice", sessionId, scope }),
        disposed: () => disposed,
        ...diagnostic,
      }, viewOptions)
      views.push(attached)
      // A view that opens after the workspace has read takes what it missed.
      if (laneOpened) attached.openAddress()
      attached.openUnsent()
      if (catalog.answered) attached.followCatalog([])
      return attached.view
    },
    closeView(view) {
      const index = views.findIndex((attached) => attached.view === view)
      const [attached] = index < 0 ? [] : views.splice(index, 1)
      attached?.end()
    },
    ledger,
    get desktopNotifier() { return notifier },
    get commands() { return commands },
    get projectRoot() { return catalog.projectRoot },
    get projectShell() { return catalog.projectShell },
    get runtimeVersion() { return catalog.runtimeVersion },
    get runtimeBuildId() { return catalog.runtimeBuildId },
    get git() { return git },
    get health() { return runtimeHealth(transportHealth, catalog.service, catalog.executor) },
    async recordCommandUse(name) {
      await connection.dispatch({ type: "command_usage.record", name })
    },
    get settings() { return settings.kind === "ready" ? settings.value : undefined },
    get update() { return statusViews.update },
    get gitAiAttribution() { return statusViews.gitAiAttribution },
    async refreshSettings(scope) {
      if ((settings.kind === "ready" ? settings.newer : settings)?.kind === "failed") {
        settingsUnanswered(READING)
        signal()
      }
      await Promise.all([refreshWorkspaceSettings(), refreshScope(scope, "seat")])
    },
    refreshAuth: (scope) => refreshScope(scope, "auth"),
    get defaultAuthStatus() { return defaultsAuth.reading },
    get pendingQuestions() { return readings.pendingQuestions },
    get waitingSessions() { return statusViews.waitingSessions },
    get unreadChats() { return statusViews.unreadChats },
    get chatTurns() { return statusViews.chatTurns },
    get statuses() { return readings.statuses },
    subscribeStatus: readings.subscribeStatus,
    row: rowOf,
    get sessions() { return listedRows() },
    get sessionErrors() { return catalog.errors },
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
    roleAssignments: roles.get,
    subscribeRoleAssignments: roles.subscribe,
    keepRoleAssignments: roles.keep,
    memory: (id) => residents.get(id)?.memory,
    drafts,
    submissions,
    get recalledSubmissions() { return submissions.recalled() },
    get newChatInput() { return submissions.pending(NEW_CHAT_ENTRIES).map((entry) => entry.input) },
    unsent: () => submissions.unsent().filter((entry) => entry.sessionId !== NEW_CHAT_ENTRIES),
    onTranscriptChange(listener) { transcriptListeners.add(listener); return () => { transcriptListeners.delete(listener) } },
    searchTranscripts: (request) => connection.query({ type: "transcriptSearch", request }),
    projectFiles: (request) => connection.query({ type: "projectFiles", request }),
    rename: (target, patch) => settleCatalog({ type: "session.rename", sessionId: target, ...patch }),
    async remove(target) {
      const parentSessionId = rowOf(target)?.parentSessionId ?? undefined
      deleting.add(target)
      try {
        const result = await connection.dispatch({ type: "session.delete", sessionId: target })
        // A refused delete leaves the session, its detail, and its view as they were.
        if (!result.ok) throw new Error(result.error)
        for (const attached of views) attached.forget(target)
        children.forget(target)
        // The person may have moved on while the delete ran. Only a view that
        // still shows the deleted session moves, by the same rule as a delete
        // that another client made, but with no notice: the person did this.
        for (const attached of views) if (attached.view.sessionId === target) attached.leave(target, parentSessionId, false)
        // The person deleted the draft with its session.
        drafts.delete(target)
      } finally { deleting.delete(target) }
      await catalog.resnapshot()
    },
    async close(target) {
      // A close removes a chat that holds nothing of the person's
      // (PI-INTERACTION-075). A view that still shows it then moves as after
      // a delete, with no notice: the person did this.
      deleting.add(target)
      try {
        await settleCatalog({ type: "session.close", sessionId: target })
        if (!catalog.records(target)) for (const attached of views) if (attached.view.sessionId === target) attached.leave(target, undefined, false)
      } finally { deleting.delete(target) }
    },
    reorder: (target, beforeSessionId) => settleCatalog({ type: "session.reorder", sessionId: target, beforeSessionId }),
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
      ledger.dispose()
      transcriptListeners.clear()
    },
  }
  return workspace
}
