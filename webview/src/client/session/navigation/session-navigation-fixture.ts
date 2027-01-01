import type { ChildSessionRow, FrontendEvent, FrontendMutation, FrontendOutputBlock, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { CONNECTED_PROVIDER, fakeConnection } from "../../../test-support/session-connection-fixture.js"
import { detailView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import { fakeLanes, LANE_BREAK } from "../../../../../tests/helpers/fake-lanes.js"
import { UNTITLED_SESSION_TITLE } from "../../../../../src/protocol/runtime/untitled-session.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"

const chatRow = (id: string, title: string): SessionCatalogRow => ({
  id, kind: "chat", title, shortTitle: title, lifecycleState: "inactive", activity: "idle", inputMode: { kind: "chat" },
  createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", notices: [], executionCwd: "/project", totalsLoading: true,
})
const childRow: Extract<ChildSessionRow, { readonly kind: "subagent" }> = {
  id: "child", kind: "subagent", title: "Review agent", shortTitle: "Review agent", lifecycleState: "active", activity: "idle",
  inputMode: { kind: "message" }, admittedActions: ["session.send", "subagent.interrupt"], createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z",
  parentSessionId: "chat", notices: [], executionCwd: "/project", totalsLoading: true,
}
/** Two children of `chat`, a child that the first one started in turn, and an agent of the workflow `run` that `chat` launched. */
const childRows = new Map<string, ChildSessionRow>([
  ["child", { ...childRow, agent: { persona: "Explorer" } }],
  ["sibling", { ...childRow, id: "sibling", agent: { persona: "General" }, title: "Sibling agent", shortTitle: "Sibling agent" }],
  ["nested", { ...childRow, id: "nested", agent: { persona: "Explorer" }, title: "Nested agent", shortTitle: "Nested agent", parentSessionId: "child" }],
  ["member", { ...childRow, id: "member", title: "Draft", shortTitle: "Draft", kind: "workflow-agent", admittedActions: ["session.send"], workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "draft" } }],
])

/** The session activations and releases the page dispatched, in order. */
export const claims = (dispatched: readonly FrontendMutation[]) => dispatched
  .filter((command) => command.type === "session.activate" || command.type === "session.release")
  .map(({ type, sessionId }) => `${type} ${sessionId}`)

/** What one tail read of a session's transcript answers. */
export interface TailRead {
  readonly blocks: readonly FrontendOutputBlock[]
  readonly hasBefore: boolean
}

/** A runtime with listed chats, one child, a child of that child, and
 *  one workflow agent.
 *  `detail` answers each detail read of the first child, `unreadable` names the sessions whose detail read fails,
 *  `open` answers each `chat.open`, `catalog` holds every catalog read, `created` holds every
 *  catalog read after the first and every detail read of a created chat,
 *  `createdTitle` titles each created chat and `createdName` is the person's name for it, `untitled` names the
 *  listed chats without a title, `reading` holds a tail read, `remove` answers each `session.delete`, and `tail` answers each tail
 *  read of a session's transcript. A `session.close` removes its chat, and so does a `session.discard_transient`
 *  unless another client shows the chat, as `shownElsewhere` names it, once `discard` lets it. */
export function navigationConnection(options: {
  readonly rows?: readonly string[]
  readonly tail?: (sessionId: string) => TailRead
  readonly detail?: () => Promise<"row" | "missing">
  readonly unreadable?: readonly string[]
  readonly open?: () => Promise<void>
  readonly catalog?: () => Promise<void>
  readonly created?: () => Promise<void>
  readonly createdTitle?: string
  readonly createdName?: { readonly title?: string; readonly shortTitle?: string }
  readonly untitled?: readonly string[]
  readonly reading?: (sessionId: string) => Promise<void> | undefined
  readonly shownElsewhere?: readonly string[]
  readonly discard?: () => Promise<void>
  readonly remove?: () => Promise<{ readonly ok: false; readonly error: string } | void>
}) {
  const opened: string[] = []
  const dispatched: FrontendMutation[] = []
  const listeners = new Set<(event: FrontendEvent) => void>()
  let created = 0
  let snapshots = 0
  const rows = (options.rows ?? ["chat"]).map((id) => chatRow(id, options.untitled?.includes(id) ? UNTITLED_SESSION_TITLE : id === "chat" ? "Chat" : id))
  /** Sessions whose catalog metadata the next snapshot cannot read. They
   *  still exist, so their detail still reads. */
  const metadataUnreadable = new Set<string>()
  const detailQueries: string[] = []
  const children = new Map(childRows)
  const lanes = fakeLanes()
  const base = fakeConnection([CONNECTED_PROVIDER])
  const tail = options.tail
  const query = runtimeQuery({
    snapshot: async () => {
      snapshots += 1
      await options.catalog?.()
      if (snapshots > 1) await options.created?.()
      return {
        rows: rows.filter((row) => !metadataUnreadable.has(row.id)), activeRuntimeCount: 0,
        errors: [...metadataUnreadable].map((sessionId) => ({ sessionId, scope: "metadata", reason: "the metadata read failed" })),
        snapshotPosition: 0, runtimeVersion: "test", runtimeBuildId: null, projectRoot: "/project", projectShell: "Bash", chatDefault: { kind: "none" },
        executor: { kind: "serving" }, service: { kind: "serving" },
      }
    },
    sessionDetailSnapshot: async (request) => {
      const views = await Promise.all(request.sessionIds.map(async (sessionId) => {
        if (sessionId.startsWith("new-")) await options.created?.()
        if (options.unreadable?.includes(sessionId)) throw new Error("the read timed out")
        const known = sessionId === "child" ? await (options.detail?.() ?? Promise.resolve("row")) : "row"
        const row = known === "row" ? children.get(sessionId) ?? rows.find((candidate) => candidate.id === sessionId) : undefined
        return { sessionId, view: row ? detailView(row) : null }
      }))
      return { snapshotPosition: 0, views }
    },
    sessionDetail: async ({ sessionId }) => {
      detailQueries.push(sessionId)
      if (options.unreadable?.includes(sessionId)) throw new Error("the read timed out")
      const row = children.get(sessionId) ?? rows.find((candidate) => candidate.id === sessionId)
      return { view: row ? detailView(row) : null }
    },
    commandCatalog: async () => ({ revision: 1, builtInCommands: [
      { id: "review", title: "Review", description: "Review the change", aliases: [] },
      { id: "sessions", title: "Sessions", description: "List the sessions", aliases: [], opens: "sessions" },
    ], offCommands: [], snapshotPosition: 0 }),
    ...(tail === undefined ? {} : { outputWindow: async (request) => {
      await options.reading?.(request.sessionId)
      const { blocks, hasBefore } = tail(request.sessionId)
      return tailWindow(blocks, { startBlockIndex: hasBefore ? 500 : 0 })
    } }),
  }, base.query)
  const acknowledge = async () => ({ ok: true as const })
  /** Takes `sessionId` off the runtime's list and publishes the removal. */
  const drop = (sessionId: string) => {
    const listed = rows.findIndex((row) => row.id === sessionId)
    if (listed >= 0) rows.splice(listed, 1)
    for (const listener of listeners) listener({ type: "patch", patch: {
      cursor: { scope: "session", domain: "session", sessionId }, position: 1, prevPosition: 0, payload: { kind: "session.removed" },
    } })
  }
  const dispatch = recordedDispatch((command) => { dispatched.push(command) }, runtimeDispatch({
    "session.delete": async (command) => {
      const refused = await options.remove?.()
      if (refused) return refused
      const listed = rows.findIndex((row) => row.id === command.sessionId)
      if (listed >= 0) rows.splice(listed, 1)
      return { ok: true }
    },
    // Close removes a chat that holds nothing of the person's, as each
    // chat here is (PI-INTERACTION-075), and publishes the removal first.
    "session.close": async (command) => {
      drop(command.sessionId)
      return { ok: true }
    },
    "session.discard_transient": async ({ sessionId }) => {
      await options.discard?.()
      const sessionRemoved = options.shownElsewhere?.includes(sessionId) !== true
      if (sessionRemoved) drop(sessionId)
      return { ok: true, sessionId, sessionRemoved }
    },
    "chat.open": async () => {
      await options.open?.()
      const sessionId = `new-${++created}`
      opened.push(sessionId)
      rows.push({ ...chatRow(sessionId, options.createdTitle ?? "Named chat"), ...options.createdName })
      return { ok: true, sessionId }
    },
    "session.activate": acknowledge, "session.release": acknowledge, "session_detail.release": acknowledge,
    "session.send": acknowledge, "command.invoke": async () => ({ kind: "none" as const }),
  }))
  const connection: RuntimeConnection = {
    ...base,
    ...lanes.client,
    query,
    dispatch,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return {
    connection,
    opened,
    dispatched,
    /** The sessions whose detail the page asked for once, without holding it. */
    detailQueries,
    /** The lane breaks and the next one opens, as a phone's return does. */
    reattach() { lanes.end(); for (const listener of listeners) listener(LANE_BREAK); lanes.open() },
    publishCatalog() {
      const row = rows.find((candidate) => candidate.id === "chat")
      if (row === undefined) throw new Error("the runtime lists no chat to publish")
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: { scope: "session", domain: "session", sessionId: "chat" }, position: 1, prevPosition: 0,
        payload: { kind: "session.updated", row },
      } })
    },
    /** The subagent `sessionId` completes, which its detail publishes. */
    completes(sessionId: string) {
      const child = children.get(sessionId)
      if (child?.kind !== "subagent") throw new Error(`${sessionId} is no subagent`)
      const row = { ...child, admittedActions: ["session.send", "session.delete"] as const, runOutcome: "completed" as const }
      children.set(sessionId, row)
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: { scope: "session", domain: "session_detail", sessionId }, position: 1, prevPosition: 0,
        payload: { kind: "session_detail.changed", row },
      } })
    },
    /** Makes the catalog's metadata read of `sessionId` fail from the next
     *  snapshot on, while the session itself stays. */
    metadataFails(sessionId: string) { metadataUnreadable.add(sessionId) },
    /** The global invalidation the runtime publishes when its executor attaches. */
    invalidate() {
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: { scope: "workspace", domain: "runtime" }, position: 1, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "overflow" },
      } })
    },
    /** What another client's delete of `sessionId` sends here: the catalog
     *  removal when the session is listed, and its detail turning null. */
    deletedElsewhere(sessionId: string) {
      const listed = rows.findIndex((row) => row.id === sessionId)
      if (listed >= 0) {
        rows.splice(listed, 1)
        for (const listener of listeners) listener({ type: "patch", patch: {
          cursor: { scope: "session", domain: "session", sessionId }, position: 1, prevPosition: 0, payload: { kind: "session.removed" },
        } })
      }
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: { scope: "session", domain: "session_detail", sessionId }, position: 1, prevPosition: 0,
        payload: { kind: "session_detail.changed", row: null },
      } })
    },
  }
}
