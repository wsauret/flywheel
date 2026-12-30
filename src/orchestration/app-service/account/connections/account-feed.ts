import { abortableSleep } from "../../../../infra/timing/abort.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import type { ClosedChatsAnswer } from "../../../../protocol/rpc/closed-chats-schemas.js"
import { encodeAccountFeedLine, type AccountFeedChat, type FeedChats } from "../../../../protocol/rpc/account-feed.js"
import type { ProjectHolder } from "../../../../protocol/runtime/project-holder.js"
import type { ClosedProjectsClient } from "../../background/worker-background-client.js"
import type { ListedChats, ListedChatsOptions } from "../../projections/catalog/listed-chats.js"
import type { AccountService } from "../account-service.js"
import type { ProjectRuntime } from "../projects/project-runtime.js"
import type { ProjectReading, ProjectStates } from "../known/project-states.js"

const log = Log.create({ service: "account-feed" })

/** How often the store of each closed project is checked for a change by
 *  another process throughout the service lifetime. */
const CHECK_INTERVAL_MS = 1_000
const FAILURE_WINDOW_MS = 10 * 60_000
/** One write ends with the row that brings its lines to this many characters. */
const WRITE_LIMIT = 64 * 1024
const READY_LINE = encodeAccountFeedLine({ kind: "ready" })

export interface AccountFeed {
  /** Starts following projects after admission, off the foreground path. */
  start(): void
  /** Stops subscriptions immediately and joins outstanding checks and releases. */
  dispose(): Promise<void>
  /** Serves the feed on one connection until `closed` aborts. `write` settles
   *  once the connection took the lines, and only the newest value of each
   *  row waits for it, so a slow client costs one entry for each row. */
  serve(write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal): Promise<void>
  /** Like serve, without host paths or failure details. A remote host supplies
   *  its placement id for each project, or undefined to omit that project. */
  serveWeb(write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal, projectId?: (id: ProjectId) => string | undefined): Promise<void>
}

/** What the feed reads of an open project itself. A follower of the feed holds no project. */
type FeedRuntime = Pick<ProjectRuntime, "attended" | "watchAttended" | "dispose">

export interface AccountFeedOptions<Runtime extends FeedRuntime> {
  readonly known: Pick<ProjectStates, "list" | "read" | "watch">
  readonly service: Pick<AccountService<Runtime>, "project">
  /** Follows the listed chats of an open project, which holds nothing open. */
  readonly follow: (runtime: Runtime, options: ListedChatsOptions) => ListedChats
  readonly closedProjects: ClosedProjectsClient
  readonly checkIntervalMs?: number
}

/** One row that connections send. The object is its identity: a project or a
 *  chat that leaves and comes back is another row. */
type FeedRow =
  | { readonly kind: "ready" }
  | { readonly kind: "project"; readonly project: FeedProject }
  /** The project line that says that the connection has every chat. */
  | { readonly kind: "listed"; readonly project: FeedProject }
  | ChatRow

interface ChatRow {
  readonly kind: "chat"
  readonly project: FeedProject
  readonly id: string
  /** The chat and its encoded line, after the parts of a very long title, or neither once the chat left the list. */
  chat?: AccountFeedChat
  line?: string
}

/** Where the rows of a project come from now. A project that opens or closes
 *  has no source, and its rows stay until the next source has every row. */
type RowSource<Runtime> =
  | { readonly kind: "none" }
  | { readonly kind: "open"; readonly runtime: Runtime; readonly chats: ListedChats; readonly stopWatching: () => void; loaded: boolean }
  /** `holder` is what the last check found, and `version` names the list that `rows` holds while it is readable. */
  | { readonly kind: "closed"; holder: ProjectHolder | undefined; version?: string; snapshot: "due" | "checking" | "current"; reading: boolean }

interface FeedProject<Runtime = unknown> {
  known: ProjectReading
  attended: boolean
  chats: FeedChats
  /** Whether `rows` was complete once. It stays so. */
  complete: boolean
  removed: boolean
  readonly rows: Map<string, ChatRow>
  readonly row: FeedRow
  readonly listedRow: FeedRow
  /** The newest fact that `rows` covers. A stop after it is new to the feed. */
  position?: number
  source: RowSource<Runtime>
}

interface FeedConnection {
  readonly webId?: (project: FeedProject) => string | undefined
  /** The rows that changed since their last line, in the order they changed. */
  readonly pending: Set<FeedRow>
  readonly sent: Map<FeedRow, string>
  readonly listed: Set<FeedProject>
  readonly wake: () => void
}

/** Queue the whole snapshot once per connection, then send only changes. */
function snapshot(connection: FeedConnection, project: FeedProject): void {
  if (connection.listed.has(project) || connection.pending.has(project.listedRow)) return
  for (const row of project.rows.values()) connection.pending.add(row)
  connection.pending.add(project.listedRow)
  connection.wake()
}

/** The newest lines of the rows that wait on `connection`, up to one write.
 *  A row that equals what the connection was sent last gives none. */
function takeLines(connection: FeedConnection): string {
  let lines = ""
  for (const row of connection.pending) {
    connection.pending.delete(row)
    lines += lineOf(connection, row)
    if (lines.length >= WRITE_LIMIT) break
  }
  return lines
}

/** Titles can be the person's own words. Only replace the known root there.
 *  Generated excerpts can also name files outside the project. Match path
 *  tokens, also under the home directory and in a file URL, not web URLs,
 *  relative names or single slash commands. */
function webChat(chat: AccountFeedChat, root: string): AccountFeedChat {
  const relative = (text: string) => root === "/" ? text : text.replaceAll(root, ".")
  const excerpt = (text: string) => relative(text).replace(
    /(^|[\s"'`(<[=:])(?:file:\/\/|~[\\/]|[a-zA-Z]:[\\/]|\\\\|\/[^/\s"'`<>]+\/)[^\s"'`<>)\],;]+/g,
    "$1[path]",
  )
  const title = relative(chat.title)
  const shortTitle = chat.shortTitle === undefined ? undefined : relative(chat.shortTitle)
  const step = chat.step === undefined ? undefined : excerpt(chat.step)
  const line = chat.question?.line === undefined ? undefined : excerpt(chat.question.line)
  const firstLine = chat.stopped?.firstLine === undefined ? undefined : excerpt(chat.stopped.firstLine)
  if (title === chat.title && shortTitle === chat.shortTitle && step === chat.step && line === chat.question?.line && firstLine === chat.stopped?.firstLine) return chat
  return {
    ...chat, title,
    ...(shortTitle === undefined ? {} : { shortTitle }),
    ...(step === undefined ? {} : { step }),
    ...(chat.question && line !== undefined ? { question: { ...chat.question, line } } : {}),
    ...(chat.stopped && firstLine !== undefined ? { stopped: { ...chat.stopped, firstLine } } : {}),
  }
}

function lineOf(connection: FeedConnection, row: FeedRow): string {
  if (row.kind === "ready") return READY_LINE
  const { project } = row
  const { known } = project
  const id = connection.webId ? connection.webId(project) : known.id
  if (id === undefined) return ""
  if (row.kind === "chat") {
    if (row.line === undefined || row.chat === undefined) return connection.sent.delete(row) ? encodeAccountFeedLine({ kind: "chat.removed", project: id, chat: row.id }) : ""
    const chat = connection.webId ? webChat(row.chat, known.projectRoot) : row.chat
    return fresh(connection, row, id === known.id && chat === row.chat ? row.line : encodeAccountFeedLine({ kind: "chat", project: id, chat }))
  }
  if (project.removed) return connection.sent.delete(project.row) ? encodeAccountFeedLine({ kind: "project.removed", project: id }) : ""
  const { lastUsedAt, waiting, colorSlot } = known
  let { projectRoot: root, label, state } = known
  let { chats } = project
  const { attended } = project
  if (row.kind === "listed") {
    connection.listed.add(project)
    // Says first that the connection has every chat, then that they are no longer readable.
    if (chats.kind !== "listed") connection.pending.add(project.row)
    chats = { kind: "listed" }
  } else if (chats.kind === "listed" && !connection.listed.has(project)) {
    // The chats that the feed holds are not this connection's until it was sent them all.
    chats = { kind: "reading" }
  }
  if (connection.webId) {
    if (label === root) label = "Project"
    root = ""
    if (state.kind === "failed") state = { kind: "failed", error: "Project unavailable" }
    if (state.kind === "starting") state = { kind: "starting" }
    if (chats.kind === "unreadable") chats = { kind: "unreadable", reason: "Chats unavailable" }
  }
  return fresh(connection, project.row, encodeAccountFeedLine({ kind: "project", project: {
    id, root, label, lastUsedAt, state, attended, chats,
    ...(colorSlot === undefined ? {} : { colorSlot }),
    ...(waiting === undefined ? {} : { waiting }),
  } }))
}

function fresh(connection: FeedConnection, row: FeedRow, line: string): string {
  if (connection.sent.get(row) === line) return ""
  connection.sent.set(row, line)
  return line
}

/** The service owns one catalog from admission to withdrawal (ARCH-PROTOCOL-071).
 *  Connections own only their pending and sent rows. */
export function createAccountFeed<Runtime extends FeedRuntime>(options: AccountFeedOptions<Runtime>): AccountFeed {
  const encoder = new TextEncoder()
  const { known, service, closedProjects } = options
  const intervalMs = options.checkIntervalMs ?? CHECK_INTERVAL_MS
  const startedAt = performance.now()
  const projects = new Map<ProjectId, FeedProject<Runtime>>()
  const connections = new Set<FeedConnection>()
  const releases = new Set<Promise<void>>()
  const stopping = new AbortController()
  let wakeChecks = (): void => {}
  const failures = coalesceRepeats<{ readonly operation: string; readonly projectRoot?: string; readonly error: string }>({
    windowMs: FAILURE_WINDOW_MS,
    first: (_key, { operation, ...fields }) => { log.warn(`${operation} failed; it is tried again`, fields) },
    repeated: (_key, { count, windowMs, events }) => { log.warn(`${events[0]?.operation ?? "account feed read"} failed again`, { count, windowMs }) },
  })
  const reportFailure = (operation: string, error: unknown, projectRoot?: string): void => {
    if (stopping.signal.aborted) return
    failures.observe(`${operation}\0${projectRoot ?? ""}`, { operation, ...(projectRoot === undefined ? {} : { projectRoot }), error: errorMessage(error) })
  }

  function touch(row: FeedRow): void {
    for (const connection of connections) {
      // A joining reader must not see a delta before its complete baseline.
      if (row.kind === "chat" && !connection.listed.has(row.project) && !connection.pending.has(row.project.listedRow)) continue
      connection.pending.add(row)
      connection.wake()
    }
  }

  /** Tells that a row left: only a connection that was sent the row needs a line. */
  function touchRemoved(row: FeedRow): void {
    for (const connection of connections) {
      if (connection.sent.has(row)) {
        connection.pending.add(row)
        connection.wake()
      } else connection.pending.delete(row)
    }
  }

  function setChat(project: FeedProject<Runtime>, id: string, next: AccountFeedChat | undefined): void {
    const row = project.rows.get(id)
    if (next === undefined) {
      if (row === undefined) return
      project.rows.delete(id)
      row.chat = undefined
      row.line = undefined
      touchRemoved(row)
      return
    }
    const chat = withAnnouncedStop(row?.chat, next)
    const line = encodeAccountFeedLine({ kind: "chat", project: project.known.id, chat })
    if (row?.line === line) return
    const changed: ChatRow = row ?? { kind: "chat", project, id }
    changed.chat = chat
    changed.line = line
    project.rows.set(id, changed)
    touch(changed)
  }

  function setChats(project: FeedProject<Runtime>, chats: FeedChats): void {
    const before = project.chats
    if (before.kind === chats.kind && (before.kind !== "unreadable" || chats.kind !== "unreadable" || before.reason === chats.reason)) return
    const { projectRoot } = project.known
    if (chats.kind === "unreadable") log.warn("a closed project's chats are unreadable", { projectRoot, reason: chats.reason })
    else if (before.kind === "unreadable") log.info("a closed project's chats are readable again", { projectRoot })
    project.chats = chats
    touch(project.row)
  }

  /** Replaces the project's rows in one step: only the rows that differ are sent. */
  function setRows(project: FeedProject<Runtime>, rows: readonly AccountFeedChat[]): void {
    const listed = new Set(rows.map((row) => row.id))
    for (const id of project.rows.keys()) if (!listed.has(id)) setChat(project, id, undefined)
    for (const row of rows) setChat(project, row.id, row)
    project.complete = true
    setChats(project, { kind: "listed" })
  }

  function setKnown(project: FeedProject<Runtime>, next: ProjectReading): void {
    if (JSON.stringify(next) === JSON.stringify(project.known)) return
    // The reader of a closed project follows one folder.
    if (next.projectRoot !== project.known.projectRoot) leaveSource(project)
    project.known = next
    touch(project.row)
  }

  /** Brings the project `id` to what its record and its state say now. */
  function readProject(id: ProjectId): void {
    const project = projects.get(id)
    // The checks alone say who holds a closed project, because the reader answers only when its holder differs from the last one.
    const source = project?.source
    const next = source?.kind === "closed" ? known.read(id, () => source.holder) : known.read(id)
    if (next === undefined) {
      if (project !== undefined) removeProject(id, project)
    } else if (project === undefined) addProject(next)
    else {
      setKnown(project, next)
      chooseSource(project)
    }
  }

  function setAttended(project: FeedProject<Runtime>): void {
    const attended = project.source.kind === "open" && project.source.runtime.attended()
    if (project.attended === attended) return
    project.attended = attended
    touch(project.row)
  }

  function leaveSource(project: FeedProject<Runtime>): void {
    const { source } = project
    project.source = { kind: "none" }
    if (source.kind === "open") {
      source.stopWatching()
      if (source.loaded) project.position = source.chats.position()
      source.chats.release()
    } else if (source.kind === "closed") {
      const release = closedProjects.release(project.known.projectRoot)
        .catch((error: unknown) => { reportFailure("release of a closed project", error, project.known.projectRoot) })
        .finally(() => releases.delete(release))
      releases.add(release)
    }
  }

  function followOpen(project: FeedProject<Runtime>, runtime: Runtime): void {
    const chats = options.follow(runtime, {
      announceAfter: project.position,
      changed(sessionIds) {
        if (source.loaded && project.source === source) for (const sessionId of sessionIds) setChat(project, sessionId, chats.row(sessionId))
      },
    })
    const source: RowSource<Runtime> & { readonly kind: "open" } = { kind: "open", runtime, chats, stopWatching: runtime.watchAttended(() => { setAttended(project) }), loaded: false }
    project.source = source
    const load = async (): Promise<void> => {
      while (project.source === source) {
        try {
          await chats.load()
          if (project.source !== source) return
          source.loaded = true
          setRows(project, chats.rows())
          for (const connection of connections) snapshot(connection, project)
          return
        } catch (error) {
          if (project.source === source) reportFailure("read of an open project's chats", error, project.known.projectRoot)
        }
        await abortableSleep(intervalMs, stopping.signal).catch(() => {})
      }
    }
    void load()
  }

  /** Points the project at the owner of its rows in the state that its slot has now. */
  function chooseSource(project: FeedProject<Runtime>): void {
    const slot = service.project(project.known.id)
    if (slot?.state === "open") {
      if (project.source.kind === "open" && project.source.runtime === slot.runtime) return
      leaveSource(project)
      followOpen(project, slot.runtime)
    } else if (slot === undefined || (slot.state === "failed" && slot.runtime === undefined)) {
      if (project.source.kind === "closed") return
      leaveSource(project)
      const { state } = project.known
      project.source = { kind: "closed", holder: state.kind === "held" ? state.by : undefined, snapshot: "due", reading: false }
      wakeChecks()
    } else leaveSource(project)
    setAttended(project)
  }

  function removeProject(id: ProjectId, project: FeedProject<Runtime>): void {
    projects.delete(id)
    leaveSource(project)
    project.removed = true
    for (const connection of connections) {
      connection.listed.delete(project)
      connection.pending.delete(project.listedRow)
      for (const row of project.rows.values()) {
        connection.pending.delete(row)
        connection.sent.delete(row)
      }
    }
    touchRemoved(project.row)
  }

  function addProject(next: ProjectReading): void {
    const project = createFeedProject<Runtime>(next)
    projects.set(next.id, project)
    touch(project.row)
    chooseSource(project)
  }

  function applyAnswer(project: FeedProject<Runtime>, source: RowSource<Runtime> & { readonly kind: "closed" }, { holder, chats }: ClosedChatsAnswer): void {
    source.reading = chats.kind === "reading"
    if (source.reading || (chats.kind === "deferred" && source.holder === holder)) return
    source.holder = holder
    readProject(project.known.id)
    // The project left the list, or its folder is at another path now.
    if (project.source !== source) return
    switch (chats.kind) {
      case "unreadable":
        // The next readable answer is then the whole list, also when the list did not change.
        source.version = undefined
        setChats(project, chats)
        return
      case "project-gone":
        // The reading above left the project out, unless its folder came back since.
        return
      case "whole":
        source.version = chats.version
        project.position = chats.position
        setRows(project, chats.rows)
        return
      case "changed":
        source.version = chats.version
        project.position = chats.position
        for (const id of chats.removed) setChat(project, id, undefined)
        for (const row of chats.rows) setChat(project, row.id, row)
    }
  }

  /** Checks every closed project once in each interval, with one request at a
   *  time. A project that just closed, and one whose read goes on, is asked
   *  at once. */
  async function checkClosed(): Promise<void> {
    let nextTick = 0
    while (!stopping.signal.aborted) {
      const woken = Promise.withResolvers<void>()
      wakeChecks = woken.resolve
      const now = performance.now()
      const tick = now >= nextTick
      if (tick) nextTick = now + intervalMs
      const closed = [...projects.values()].flatMap((project) => project.source.kind === "closed" ? [{ project, source: project.source }] : [])
      const due = closed.filter(({ source }) => tick || source.reading || source.snapshot === "due")
      if (due.length > 0) {
        // A read can span several calls. A reader that arrived during that
        // read needs a check started after it joined, not the earlier result.
        for (const { source } of due) if (!source.reading && source.snapshot === "due") source.snapshot = "checking"
        try {
          const answers = new Map((await closedProjects.read(due.map(({ project, source }) => ({
            id: project.known.id,
            projectRoot: project.known.projectRoot,
            ...(source.holder === undefined ? {} : { holder: source.holder }),
            ...(source.version === undefined ? {} : { version: source.version }),
            ...(project.position === undefined ? {} : { position: project.position }),
          })))).map((answer) => [answer.projectRoot, answer]))
          for (const { project, source } of due) {
            const answer = answers.get(project.known.projectRoot)
            if (stopping.signal.aborted || project.source !== source) continue
            if (answer) applyAnswer(project, source, answer)
            else source.reading = false
            if (project.source !== source) continue
            const result = answer?.chats.kind ?? "same"
            if (source.snapshot === "checking" && source.version !== undefined && (result === "whole" || result === "changed" || result === "same")) {
              source.snapshot = "current"
              for (const connection of connections) snapshot(connection, project)
            }
          }
        } catch (error) {
          for (const { source } of due) source.reading = false
          reportFailure("check of the closed projects", error)
        }
        if (due.some(({ project, source }) => (source.reading || source.snapshot === "due") && project.source === source)) continue
      }
      const timer = closed.length === 0 ? undefined : setTimeout(woken.resolve, Math.max(0, nextTick - performance.now())).unref()
      await woken.promise
      clearTimeout(timer)
    }
  }

  const readyRow: FeedRow = { kind: "ready" }
  let unwatch: (() => void) | undefined
  let deferred: ReturnType<typeof setImmediate> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let checking: Promise<void> | undefined
  let disposal: Promise<void> | undefined

  function refresh(): void {
    clearImmediate(deferred)
    unwatch ??= known.watch(readProject)
    // The Worker checks holders with the chats. Do not read every folder again on admission.
    const listed = known.list(() => undefined)
    const ids = new Set(listed.map(({ id }) => id))
    for (const [id, project] of projects) if (!ids.has(id)) removeProject(id, project)
    for (const next of listed) {
      const project = projects.get(next.id)
      if (!project) addProject(next)
      else {
        setKnown(project, project.source.kind === "closed" ? { ...next, state: project.known.state } : next)
        chooseSource(project)
      }
    }
    clearTimeout(retry)
    if (checking) return
    const open = [...projects.values()].filter((project) => project.source.kind === "open").length
    log.info("account feed started", { projects: projects.size, open, closed: projects.size - open })
    checking = checkClosed()
  }

  function startFollowing(serving = false): void {
    try {
      refresh()
    } catch (error) {
      reportFailure("read of the known projects", error)
      clearTimeout(retry)
      retry = setTimeout(startFollowing, intervalMs).unref()
      if (serving) throw error
    }
  }

  async function serve(write: (lines: Uint8Array) => Promise<void>, closed: AbortSignal, webId?: FeedConnection["webId"]): Promise<void> {
    if (stopping.signal.aborted || closed.aborted) return
    if (!connections.size) startFollowing(true)
    let woken = Promise.withResolvers<void>()
    const wake = (): void => { woken.resolve() }
    const connection: FeedConnection = { webId, pending: new Set(), sent: new Map(), listed: new Set(), wake }
    for (const project of projects.values()) connection.pending.add(project.row)
    connection.pending.add(readyRow)
    for (const project of projects.values()) {
      if (!project.complete) continue
      const { source } = project
      if (source.kind === "open" && source.loaded) snapshot(connection, project)
      // A different process may have written between ticks. Validate the
      // retained version before this reader sees any of the project's chats.
      if (source.kind === "closed") {
        source.snapshot = "due"
        wakeChecks()
      }
    }
    connections.add(connection)
    closed.addEventListener("abort", wake)
    try {
      while (!closed.aborted && !stopping.signal.aborted) {
        woken = Promise.withResolvers<void>()
        const lines = takeLines(connection)
        if (lines.length > 0) await write(encoder.encode(lines))
        else await woken.promise
      }
    } finally {
      closed.removeEventListener("abort", wake)
      connections.delete(connection)
    }
  }

  return {
    start() {
      if (!unwatch && !stopping.signal.aborted) deferred ??= setImmediate(startFollowing).unref()
    },
    serve,
    serveWeb(write, closed, projectId) {
      if (!projectId) return serve(write, closed, (project) => project.known.id)
      // The registry no longer knows a removed project. Keep its placement
      // for this connection until the last pending row leaves.
      const placements = new WeakMap<FeedProject, string | undefined>()
      return serve(write, closed, (project) => {
        if (!placements.has(project)) placements.set(project, projectId(project.known.id))
        return placements.get(project)
      })
    },
    dispose() {
      if (disposal) return disposal
      stopping.abort()
      clearImmediate(deferred)
      clearTimeout(retry)
      unwatch?.()
      failures.end()
      for (const project of projects.values()) leaveSource(project)
      for (const connection of connections) connection.wake()
      wakeChecks()
      log.info("account feed stopped", { projects: projects.size, durationMs: durationMs(startedAt) })
      projects.clear()
      disposal = Promise.allSettled([checking, ...releases]).then(() => {})
      return disposal
    },
  }
}

function createFeedProject<Runtime>(known: ProjectReading): FeedProject<Runtime> {
  const project: FeedProject<Runtime> = {
    known, attended: false, chats: { kind: "reading" }, complete: false, removed: false, rows: new Map(), source: { kind: "none" },
    get row() { return row },
    get listedRow() { return listedRow },
  }
  const row: FeedRow = { kind: "project", project }
  const listedRow: FeedRow = { kind: "listed", project }
  return project
}

/** The chat with the newest stop that the feed announced for it. A change of
 *  the row's source starts from a baseline, which announces nothing again, so
 *  the held key stays, and a stop that the held row already lists is not new. */
function withAnnouncedStop(held: AccountFeedChat | undefined, next: AccountFeedChat): AccountFeedChat {
  const listedBefore = next.announcedStop !== undefined && next.announcedStop === held?.stopped?.stopKey
  const announcedStop = listedBefore ? held?.announcedStop : next.announcedStop ?? held?.announcedStop
  if (announcedStop === next.announcedStop) return next
  const { announcedStop: _replaced, ...chat } = next
  return announcedStop === undefined ? chat : { ...chat, announcedStop }
}
