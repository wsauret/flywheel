import { afterAll, describe, expect, mock, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManagedRuntime, Schema } from "effect"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { createRuntimeBackgroundLane } from "../../../../../../src/orchestration/app-service/background/runtime-background-lane.js"
import { createCommandKeeper } from "../../../../../../src/orchestration/app-service/runtime/command-keeper.js"
import { createRuntimeOwnership } from "../../../../../../src/orchestration/app-service/runtime/runtime-ownership.js"
import { createFrontendProjections } from "../../../../../../src/orchestration/app-service/projections/frontend-projections.js"
import { createTranscriptProjectionCache } from "../../../../../../src/orchestration/app-service/projections/output/transcript-projection-cache.js"
import { createRuntimeUiPatchSequencer } from "../../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import type { RuntimeUiPatch } from "../../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { createStatusProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/status-projection.js"
import { createOutputProjection } from "../../../../../../src/orchestration/app-service/projections/output/output-projection.js"
import { createShippedOutput } from "../../../../../../src/orchestration/app-service/projections/output/shipped-output.js"
import { runtimeQueryResultSchema, RuntimeUiPatchPayloadSchema } from "../../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import type { StatusPatchPayload, StatusView } from "../../../../../../src/protocol/session/status-protocol-types.js"
import { replyWaitLabel, WAITING_ON_PARENT } from "../../../../../../src/protocol/client/work/session-controls.js"
import { createSessionStore } from "../../../../../../src/orchestration/session-store/store.js"
import { EventReaderService, EventStoreLive, EventStoreService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import type { AnyBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { NO_CHANGED_TOOLS, type OutputChangeBatch } from "../../../../../../src/infra/substrate/output/output-block-delta.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { awaitsContinuation } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { putCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { returnUnreadHumanInput } from "../../../../../../src/orchestration/session/control/messaging/composer-returns.js"
import { holdQueuedUserInput, readUnreadMessages } from "../../../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { createRuntimeSupervisor } from "../../../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import type { BackgroundWorkResult } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js"
import { entry, flush, NOTHING_OWED, owing, sink, store, until } from "../../_status-projection-fixtures.js"
import { makeMockOwnedProcess } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { publishTestSubagent } from "../../../session/_session-manager-fixtures.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { processSettled } from "../../../../../helpers/process-settled.js"
import { quietOutputCollaborators } from "../../../../../helpers/output-projection-deps.js"
import { freshProcessorClaims } from "../../../../../helpers/processor-claims.js"
import { mockRunner, supervisorBaseDeps } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { append, cutChat, recordTurnEnd, userTurn, withProject } from "../../_session-recovery-fixture.js"
import { projectFolders } from "../../../../../helpers/directories.js"

const dbDirectory = mkdtempSync(join(tmpdir(), "fw-status-projection-"))
const dbFile = join(dbDirectory, "flywheel.sqlite")
const runtime = ManagedRuntime.make(EventStoreLive(dbFile))
afterAll(async () => {
  await runtime.dispose()
  rmSync(dbDirectory, { recursive: true, force: true })
})

describe("status projection", () => {
  test.each(["exit cut", "capacity wait"] as const)("publishes a chat with no runner as waiting for its %s, then removes its status on Interrupt", async (kind) => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId } = await cutChat(ctx, writer)
      if (kind === "capacity wait") {
        await recordTurnEnd(ctx, writer, sessionId, conversationId, "runtime")
        await putCapacityWait(writer, { sessionId, continuesAt: Date.now() + 60_000 })
      }
      const reader = ctx.runtime.runSync(EventReaderService)
      const out = sink()
      const projection = createStatusProjection({
        ...NOTHING_OWED, sessionStore: ctx.sessionStore, publish: out.publish, outputPosition: out.outputPosition,
        flushOutput: async () => {}, onStored: ctx.store.onStored,
        awaitsContinuation: (id) => awaitsContinuation(reader, id),
      })
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      try {
        expect(await projection.snapshot(sessionId)).toMatchObject({ activity: "waiting" })
        expect(out.patches.at(-1)?.payload).toMatchObject({ kind: "status.updated", status: { activity: "waiting" } })

        expect(await supervisor.interruptSession(sessionId, "person")).toBe(true)

        await until("the removed status to publish", () => out.patches.at(-1)?.payload.kind === "status.removed")
      } finally {
        projection.dispose()
        await supervisor.disposeAll()
      }
    })
  })

  test.each([1, 40])("a returned notice and renames do not reread idle continuation (%i notices)", async (noticeCount) => {
    await withProject(async (ctx, writer) => {
      const reader = ctx.runtime.runSync(EventReaderService)
      const requests = countStateRequests(reader)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: async (deps) => mockRunner(deps.sessionId) }))
      const out = sink()
      const projection = createStatusProjection({
        ...NOTHING_OWED, sessionStore: ctx.sessionStore, publish: out.publish, outputPosition: out.outputPosition,
        flushOutput: async () => {}, onStored: ctx.store.onStored,
        awaitsContinuation: (id) => awaitsContinuation(requests.reader, id),
      })
      try {
        const sessionId = await supervisor.openSessionRuntime({ name: "Original" })
        const session = await ctx.manager.read(sessionId)
        if (session?.kind !== "chat") throw new Error("missing chat")
        const { conversationId } = session
        await append(ctx, writer, sessionId, conversationId, userTurn)
        await append(ctx, writer, sessionId, conversationId, { kind: "assistant", content: "Done." })
        const childId = await publishTestSubagent(ctx.manager, ctx.baseDir, "child", sessionId, conversationId)
        for (let index = 0; index < noticeCount; index += 1) {
          await holdQueuedUserInput(writer, childId, { target: "conversation", conversationId: "child-conversation" }, {
            text: `Input ${index}`, producer: { kind: "human" }, submissionIds: [`input-${index}`],
          })
        }
        const cells = await readUnreadMessages(reader, childId)
        const returned = (start: number, end?: number) => returnUnreadHumanInput({ reader, writer }, { sessionId: childId, name: "Child" }, cells.slice(start, end))
        await returned(0, -1)
        await supervisor.ensureChatRunner(sessionId)
        expect(await projection.snapshot(sessionId)).toMatchObject({ activity: "idle" })
        requests.take()
        out.patches.length = 0

        await returned(-1)
        await flush()
        expect(requests.take()).toHaveLength(0)

        for (const title of ["Renamed", "Renamed again"]) {
          expect(await supervisor.renameSession(sessionId, { title })).toBe(true)
          await flush()
          expect(requests.take()).toHaveLength(0)
          expect(out.patches).toHaveLength(0)
        }
      } finally {
        projection.dispose()
        await supervisor.disposeAll()
      }
    })
  })

  test("ignores budget changes and coalesces streaming changes into one status patch", async () => {
    const s = store({ "chat-1": entry() })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED })

    s.set("chat-1", entry({ tokens: 99, cost: 0.42, contextPercent: 50 }))
    await flush()

    expect(out.patches).toHaveLength(0)

    s.set("chat-1", entry({ runnerState: "streaming", streamPhase: "thinking", connectionState: "retrying" }))
    s.set("chat-1", entry({ runnerState: "streaming", streamPhase: "generating", connectionState: "connected", streamingOutputChars: 12 }))
    await flush()

    expect(out.patches).toHaveLength(1)
    expect(out.patches[0]!.cursor).toEqual({ scope: "session", domain: "status", sessionId: "chat-1" })
    expect(out.patches[0]!.payload).toEqual({
      kind: "status.updated",
      status: expect.objectContaining({ activity: "generating", connectionState: "connected" }),
    })
    projection.dispose()
  })

  test("a replacement parent's running snapshot publishes zero when its last child settles during seeding", async () => {
    const s = store({ "chat-1": entry() })
    const out = sink()
    const seeding = Promise.withResolvers<void>()
    let reads = 0
    const projection = createStatusProjection({
      sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED,
      replyWaits: { ...NOTHING_OWED.replyWaits, addressees: async () => { if (++reads === 1) await seeding.promise; return [] } },
    })
    const tasks = createBackgroundWorkRegistry({
      kind: "chat", enqueueNotification: () => {},
      onChange: (commands) => s.set("chat-1", entry({ activeBackgroundCommands: commands })),
    })
    const done = Promise.withResolvers<BackgroundWorkResult>()
    try {
      await Promise.resolve()
      tasks.track({
        done: done.promise, hostClose: "detach", kill: { run: () => {} },
        meta: { id: "child", type: "workflow", toolUseId: "launch", description: "Surviving child" },
      })
      const snapshot = projection.snapshot("chat-1").then(async (status) => {
        expect(status?.activeBackgroundCommands).toHaveLength(1)
        done.resolve({ status: "completed", content: "" })
        expect(await processSettled(tasks, "child")).toBe(true)
        return status
      })
      await flush()
      seeding.resolve()
      await snapshot
      await flush()
      expect(tasks.activeBackgroundCommands()).toEqual([])
      expect(out.patches.at(-1)?.payload).toMatchObject({
        kind: "status.updated", status: { activeBackgroundCommands: [] },
      })
    } finally {
      seeding.resolve()
      done.resolve({ status: "completed", content: "" })
      await tasks.terminateAll()
      projection.dispose()
    }
  })

  test("foreground Bash hold changes coalesce and remain session-specific", async () => {
    const s = store({ "chat-1": entry(), "chat-2": entry() })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED })

    s.set("chat-1", entry({ activeForegroundBashToolCallIds: ["toolu_1"] }))
    s.set("chat-1", entry({ activeForegroundBashToolCallIds: ["toolu_1", "toolu_2"] }))
    s.set("chat-1", entry({ activeForegroundBashToolCallIds: ["toolu_2"] }))
    await flush()

    expect(out.patches).toHaveLength(1)
    expect(out.patches[0]?.cursor).toEqual({ scope: "session", domain: "status", sessionId: "chat-1" })
    expect(out.patches[0]?.payload).toMatchObject({
      kind: "status.updated",
      status: { activeForegroundBashToolCallIds: ["toolu_2"] },
    })
    expect((await projection.snapshot("chat-2"))?.activeForegroundBashToolCallIds).toEqual([])
    projection.dispose()
  })

  test("a running session's status follows what its environment waits for and the word for where it is", async () => {
    const running = (notices: ReturnType<typeof entry>["notices"]) => entry({ runnerState: "streaming", streamPhase: "thinking", notices })
    const s = store({ "chat-1": running([]) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED })
    const notice = { severity: "info", message: "", startedAt: 1, updatedAt: 1 } as const
    const published = async (notices: ReturnType<typeof entry>["notices"]) => {
      s.set("chat-1", running(notices))
      await flush()
      return out.patches.at(-1)?.payload
    }
    expect(await published([{ ...notice, id: "wait", scope: "environment-wait", presentation: "session.environment_wait", title: "Starting machine" }])).toMatchObject({ status: { environmentWait: "Starting machine" } })
    const placed = await published([{ ...notice, id: "place", scope: "environment", presentation: "session.environment", title: "cloud" }])
    expect(placed).toMatchObject({ status: { environmentLabel: "cloud" } })
    expect(placed).not.toHaveProperty("status.environmentWait")
    expect(await published([])).not.toHaveProperty("status.environmentLabel")
    projection.dispose()
  })

  test("a command that begins or ends its turns for processor time republishes the held tool calls of its session only", async () => {
    const s = store({ "chat-1": entry({ runnerState: "streaming" }), "chat-2": entry({ runnerState: "streaming" }) })
    const out = sink()
    const claims = await freshProcessorClaims()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED, processorHolds: claims })
    claims.claim(makeMockOwnedProcess({ token: "owned:a", exited: new Promise(() => {}) }), { order: 1, exempt: false, sessionId: "chat-1", toolUseId: "toolu_1" })
    expect((await projection.snapshot("chat-1"))?.processorHeldToolCallIds).toEqual([])

    claims.applyTurns([{ token: "owned:a", others: 2, held: true, heldMs: 0 }])
    // Its own turn ends the hold and not its turns.
    claims.applyTurns([{ token: "owned:a", others: 2, held: false, heldMs: 1_000 }])
    await until("the held patch", () => out.patches.length === 1)
    expect(out.patches[0]?.cursor).toEqual({ scope: "session", domain: "status", sessionId: "chat-1" })
    expect(out.patches[0]?.payload).toMatchObject({ kind: "status.updated", status: { processorHeldToolCallIds: ["toolu_1"] } })
    expect((await projection.snapshot("chat-2"))?.processorHeldToolCallIds).toEqual([])

    claims.applyTurns([{ token: "owned:a", held: false, heldMs: 1_000 }])
    await until("the released patch", () => out.patches.length === 2)
    expect(out.patches[1]?.payload).toMatchObject({ kind: "status.updated", status: { processorHeldToolCallIds: [] } })
    projection.dispose()
  })

  test("a streamed character count publishes no status for any number of sessions or changes, and an activity change still publishes one", async () => {
    const streaming = (chars: number, streamPhase: "generating" | "thinking" = "generating") => entry({ runnerState: "streaming", streamPhase, streamingOutputChars: chars })
    for (const sessions of [1, 8]) {
      const ids = Array.from({ length: sessions }, (_, index) => `chat-${index}`)
      const s = store(Object.fromEntries(ids.map((id) => [id, streaming(0)])))
      const out = sink()
      const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED })
      for (const id of ids) await projection.snapshot(id)
      const before = out.patches.length

      for (let chars = 1; chars <= 20; chars++) for (const id of ids) s.set(id, streaming(chars))
      await flush()
      expect(out.patches.length - before).toBe(0)

      s.set("chat-0", streaming(21, "thinking"))
      await flush()
      expect(out.patches.slice(before)).toEqual([expect.objectContaining({ payload: { kind: "status.updated", status: expect.objectContaining({ activity: "thinking" }) } })])
      projection.dispose()
    }
  })

  test("only idle reads the output position and still publishes background command changes", async () => {
    const s = store({ "chat-1": entry({ runnerState: "streaming", streamPhase: "thinking" }) })
    const out = sink()
    let reads = 0
    let flushes = 0
    const projection = createStatusProjection({
      sessionStore: s.store,
      publish: out.publish,
      flushOutput: async () => { flushes += 1 },
      outputPosition: (sessionId) => {
        reads += 1
        return out.outputPosition(sessionId)
      },
      ...NOTHING_OWED,
    })

    expect((await projection.snapshot("chat-1"))?.settledOutputPosition).toBeNull()
    expect(reads).toBe(0)
    expect(flushes).toBe(0)
    s.set("chat-1", entry({ runnerState: "idle" }))
    await flush()
    expect((await projection.snapshot("chat-1"))?.settledOutputPosition).toBe(0)
    expect(reads).toBeGreaterThan(0)
    expect(flushes).toBeGreaterThan(0)

    const script = { id: "code-bg-1", description: "return 1", toolUseId: "script", startedAtMs: 120 }
    s.set("chat-1", entry({ runnerState: "streaming", streamPhase: "waiting", waitingOnBackgroundWork: true, activeBackgroundCommands: [script] }))
    await flush()
    expect(await projection.snapshot("chat-1")).toMatchObject({ activity: "waiting", waitingOnBackgroundWork: true, activeBackgroundCommands: [] })
    s.set("chat-1", entry({
      runnerState: "idle",
      activeBackgroundCommands: [script, { id: "bg-1", description: "server", toolUseId: "toolu_bg", startedAtMs: 123 }],
    }))
    await flush()
    const payload = out.patches.at(-1)?.payload
    expect(payload).toMatchObject({
      kind: "status.updated",
      status: { activity: "idle", settledOutputPosition: 0, activeSubagentCount: 0, activeBackgroundCommands: [{ toolUseId: "toolu_bg" }] },
    })
    expect(payload).toEqual(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema, { onExcessProperty: "error" })(payload))
    projection.dispose()
  })

  test("schema round-trips status snapshot/patch and rejects budget fields", () => {
    const status: StatusView = { activity: "thinking", activityStartedAt: 2, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 1, activeBackgroundCommands: [{ id: "subagent", description: "review", toolUseId: "toolu_sub", startedAtMs: 1, model: "claude-opus-4-6", effort: "xhigh", roleSessionId: "child-review" }, { id: "bg", description: "server", toolUseId: "toolu_bg", startedAtMs: 2 }], activeForegroundBashToolCallIds: ["toolu_fg"], processorHeldToolCallIds: ["toolu_bg"], waitingOnBackgroundWork: false, startedAt: 1, streamingStartedAt: 2, accumulatedActiveMs: 3, compactionStartedAt: null, replyWaits: [{ sessionId: "parent", name: "Design chat" }] }
    const snapshot = { snapshotPosition: 1, views: [{ sessionId: "s1", view: status }] }
    const patch: StatusPatchPayload = { kind: "status.updated", status }

    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("statusSnapshot"))(snapshot)).toEqual(snapshot)
    expect(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)(patch)).toEqual(patch)
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, settledOutputPosition: undefined } })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, activeForegroundBashToolCallIds: undefined } })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, activeBackgroundCommands: [{ id: "invalid", description: "invalid", toolUseId: "toolu_invalid" }] } })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, activeBackgroundCommands: [{ id: "invalid", description: "invalid", toolUseId: "toolu_invalid", model: "claude-opus-4-6" }] } })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, activeBackgroundCommands: [{ id: "invalid", description: "invalid", toolUseId: "toolu_invalid", startedAtMs: 1, effort: "high" }] } }, { onExcessProperty: "error" })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "status.updated", status: { ...status, cost: 1, contextPercent: 1 } }, { onExcessProperty: "error" })).toThrow()
  })

  test.each(["snapshot", "store", "refresh"] as const)("idle status anchors after deferred output publication through %s", async (source) => {
    const reader = runtime.runSync(EventStoreService)
    const sessionStore = createSessionStore(runtime, reader)
    const manager = createSessionManager({ ...projectFolders(dbDirectory), executionCwd: dbDirectory, projectionReader: reader, writer: reader })
    const keeper = createCommandKeeper({ reader, writer: reader, manager })
    const backgroundLane = createRuntimeBackgroundLane(dbDirectory, { createClient: () => { throw new Error("unexpected background read") } })
    const transcriptCache = createTranscriptProjectionCache({ sessionStore, reader, projectionReader: reader, projectRoot: dbDirectory })
    const scope = createRuntimeOwnership((error) => { throw error })
    const sequencer = createRuntimeUiPatchSequencer()
    const ordered: RuntimeUiPatch[] = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
      const { statusProjection } = await createFrontendProjections(scope, {
        sessionStore, manager, keeper, backgroundLane, directories: { ...projectFolders(dbDirectory), userDataRoot: dbDirectory }, refreshDisplay: async () => {},
        eventReader: reader, projectionReader: reader, onStored: reader.onStored,
        bus: {
          snapshotPosition: sequencer.snapshotPosition,
          publish(input) {
            const patch = sequencer.publish(input)
            if (patch.cursor.scope === "session" && patch.cursor.sessionId === "chat-order"
              && (patch.payload.kind === "output.delta" || patch.payload.kind === "status.updated")) ordered.push(patch)
            return patch
          },
        },
        transcriptCache: {
          ...transcriptCache,
          projector: () => async (block) => {
            started.resolve()
            await release.promise
            return block
          },
        },
      })
      sessionStore.openSessionRuntime({ sessionId: "chat-order", conversationId: "conv-order" })
      sessionStore.updateChatEntry("chat-order", source === "store"
        ? { runnerState: "streaming", streamPhase: "generating" }
        : { runnerState: "idle" })
      await until("initial status publication", () => ordered.some((patch) => patch.payload.kind === "status.updated"))
      expect(ordered.at(-1)?.payload).toMatchObject({ status: { activity: source === "store" ? "generating" : "idle" } })
      ordered.length = 0
      const block: AnyBlock = { kind: "text", id: "answer", content: "done", timestamp: 1 }
      const outputChanges: OutputChangeBatch = { changes: [{ kind: "upsert", index: 0, block }], fullResync: false, changedTools: NO_CHANGED_TOOLS }
      sessionStore.updateChatEntry("chat-order", { runnerState: "idle", streamPhase: null, outputBlocks: [block], visibleMessageCountSuffix: 1, outputChanges })
      const pending = source === "snapshot" ? statusProjection.snapshot("chat-order") : undefined
      if (source === "refresh") statusProjection.refresh("chat-order")
      await started.promise
      sessionStore.openSessionRuntime({ sessionId: "chat-independent", conversationId: "conv-independent" })
      sessionStore.updateChatEntry("chat-independent", { runnerState: "streaming", streamPhase: "generating" })
      expect(await statusProjection.snapshot("chat-independent")).toMatchObject({ activity: "generating", settledOutputPosition: null })
      expect(ordered).toEqual([])
      release.resolve()
      const snapshot = await pending
      await until("idle status publication", () => ordered.some((patch) => patch.payload.kind === "status.updated"))
      expect(ordered.map((patch) => patch.payload.kind)).toEqual(["output.delta", "status.updated"])
      const position = ordered[0]!.position
      expect(ordered[1]!.payload).toMatchObject({ status: { activity: "idle", settledOutputPosition: position } })
      if (source === "snapshot") expect(snapshot?.settledOutputPosition).toBe(position)
    } finally {
      release.resolve()
      await scope.releaseAcquired()
      await transcriptCache.dispose()
      await backgroundLane.dispose()
      await keeper.close()
    }
  })

  test("a streaming child's card refreshes delay neither the idle status of its parent nor the status of another session", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const out = sink()
    const storedListeners = new Set<(facts: readonly StoredFact[]) => void>()
    const childFact: StoredFact = { id: "child-fact", position: 1, seq: 0, timestamp: 1, actor: "flywheel", aggregateId: "session:child", sessionId: "child", type: "chat.entries.appended", version: 3, payload: {} }
    const childStreams = { now: true }
    let cardProjections = 0
    const outputProjection = createOutputProjection({ ...quietOutputCollaborators(),
      sessionStore, shipped: createShippedOutput({ publish: out.publish }),
      onStored: (listener) => { storedListeners.add(listener); return () => { storedListeners.delete(listener) } },
      // A projection of the child's card takes longer than the child takes
      // to change again, as a child that streams does many times a second.
      projector: () => async (block) => {
        if (block.kind !== "agentGroup" || block.id !== "card") return block
        cardProjections += 1
        await Bun.sleep(2)
        return { kind: "agentGroup", containerKind: "subagent", id: "card", toolUseId: "launch", label: "Explorer", description: "Searching", agentType: "explorer", status: "active", children: [], totalToolCount: 0, timestamp: 1, linkUri: "flywheel://session/child" }
      },
    })
    const statusProjection = createStatusProjection({ sessionStore, publish: out.publish, flushOutput: outputProjection.flush, outputPosition: out.outputPosition, ...NOTHING_OWED })
    const child = (async () => {
      while (childStreams.now) {
        for (const listener of storedListeners) listener([childFact])
        await Bun.sleep(1)
      }
    })()
    const statusOf = (sessionId: string, activity: StatusView["activity"]) => out.patches.find((patch) => patch.cursor.scope === "session"
      && patch.cursor.sessionId === sessionId && patch.payload.kind === "status.updated" && patch.payload.status.activity === activity)
    try {
      const card: AnyBlock = { kind: "agentGroup", containerKind: "subagent", id: "card", toolUseId: "card", label: "Subagent", description: "explore", children: [], totalToolCount: 0, status: "active", timestamp: 1 }
      sessionStore.openSessionRuntime({ sessionId: "parent", conversationId: "conv-parent" })
      sessionStore.updateChatEntry("parent", { runnerState: "streaming", streamPhase: "generating", outputBlocks: [card], visibleMessageCountSuffix: 1, outputChanges: { changes: [{ kind: "upsert", index: 0, block: card }], fullResync: false, changedTools: NO_CHANGED_TOOLS } })
      // The child's changes keep the parent's card projecting.
      await until("the card to project three times", () => cardProjections >= 3)

      // Another session starts and comes to rest while the child streams.
      sessionStore.openSessionRuntime({ sessionId: "other", conversationId: "conv-other" })
      sessionStore.updateChatEntry("other", { runnerState: "streaming", streamPhase: "generating" })
      await until("the other session's working status", () => statusOf("other", "generating") !== undefined)
      sessionStore.updateChatEntry("other", { runnerState: "idle", streamPhase: null })
      await until("the other session's idle status", () => statusOf("other", "idle") !== undefined)
      expect(childStreams.now).toBe(true)

      const answer: AnyBlock = { kind: "text", id: "answer", content: "done", timestamp: 2 }
      sessionStore.updateChatEntry("parent", { runnerState: "idle", streamPhase: null, outputBlocks: [card, answer], visibleMessageCountSuffix: 2, outputChanges: { changes: [{ kind: "upsert", index: 1, block: answer }], fullResync: false, changedTools: NO_CHANGED_TOOLS } })
      await until("the parent's idle status", () => statusOf("parent", "idle") !== undefined)
      const idle = statusOf("parent", "idle")
      // The child still streams, and the parent's own output was published before its idle status.
      expect(childStreams.now).toBe(true)
      expect(idle?.payload).toMatchObject({ status: { settledOutputPosition: expect.any(Number) } })
      const answered = out.patches.find((patch) => patch.payload.kind === "output.delta" && patch.payload.delta.blocks.some((delta) => delta.blockId.includes("answer")))
      expect(answered && idle && answered.position < idle.position).toBe(true)
    } finally {
      childStreams.now = false
      await child
      outputProjection.dispose()
      statusProjection.dispose()
    }
  })

  test("a session whose output cannot be projected still shows idle, after its output cursor is invalidated", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    const out = sink()
    const outputProjection = createOutputProjection({ ...quietOutputCollaborators(),
      sessionStore, shipped: createShippedOutput({ publish: out.publish }),
      projector: () => async () => { throw new Error("state read refused") },
    })
    const statusProjection = createStatusProjection({ sessionStore, publish: out.publish, flushOutput: outputProjection.flush, outputPosition: out.outputPosition, ...NOTHING_OWED })
    sessionStore.openSessionRuntime({ sessionId: "chat-failed", conversationId: "conv-failed" })
    sessionStore.updateChatEntry("chat-failed", { runnerState: "streaming", streamPhase: "generating" })
    await statusProjection.snapshot("chat-failed")
    await flush()
    out.patches.length = 0
    const block: AnyBlock = { kind: "text", id: "answer", content: "done", timestamp: 1 }
    const outputChanges: OutputChangeBatch = { changes: [{ kind: "upsert", index: 0, block }], fullResync: false, changedTools: NO_CHANGED_TOOLS }
    sessionStore.updateChatEntry("chat-failed", { runnerState: "idle", streamPhase: null, outputBlocks: [block], visibleMessageCountSuffix: 1, outputChanges })
    await Bun.sleep(5)

    expect(out.patches.map((patch) => patch.payload.kind)).toEqual(["runtime.invalidate", "status.updated"])
    expect(out.patches[1]?.payload).toMatchObject({ status: { activity: "idle", settledOutputPosition: out.patches[0]?.position } })
    outputProjection.dispose()
    statusProjection.dispose()
  })
})

describe("status of a session a planned replacement cut", () => {
  test.each([false, true])("a session at rest that a successor will continue shows waiting, with no settlement barrier, until nothing owes it (background work: %s)", async (waitingOnBackgroundWork) => {
    const owed = new Set(["chat-1"])
    const successor = owing(owed)
    const s = store({ "chat-1": entry({ runnerState: "idle", waitingOnBackgroundWork }), "chat-2": entry({ runnerState: "idle" }) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()

    expect(await projection.snapshot("chat-1")).toMatchObject({ activity: "waiting", activityStartedAt: null, settledOutputPosition: null })
    expect(await projection.snapshot("chat-2")).toMatchObject({ activity: "idle" })
    owed.delete("chat-1")
    projection.refresh("chat-1")
    await flush()
    expect(out.patches.at(-1)?.payload).toMatchObject({ kind: "status.updated", status: { activity: "idle" } })
    projection.dispose()
  })

  test("a turn-end record that lands after the runner rested shows the session working, and a running session's facts read nothing", async () => {
    const owed = new Set<string>()
    const successor = owing(owed)
    const s = store({ "chat-1": entry({ runnerState: "idle" }), "chat-2": entry({ runnerState: "streaming", streamPhase: "thinking" }) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()
    const readsAtRest = successor.reads()

    owed.add("chat-1")
    owed.add("chat-2")
    successor.store("chat-1")
    successor.store("chat-2")
    await flush()

    expect(out.patches.map((patch) => [patch.cursor.scope === "session" ? patch.cursor.sessionId : undefined, patch.payload])).toEqual([
      ["chat-1", { kind: "status.updated", status: expect.objectContaining({ activity: "waiting" }) }],
    ])
    expect(successor.reads()).toBe(readsAtRest + 1)

    // A resume can start and rest before the store projects its active state.
    s.set("chat-1", entry({ runnerState: "streaming", streamPhase: "thinking" }))
    owed.delete("chat-1")
    successor.store("chat-1")
    s.set("chat-1", entry({ runnerState: "idle" }))
    await flush()
    expect(out.patches.at(-1)?.payload).toMatchObject({ kind: "status.updated", status: { activity: "idle" } })
    projection.dispose()
  })

  test("the session keeps a working status parked on its stored reply waits after its runner is released, and a session no runner holds answers while it is owed", async () => {
    const owed = new Set(["chat-1", "chat-3"])
    const waits = [{ sessionId: "parent", name: "Design chat", openedAtMs: 1234, isParent: true }]
    const publishedWaits = [{ sessionId: "parent", name: "Design chat" }]
    // chat-2 is a waiter a person interrupted: nothing owes it a turn.
    const successor = owing(owed, new Map(), new Map([["chat-1", waits], ["chat-2", waits], ["chat-3", waits]]))
    const s = store({ "chat-1": entry({ runnerState: "idle" }), "chat-2": entry({ runnerState: "idle" }) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()
    // The turn a successor resumes reads as parked on its stored wait, so its
    // card names the wait, before its run parks on the wait again.
    expect(replyWaitLabel(await projection.snapshot("chat-1") ?? undefined, "parent")).toBe(WAITING_ON_PARENT)
    expect((await projection.snapshot("chat-1"))?.activityStartedAt).toBe(1234)
    expect(replyWaitLabel(await projection.snapshot("chat-2") ?? undefined, "parent")).toBeUndefined()

    s.delete("chat-1")
    s.delete("chat-2")
    await flush()

    const released = new Map(out.patches.map((patch) => [patch.cursor.scope === "session" ? patch.cursor.sessionId : undefined, patch.payload]))
    expect(released.get("chat-1")).toEqual({ kind: "status.updated", status: expect.objectContaining({ activity: "waiting", settledOutputPosition: null, accumulatedActiveMs: 4_000, waitingOnBackgroundWork: true, replyWaits: publishedWaits }) })
    expect(released.get("chat-2")).toEqual({ kind: "status.removed" })
    expect(await projection.snapshot("chat-3")).toMatchObject({ activity: "waiting", activityStartedAt: 1234, accumulatedActiveMs: 4_000, waitingOnBackgroundWork: true, replyWaits: publishedWaits })
    expect(await projection.snapshot("chat-4")).toBeNull()

    // The successor's resume of chat-3 was refused before a runner held it:
    // the status its snapshot delivered is withdrawn.
    owed.delete("chat-3")
    projection.refresh("chat-3")
    await flush()
    expect(out.patches.at(-1)).toMatchObject({ cursor: { sessionId: "chat-3" }, payload: { kind: "status.removed" } })
    projection.dispose()
  })

  test("a fact of a session no runner holds withdraws the working status it was shown once nothing owes it, and reads nothing for a session shown none", async () => {
    const owed = new Set(["chat-1", "chat-2"])
    const successor = owing(owed)
    const s = store({ "chat-2": entry({ runnerState: "idle" }) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()
    // chat-1's working status went out in a snapshot reply, and chat-2's
    // when its runner was released.
    expect(await projection.snapshot("chat-1")).toMatchObject({ activity: "waiting" })
    s.delete("chat-2")
    await flush()
    const reads = successor.reads()

    // A person's interrupt records their turn end over each cut.
    owed.clear()
    successor.store("chat-1")
    successor.store("chat-2")
    successor.store("chat-5")
    await flush()

    const withdrawn = out.patches.slice(-2).map((patch) => [patch.cursor.scope === "session" ? patch.cursor.sessionId : undefined, patch.payload])
    expect(withdrawn).toEqual([["chat-1", { kind: "status.removed" }], ["chat-2", { kind: "status.removed" }]])
    expect(successor.reads()).toBe(reads + 2)
    projection.dispose()
  })

  test("a session no runner holds shows the command handed to it with Stop while its row stands, and withdraws it when the keeper says it changed", async () => {
    const server = { id: "bash-bg-server", description: "bun run dev", toolUseId: "toolu_server", startedAtMs: 7 }
    const handedOver = new Map([["workflow-paused", [server]]])
    const successor = owing(new Set(), handedOver)
    const s = store({})
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()

    expect(await projection.snapshot("workflow-paused")).toMatchObject({ activity: "idle", activeBackgroundCommands: [server] })
    handedOver.delete("workflow-paused")
    successor.handedOverChanged("workflow-paused")
    await flush()
    expect(out.patches.at(-1)).toMatchObject({ cursor: { sessionId: "workflow-paused" }, payload: { kind: "status.removed" } })
    projection.dispose()
  })
  test("a session the store holds without the runner that would take its kept command shows the command beside its own, until the keeper says it changed", async () => {
    const own = { id: "bash-bg-own", description: "ls", toolUseId: "toolu_own", startedAtMs: 3 }
    const server = { id: "bash-bg-server", description: "bun run dev", toolUseId: "toolu_server", startedAtMs: 7 }
    const handedOver = new Map([["chat-1", [server, own]]])
    const successor = owing(new Set(), handedOver)
    let durableReads = 0
    const read = successor.deps.handedOver.commands
    successor.deps.handedOver.commands = (id) => { durableReads++; return read(id) }
    const s = store({ "chat-1": entry({ runnerState: "idle", activeBackgroundCommands: [own] }) })
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps })
    await flush()

    for (let i = 0; i < 3; i++) expect((await projection.snapshot("chat-1"))?.activeBackgroundCommands).toEqual([own, server])
    expect(durableReads).toBe(0)
    handedOver.delete("chat-1")
    successor.handedOverChanged("chat-1")
    await flush()
    expect(out.patches.at(-1)).toMatchObject({ cursor: { sessionId: "chat-1" }, payload: { kind: "status.updated", status: { activeBackgroundCommands: [own] } } })
    projection.dispose()
  })

  test("a refresh whose reads fail is recorded at WARN, and a later refresh still publishes", async () => {
    spyOn(DebugLog, "isOpen").mockReturnValue(true)
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const server = { id: "bash-bg-server", description: "bun run dev", toolUseId: "toolu_server", startedAtMs: 7 }
    const successor = owing(new Set(), new Map([["workflow-paused", [server]]]))
    let refuse = true
    const s = store({})
    const out = sink()
    const projection = createStatusProjection({ sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...successor.deps, handedOver: {
      ...successor.deps.handedOver,
      commands: async (sessionId) => {
        if (refuse) throw new Error("state read refused")
        return successor.deps.handedOver.commands(sessionId)
      },
    } })
    try {
      successor.handedOverChanged("workflow-paused")
      await flush()
      refuse = false
      successor.handedOverChanged("workflow-paused")
      await flush()

      expect(record.mock.calls.map(([input]) => input).filter((input) => input.type === "log.warn")).toEqual([
        expect.objectContaining({ sessionId: "workflow-paused", payload: expect.objectContaining({ message: "status refresh failed", error: "state read refused" }) }),
      ])
      expect(out.patches.at(-1)).toMatchObject({ cursor: { sessionId: "workflow-paused" }, payload: { kind: "status.updated", status: { activeBackgroundCommands: [server] } } })
    } finally {
      projection.dispose()
      mock.restore()
    }
  })
})
