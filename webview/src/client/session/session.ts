import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { isActiveActivity, type SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { HeldSessionDetails } from "../../../../src/protocol/client/session/held-session-details.js"
import type { Residency } from "../../../../src/protocol/client/session/residency.js"
import type { ChatSubmissions } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { Reading } from "../../../../src/protocol/runtime/reading.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { offCommandRefusal } from "../../../../src/protocol/client/commands/off-command.js"
import { capacityWaitText } from "../../../../src/protocol/client/copy/capacity-wait-copy.js"
import { handlerRefusal } from "../commands/command-choices.js"
import type { WorkspaceReading } from "../session-settings.js"
import type { ModuleDomainMonitors } from "../domains/module-domain-views.js"
import { formatMoment } from "../format/format-time.js"
import type { SessionCatalog } from "./workspace/session-catalog.js"
import type { AuthMonitor } from "./workspace/auth-monitor.js"
import { NEW_CHAT_ENTRIES } from "./workspace/outbox.js"
import type { SessionReadings } from "./session-readings.js"
import type { ResidentHolds } from "./residents/session-holds.js"
import type { ResidentSession } from "./residents/session-residents.js"
import type { SeatReading } from "./residents/session-seat.js"
import { createShownReadings } from "./residents/shown-readings.js"
import type { UnusedSessions } from "./residents/unused-sessions.js"
import { createSessionInput } from "./session-input.js"
import type { SessionNoticeSummary, SessionView, SessionViewOptions, Workspace } from "./session-state.js"
import { createSessionNavigation, type SessionMove, type SessionNavigation } from "./navigation/session-navigation.js"
import { isWindowCurrent } from "./view-state.js"

/** The scope of the pane's own notice, which says why the pane moved. The
 *  runtime raises no notice under the `client.` prefix, so a dismiss of this
 *  scope stays on this page. */
const PANE_NOTICE_SCOPE = "client.pane-move"

/** The owners in the workspace that a view works with. */
export interface SessionViewDeps {
  readonly workspace: Workspace
  readonly connection: RuntimeConnection
  readonly catalog: Pick<SessionCatalog, "rows" | "answered" | "records" | "resnapshot">
  readonly children: Pick<HeldSessionDetails, "detail" | "has" | "hold" | "lost">
  readonly residents: Pick<Residency<ResidentSession>, "get" | "retain" | "evict">
  readonly holds: Pick<ResidentHolds, "rootOf" | "sync" | "evictGone" | "missing">
  readonly readings: Pick<SessionReadings, "statuses" | "budgetSummary" | "moved" | "refreshStatus">
  readonly modules: Pick<ModuleDomainMonitors, "views">
  readonly submissions: ChatSubmissions
  readonly unused: UnusedSessions
  /** The readings that a view with no session shows. */
  readonly defaults: { readonly auth: AuthMonitor; readonly seat: SeatReading }
  readonly settings: () => Reading<WorkspaceReading>
  /** Whether a view shows `sessionId`, or shows no session. */
  readonly shows: (sessionId: string | undefined) => boolean
  /** Makes the session resident and answers its views. */
  readonly reside: (sessionId: string, created: boolean) => ResidentSession
  /** The sessions this page is deleting. Their delete moves the view itself,
   *  so the runtime's removal reaching this page first is not news to show. */
  readonly deleting: ReadonlySet<string>
  readonly createChat: () => Promise<string>
  readonly refreshCommands: () => Promise<void>
  readonly dismissNotice: (sessionId: string, scope: string) => Promise<void>
  readonly disposed: () => boolean
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: ((message: string, detail?: unknown) => void) | undefined
}

/** A view as its workspace drives it. */
export interface AttachedView extends Pick<SessionNavigation, "forget" | "leave"> {
  readonly view: SessionView
  readonly resident: ResidentSession | undefined
  /** Tells the readers of the view that something it shows changed. */
  signal(): void
  /** Opens the session that the page's address names, on the first lane. */
  openAddress(): void
  /** Opens the chat of messages that the page before this one left undelivered. */
  openUnsent(): void
  /** Leaves the session once the runtime says it no longer has it. */
  leaveGone(unlisted?: SessionRow): void
  /** Follows a change of the catalog, whose rows were `before`. */
  followCatalog(before: readonly SessionRow[]): void
  /** Answers once the shown transcript is current on the open lane, or the view ended. */
  ready(): Promise<void>
  /** Lets go of the shown session. The workspace no longer lists the view. */
  end(): void
}

export function createSessionView(deps: SessionViewDeps, options: SessionViewOptions): AttachedView {
  const { workspace, connection, catalog, children, residents, holds, readings, submissions, unused, defaults, disposed } = deps
  const listeners = new Set<() => void>()
  let restoredNewChat = options.initialNewChat === true
  let initialSessionId = options.initialSessionId
  let sessionId: string | undefined
  /** The shown session's resident views and the handle that keeps them. */
  let shown: { readonly id: string; readonly resident: ResidentSession; readonly handle: { release(): void } } | undefined
  let readingAhead = false
  const visible = (): ResidentSession | undefined => shown?.resident
  const currentAuth = (): AuthMonitor => visible()?.auth ?? defaults.auth
  const status = (): StatusView | undefined => sessionId === undefined ? undefined : readings.statuses.get(sessionId)
  const isListed = (id: string): boolean => catalog.rows.some((row) => row.id === id)

  function signal(): void {
    if (disposed()) return
    const transcript = visible()?.transcript
    const barrier = status()?.settledOutputPosition
    // The empty view reports atTail before a reload reads the saved position.
    // Only a current window can tell whether the live end needs recovery.
    if (barrier !== undefined && barrier !== null && transcript?.windowCurrent && transcript.view.atTail) {
      transcript.recoverSettlement(typeof barrier === "object" ? barrier.recovery : barrier)
    }
    for (const listener of listeners) listener()
  }

  /** The session a view opens with nothing else to open: the first live
   *  chat, else the first chat, never `gone`, a session the view leaves
   *  before the catalog has dropped it, and never a discarded one. */
  const defaultSession = (gone?: string): string | undefined => {
    const rows = catalog.rows.filter((row) => row.id !== gone && !unused.discarded(row.id))
    return (rows.find((row) => row.lifecycleState === "active") ?? rows[0])?.id
  }

  /** The nearest chat on the pane's way back, the shown one included. With no
   *  chat on it, no place is known and the owning chat stands in. A way back
   *  names chats and children alike until the catalog answers, so its chat is
   *  unknown until then. */
  const chatInFront = (): string | undefined => {
    const { openedFrom = [] } = navigation.destination
    const chat = (sessionId === undefined ? [] : [sessionId, ...openedFrom]).find(isListed)
    return chat ?? (openedFrom.length > 0 && !catalog.answered ? undefined : view.rootSessionId)
  }

  async function holdSelection(next: string): Promise<void> {
    const requested = navigation.version
    const outcome = await children.hold(next)
    if (sessionId !== next) return
    holds.sync()
    navigation.settle(next, requested, outcome)
  }

  /** Opens `next` in the view: a resident session shows what it kept, and
   *  any other becomes resident and reads. A session that is neither listed
   *  nor held yet opens as a destination in progress, named by `open.label`,
   *  until its detail arrives or its read fails. */
  function show(next: string | undefined, open: SessionMove = {}): void {
    restoredNewChat = false
    const left = shown
    const use = left === undefined || left.id === next || deps.deleting.has(left.id) ? "used" : unused.use(left.id)
    sessionId = next
    // Another view can still show the session that this one leaves.
    const hidden = left === undefined || deps.shows(left.id) ? undefined : left
    if (hidden !== undefined && use === "unused" && next !== undefined) options.reuseHistoryEntry?.(hidden.id, next)
    navigation.moved(next, open)
    readings.moved(left?.id, next)
    shown = undefined
    if (next !== undefined) {
      const kept = residents.get(next) !== undefined
      const resident = deps.reside(next, open.created === true)
      shown = { id: next, resident, handle: residents.retain(next) }
      // A kept transcript decides whether this open reads it again, once the
      // retain has woken it; a new one reads when its lane opens.
      if (kept) void resident.transcript.open()
    }
    left?.handle.release()
    hidden?.resident.transcript.readAhead(false)
    shown?.resident.transcript.readAhead(readingAhead)
    hidden?.resident.show(false)
    defaults.seat.show(deps.shows(undefined))
    shown?.resident.show(true)
    // The discard goes out before the release of the runner, because the
    // runtime asks the session that the runner serves what it holds.
    if (hidden !== undefined && use !== "used") void unused.discard(hidden.id)
    if (hidden !== undefined && use === "unused") residents.evict(hidden.id)
    holds.evictGone()
    holds.sync()
    signal()
    // Every way a session opens passes here: a person's selection, the row a
    // page opens on load, and the chat a first message creates. Its detail
    // is the reader of admitted actions and their ordered replacements.
    if (next !== undefined) void holdSelection(next)
  }

  const navigation = createSessionNavigation({
    show,
    selected: () => sessionId,
    recorded: options.recordedWayBack,
    isListed,
    isHeld: (id) => children.detail(id) !== undefined,
    hold: children.hold,
    createChat: deps.createChat,
    unused,
    missing: holds.missing,
    reuseEntry: options.reuseHistoryEntry,
    refreshCatalog: catalog.resnapshot,
    transcript: () => visible()?.transcript,
    fallback: defaultSession,
    close: options.close,
    emit: signal,
    disposed,
  })

  const readingsShown = createShownReadings({ sessionId: () => shown?.id, auth: currentAuth, seat: () => visible()?.seat ?? defaults.seat, workspace: deps.settings })
  const input = createSessionInput({ connection, submissions, selected: () => sessionId, row: workspace.row, refreshStatus: readings.refreshStatus, hold: children.hold })

  /** As after another client's delete: the held detail turned null, or the
   *  catalog dropped `unlisted`, its last catalog row, which is the only
   *  record of a chat whose detail never read. A row that became a catalog
   *  error is not dropped: the session is still there. A tap on a session
   *  that was already gone is not this move: that pane says it cannot find
   *  it. */
  function leaveGone(unlisted?: SessionRow): void {
    const gone = sessionId
    if (gone === undefined || catalog.records(gone) || deps.deleting.has(gone)) return
    const last = children.lost(gone) ?? unlisted
    if (last === undefined) return
    deps.onDiagnostic?.("selected session removed by the runtime", { sessionId: gone, parentSessionId: last.parentSessionId })
    navigation.leave(gone, last.parentSessionId ?? undefined, true)
  }

  const view: SessionView = {
    workspace,
    name: options.name,
    get seat() { return readingsShown.seat },
    get seatEfforts() { return readingsShown.seatEfforts },
    get panelSettings() { return readingsShown.panelSettings },
    get authStatus() { return readingsShown.authStatus },
    get budget() { return sessionId === undefined ? undefined : readings.budgetSummary(sessionId, workspace.settings?.compactionThreshold, workspace.row) },
    get backgroundIndex() { return visible()?.background },
    get modules() { return deps.modules.views(visible()?.modules) },
    get notices() {
      const row = sessionId === undefined ? undefined : workspace.row(sessionId)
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
    get providerSetup() { return currentAuth().providerSetup },
    get sessionId() { return sessionId },
    get navigationVersion() { return navigation.version },
    get rootSessionId() { return sessionId === undefined ? undefined : holds.rootOf(sessionId) },
    get chatSessionId() { return chatInFront() },
    get destination() { return navigation.destination },
    get opening() { return navigation.opening },
    get transcript() { return visible()?.transcript },
    get executionCwd() { return sessionId === undefined ? undefined : workspace.row(sessionId)?.executionCwd },
    get busy() { return isActiveActivity(status()?.activity) },
    get activity() { return status()?.activity },
    ...input,
    get localSubmissions() { return submissions.pending(sessionId ?? NEW_CHAT_ENTRIES) },
    openNew: navigation.openNew,
    newChat: navigation.newChat,
    rereadBackground: () => { visible()?.rereadBackground() },
    async invokeCommand(target, name, args) {
      const { commands } = workspace
      const argument = args === undefined || args.length === 0 ? undefined : args
      const builtIn = commands.builtIn(name)
      if (!builtIn) return { kind: "unavailable", message: offCommandRefusal(commands.offCommands, name) ?? UNKNOWN_COMMAND_NOTICE }
      const refusal = handlerRefusal(builtIn, target === undefined ? undefined : workspace.row(target))
      if (refusal !== undefined) return { kind: "unavailable", message: refusal }
      const placement = navigation.version
      const outcome = await connection.dispatch({
        type: "command.invoke", id: builtIn.id, revision: builtIn.revision,
        ...(target === undefined ? {} : { sessionId: target }),
        ...(argument === undefined ? {} : { argument }),
      })
      if (disposed()) return outcome
      if (outcome.kind === "focus-session") {
        if (placement === navigation.version) show(outcome.sessionId)
        await catalog.resnapshot()
      }
      else if (outcome.kind === "stale") await deps.refreshCommands()
      return outcome
    },
    async dismissNotice(target, scope) {
      if (scope === PANE_NOTICE_SCOPE) { navigation.dismissNotice(); return }
      if (target !== undefined) await deps.dismissNotice(target, scope)
    },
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
    async loadOlder() {
      return await visible()?.transcript.loadOlder() ?? false
    },
    async loadNewer() {
      return await visible()?.transcript.loadNewer() ?? false
    },
    async loadAround(blockIndex, withdrawn) {
      const transcript = visible()?.transcript
      if (await transcript?.openAround({ blockIndex, signal: withdrawn }) !== undefined) return "held"
      return transcript?.windowCurrent && !withdrawn.aborted && blockIndex >= transcript.view.totalBlocks ? "gone" : "unread"
    },
    readAhead(on) {
      readingAhead = on
      visible()?.transcript.readAhead(on)
    },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    view,
    get resident() { return visible() },
    signal,
    forget: navigation.forget,
    leave: navigation.leave,
    leaveGone,
    openAddress() {
      const known = initialSessionId
      if (known === undefined || sessionId !== undefined || navigation.opening !== undefined) return
      initialSessionId = undefined
      show(known, { address: true })
    },
    // A page that took over messages its predecessor had not delivered opens
    // their chat now rather than on the first lane, which a connection that
    // stays down never opens: the messages stay queued in view while the page
    // attaches (PI-INTERACTION-024). The open is the address's open, so a
    // session the runtime no longer has opens the default chat and says so.
    openUnsent() {
      const unsent = workspace.unsent()
      const restored = initialSessionId ?? (restoredNewChat ? undefined : unsent[0]?.sessionId)
      if (sessionId !== undefined || restored === undefined || !unsent.some((entry) => entry.sessionId === restored)) return
      initialSessionId = undefined
      show(restored, { address: true })
    },
    /** A selection that no longer names a live session is a selection of
     *  nothing, not a stale pointer to keep rendering; with nothing selected the
     *  address the page opened on, else the first open session, else the first
     *  row, is opened. */
    followCatalog(before) {
      leaveGone(before.find((row) => row.id === sessionId))
      if (sessionId !== undefined && !catalog.records(sessionId) && !children.has(sessionId)) {
        if (options.close) { options.close(); return }
        show(undefined)
      }
      // A pending destination, a new chat or one that failed, stays until the
      // person leaves it; the catalog moving opens nothing in its place.
      if (sessionId === undefined && navigation.opening === undefined && !restoredNewChat) {
        // The address opens like any tap, even a child that no catalog lists:
        // it shows as opening until its detail answers, and a read that fails
        // says why there rather than opening another session in its place.
        // Only the runtime's answer that the session is gone opens the default
        // session, with a notice that says so.
        const preferred = initialSessionId ?? defaultSession()
        if (preferred) show(preferred, initialSessionId === undefined ? {} : { address: true })
      }
      initialSessionId = undefined
    },
    ready() {
      const current = (): boolean => disposed() || isWindowCurrent(visible()?.transcript)
      if (current()) return Promise.resolve()
      return new Promise((resolve) => {
        const check = (): void => {
          if (!current()) return
          listeners.delete(check)
          resolve()
        }
        listeners.add(check)
      })
    },
    end() {
      show(undefined)
      listeners.clear()
    },
  }
}
