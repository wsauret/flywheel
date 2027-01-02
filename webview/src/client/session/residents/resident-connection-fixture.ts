import type { ChildSessionRow, FrontendEvent, FrontendOutputBlock, RuntimeQuery, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import type { MutationEvidenceReader, MutationFilesView } from "../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { backgroundCursor, type BackgroundPatchPayload, type BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { statusCursor, type StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { outputCursor } from "../../../../../src/protocol/transcript/output-protocol-types.js"
import { fakeLanes, LANE_BREAK } from "../../../../../tests/helpers/fake-lanes.js"
import type { SessionView } from "../session-state.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { detailView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import { recordedQuery, runtimeDispatch, runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { authView, CONNECTED_PROVIDER } from "../../../test-support/session-connection-fixture.js"

type MutationEvidenceEntry = MutationFilesView["files"][number]
type SessionContentManifestReference = Parameters<MutationEvidenceReader["open"]>[1]

/** One opened body: three of them pass the residents' shared body budget. */
export const BODY_BYTES = 6 * 1024 * 1024
export const evidenceFiles: readonly MutationEvidenceEntry[] = [
  { kind: "not_applied", path: "a.ts", reason: "conflict" },
  { kind: "not_applied", path: "b.ts", reason: "conflict" },
]
export const evidenceManifest: SessionContentManifestReference = {
  version: 1, root: "a".repeat(64), entries: evidenceFiles.length, bytes: Buffer.byteLength(evidenceFiles.map(file => JSON.stringify(file)).join("")),
}

const chatRow = (id: string, lifecycleState: "active" | "inactive" = "active"): SessionCatalogRow => ({
  id, kind: "chat", title: id, shortTitle: id, lifecycleState, activity: "idle", inputMode: { kind: "chat" },
  createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", notices: [], executionCwd: "/project", totalsLoading: true,
})

export const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 0 })

export const agentRow = (id: string, status: BackgroundWorkRow["status"]): BackgroundWorkRow => ({ id, kind: "subagent", title: id, startedAtMs: 0, cardToolUseId: id, status })

interface Read { readonly type: string; readonly sessionId?: string }

/** A runtime with `count` live chats whose lanes and output the test controls.
 *  With `history`, each tail sits after one older block that a page read answers. */
export function residentConnection(count: number, bodyBytes = BODY_BYTES, history = false) {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const lanes = fakeLanes()
  const reads: Read[] = []
  const claims: string[] = []
  const rows = Array.from({ length: count }, (_, index) => chatRow(`chat-${index}`))
  /** A subagent of the first chat, which only its detail serves. */
  const child: ChildSessionRow = {
    id: "child", kind: "subagent", title: "child", shortTitle: "child", lifecycleState: "active", activity: "idle", inputMode: { kind: "message" },
    admittedActions: ["session.send"], createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", parentSessionId: "chat-0",
    notices: [], executionCwd: "/project", totalsLoading: true,
  }
  const tails = new Map<string, FrontendOutputBlock[]>([...rows, child].map((row) => [row.id, [text(`${row.id}-1`)]]))
  /** Window reads that wait for the test, by session. */
  const heldWindows = new Map<string, PromiseWithResolvers<void>>()
  /** How many of each session's next window reads fail. */
  const failingWindows = new Map<string, number>()
  /** Each session's own output position, as its cursor counts it. */
  const positions = new Map<string, number>()
  const positionOf = (sessionId: string) => positions.get(sessionId) ?? 10
  const statusPositions = new Map<string, number>()
  const base = fakeRuntimeConnection()
  const record = (request: RuntimeQuery) => {
    const sessionId = request.type === "authStatusSnapshot" && request.scope.kind === "session"
      ? request.scope.sessionId
      : "sessionId" in request ? request.sessionId : "sessionIds" in request ? request.sessionIds[0] : undefined
    reads.push({ type: request.type, ...(sessionId === undefined ? {} : { sessionId }) })
  }
  const views = async () => ({ snapshotPosition: 0, views: [] })
  const answer = runtimeQuery({
    snapshot: async () => ({ rows, activeRuntimeCount: rows.length, errors: [], snapshotPosition: 0, projectRoot: "/project", projectShell: "Bash", runtimeVersion: "test", runtimeBuildId: null, chatDefault: { kind: "none" }, executor: { kind: "serving" }, service: { kind: "serving" } }),
    sessionDetailSnapshot: async (request) => ({ snapshotPosition: 0, views: request.sessionIds.map((id) => {
      const row = [...rows, child].find((candidate) => candidate.id === id)
      return { sessionId: id, view: row === undefined ? null : detailView(row) }
    }) }),
    outputWindow: async (request) => {
      await heldWindows.get(request.sessionId)?.promise
      const failures = failingWindows.get(request.sessionId) ?? 0
      if (failures > 0) {
        failingWindows.set(request.sessionId, failures - 1)
        throw new Error("the window read failed")
      }
      return tailWindow([...tails.get(request.sessionId) ?? []], { snapshotPosition: positionOf(request.sessionId), startBlockIndex: history ? 1 : 0 })
    },
    outputRange: async (request) => ({
      kind: "ok", consistencyToken: "fixture", anchor: request.request.anchor, streamingToolText: {}, streamingOutputChars: 0,
      blocks: [text(`${request.sessionId}-0`)], window: { startBlockIndex: 0, endBlockIndex: 0, hasBefore: false, hasAfter: true, contentBytes: 0 },
    }),
    outputBlockBody: async (request) => ({ blockId: request.request.blockId, content: "x".repeat(bodyBytes) }),
    mutationFiles: async (request) => ({
      kind: "available", sessionId: request.sessionId, manifest: request.manifest, requestedOffset: request.offset, offset: request.offset,
      totalFiles: evidenceManifest.entries, totalBytes: evidenceManifest.bytes, files: evidenceFiles, nextOffset: null,
    }),
    modelAssignments: async () => [{ slot: { kind: "role", roleId: "chat" }, label: "Main agent", model: "model-a", effort: "high", modelSource: "default", matchesInheritedPair: true, configured: { kind: "absent" } }],
    roleSnapshot: async (request) => ({ snapshotPosition: 0, views: request.sessionIds.map((id) => ({ sessionId: id, view: { assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: "model-a", effort: "high" } } } })) }),
    effortOptions: async () => [],
    sessionBackgroundWork: async () => ({ snapshotPosition: 10, rows: [agentRow("working", "running"), agentRow("done", "completed")] }),
    commandCatalog: async () => ({ revision: 1, builtInCommands: [], offCommands: [], snapshotPosition: 0 }),
    authStatusSnapshot: async () => ({ snapshotPosition: 0, auth: authView([CONNECTED_PROVIDER]) }),
    statusSnapshot: views, budgetSnapshot: views, questionSnapshot: views,
  // A refused read starts again after a fraction of a second and signals every view, so a read that no test scripts stays open.
  }, () => new Promise<never>(() => {}))
  const query = recordedQuery(record, answer)
  /** Records each session activation and release it acknowledges. */
  const claim = async (command: { readonly type: string; readonly sessionId: string }) => {
    claims.push(`${command.type} ${command.sessionId}`)
    return { ok: true as const }
  }
  const acknowledge = async () => ({ ok: true as const })
  const dispatch = runtimeDispatch({ "session.activate": claim, "session.release": claim, "session_detail.release": acknowledge, "session.send": acknowledge })
  const connection: RuntimeConnection = {
    ...base,
    ...lanes.client,
    query,
    dispatch,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const emit = (event: FrontendEvent) => { for (const listener of Array.from(listeners)) listener(event) }
  return {
    connection,
    reads,
    /** Reads made since `from`, as `type sessionId`. */
    readsSince: (from: number) => reads.slice(from).map((read) => `${read.type}${read.sessionId === undefined ? "" : ` ${read.sessionId}`}`),
    /** The session activations and releases dispatched, as `type sessionId`. */
    claims: () => [...claims],
    failWindows(sessionId: string, times: number) { failingWindows.set(sessionId, times) },
    holdWindow(sessionId: string) {
      const gate = Promise.withResolvers<void>()
      heldWindows.set(sessionId, gate)
      return () => { heldWindows.delete(sessionId); gate.resolve() }
    },
    /** The runtime appends `block` to the session's transcript and publishes it. */
    append(sessionId: string, block: FrontendOutputBlock) {
      const blocks = tails.get(sessionId) ?? []
      blocks.push(block)
      tails.set(sessionId, blocks)
      const position = positionOf(sessionId) + 1
      positions.set(sessionId, position)
      emit({ type: "patch", patch: {
        cursor: outputCursor(sessionId), position, prevPosition: position - 1,
        payload: { kind: "output.delta", delta: { visibleMessageCount: blocks.length, blocks: [{ kind: "insert", index: blocks.length - 1, blockId: blockIdentity(block), block }] } },
      } })
    },
    /** The runtime publishes the session's status. */
    publishStatus(sessionId: string, status: StatusView) {
      const position = (statusPositions.get(sessionId) ?? 0) + 1
      statusPositions.set(sessionId, position)
      emit({ type: "patch", patch: { cursor: statusCursor(sessionId), position, prevPosition: position - 1, payload: { kind: "status.updated", status } } })
    },
    /** The runtime publishes a patch of one session's background index. */
    backgroundPatched(sessionId: string, at: number, payload: BackgroundPatchPayload | { readonly kind: "runtime.invalidate"; readonly reason: "overflow" }) {
      emit({ type: "patch", patch: { cursor: backgroundCursor(sessionId), position: at, prevPosition: at - 1, payload } })
    },
    /** The runtime pauses the chat, as a recovery or another client's close
     *  does: its catalog row turns inactive. */
    paused(sessionId: string) {
      const row = chatRow(sessionId, "inactive")
      rows[rows.findIndex((candidate) => candidate.id === sessionId)] = row
      emit({ type: "patch", patch: { cursor: { scope: "session", domain: "session", sessionId }, position: 1, prevPosition: 0, payload: { kind: "session.updated", row } } })
    },
    /** Another client deletes the chat: its catalog row leaves. */
    removedElsewhere(sessionId: string) {
      rows.splice(rows.findIndex((row) => row.id === sessionId), 1)
      emit({ type: "patch", patch: { cursor: { scope: "session", domain: "session", sessionId }, position: 1, prevPosition: 0, payload: { kind: "session.removed" } } })
    },
    /** Another executor serves the project, so every runner is claimed again on the same lane. */
    executorChanged() { emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "runtime" }, position: 1, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "overflow" } } }) },
    breakLane() { lanes.end(); emit(LANE_BREAK) },
    openLane() { lanes.open() },
  }
}

/** The transcript rows that a view shows, by id. */
export const blockIds = (session: SessionView) => session.transcript?.view.blocks.map((block) => block.kind === "question" ? block.toolUseId : block.id) ?? []
