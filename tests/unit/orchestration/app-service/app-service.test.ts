import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import type { FrontendEvent, RuntimeChatDefault } from "../../../../src/protocol/runtime/app-service-types.js"
import { runtimeQueryResultSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { workspaceDomainCursor } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { createFlywheelAppService } from "../../../../src/orchestration/app-service/app-service.js"
import { createFrontendProjection, type FrontendProjection, type SessionChange } from "../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { runRuntimeShutdownBarrier } from "../../../../src/orchestration/app-service/runtime/runtime-shutdown.js"
import { chatEntry, fakeManager, fakeProjections, fakeSessionStore, runtimeSupervisor } from "./app-service-doubles.js"
import { durableRow, durableSessionFromCatalogRow, managerWithSessions } from "./_frontend-projection-fixtures.js"
import type { SessionEntry } from "../../../../src/orchestration/session-store/types.js"
import { FIXTURE_EXECUTION_CWD } from "../../../helpers/directories.js";
const awaitProjectionFlush = (): Promise<void> => Bun.sleep(1)

describe("FlywheelAppService", () => {
  test("an internal bus listener attached before the first client does not disable catalog publication", async () => {
    let sessions = [durableRow("chat-1")]
    const store = fakeSessionStore(new Map<string, SessionEntry>())
    const manager = fakeManager({
      listMetadata: async () => ({ sessions, errors: [] }),
      listForIds: async (ids) => ({ sessions: sessions.filter((session) => ids.includes(session.id)), errors: [] }),
      read: async (id) => durableSessionFromCatalogRow(sessions.find((session) => session.id === id)),
    })
    const projection = createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD, maxSnapshotHz: 1000 })
    const bus = createRuntimeUiBus()
    // Mirror runtime-composition: an internal consumer (the spend-consent
    // notification materializer) subscribes at build time, before any client.
    bus.addListener(() => {})
    const service = createFlywheelAppService({ projection, runtimeSupervisor: runtimeSupervisor(), bus, projectRoot: FIXTURE_EXECUTION_CWD, ...fakeProjections() })
    const events: FrontendEvent[] = []
    const unsubscribe = service.subscribe((event) => { events.push(event) })

    sessions = [...sessions, durableRow("chat-1", { kind: "chat", command: "chat" })]
    manager.emitChange(["chat-1"])
    await Bun.sleep(5)
    await bus.drain()

    const added = events.filter((event) => event.type === "patch" && event.patch.payload.kind === "session.added" && event.patch.cursor.scope === "session" && event.patch.cursor.sessionId === "chat-1")
    expect(added).toHaveLength(1)
    unsubscribe()
  })

  test("catalog snapshots round-trip the default from none to the model in the patch", async () => {
    let chatDefault: RuntimeChatDefault = { kind: "none" }
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      runtimeSupervisor: runtimeSupervisor(),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      chatDefault: () => chatDefault,
    })
    const patches: FrontendEvent[] = []
    service.subscribe((event) => patches.push(event))

    const initial = await service.query({ type: "snapshot" })
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("snapshot"))(initial)).toEqual(initial)
    expect(initial.projectShell).toBe(process.platform === "win32" ? "PowerShell" : "Bash")
    expect(initial.chatDefault).toEqual({ kind: "none" })

    chatDefault = { kind: "model", model: "anthropic/claude-sonnet-4", effort: "high" }
    service.publish({ cursor: workspaceDomainCursor("chat_default"), payload: { kind: "chat_default.changed", chatDefault } })
    const snapshot = await service.query({ type: "snapshot" })
    const decoded = Schema.decodeUnknownSync(runtimeQueryResultSchema("snapshot"))(JSON.parse(JSON.stringify(snapshot)))
    expect("foregroundId" in snapshot).toBe(false)
    expect("activeSessionId" in snapshot).toBe(false)
    expect(snapshot.rows).toHaveLength(1)
    expect(snapshot.rows[0]?.title).toBe("Chat title")
    expect("outputBlocks" in snapshot.rows[0]!).toBe(false)

    expect(decoded).toEqual(snapshot)
    expect(snapshot.chatDefault).toEqual(chatDefault)
    expect(patches).toContainEqual(expect.objectContaining({
      type: "patch",
      patch: expect.objectContaining({ payload: { kind: "chat_default.changed", chatDefault } }),
    }))
  })

  test("budgetSnapshot keeps the durable budget and sessionDetail uses the whole latest live status", async () => {
    const store = fakeSessionStore(new Map());
    const manager = fakeManager();
    const projections = fakeProjections();
    const budget = { totalsLoading: false as const, tokens: 250, cost: 12, billedCost: 5, priceUnavailable: true, contextPercent: 40, contextPromptTokens: 2_000 };
    let historyRead = false
    let live = false
    const latestStatus = {
      activity: "generating" as const, activityStartedAt: 2000, settledOutputPosition: null, connectionState: "connected" as const,
      activeSubagentCount: 0, activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false,
      startedAt: 0, streamingStartedAt: 2000, accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
    }
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      runtimeSupervisor: runtimeSupervisor(),
      bus: createRuntimeUiBus(),
      ...projections,
      statusProjection: { ...projections.statusProjection, snapshot: async () => {
        if (!live) return null
        expect(historyRead).toBe(true)
        return latestStatus
      } },
      historyProjection: {
        ...projections.historyProjection,
        sessionDetail: async (sessionId) => {
          historyRead = true
          return ({
          view: {
            source: "durable",
            id: sessionId,
            kind: "chat",
            conversationId: "conv-old",
            row: {
              id: sessionId,
              kind: "chat",
              title: "Old chat",
              lifecycleState: "inactive",
              notices: [],
              inputMode: { kind: "chat" },
              lastUpdated: "2026-01-01T00:00:00.000Z",
              executionCwd: FIXTURE_EXECUTION_CWD,
              totalsLoading: true,
            },
            status: {
              activity: "thinking",
              settledOutputPosition: null,
              activityStartedAt: 1000,
              connectionState: "connected",
              activeSubagentCount: 0,
              activeBackgroundCommands: [],
              activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [],
              waitingOnBackgroundWork: false,
              startedAt: 0,
              streamingStartedAt: null,
              accumulatedActiveMs: 0,
              compactionStartedAt: null,
              replyWaits: [],
            },
            budget,
          },
        })
        },
      },
    });

    await expect(service.query({ type: "budgetSnapshot", sessionIds: ["old-chat"] })).resolves.toEqual({
      views: [{ sessionId: "old-chat", view: budget }],
      snapshotPosition: 0,
    });
    expect((await service.query({ type: "sessionDetail", sessionId: "old-chat" })).view?.status).toMatchObject({ activity: "thinking", activityStartedAt: 1000 })
    historyRead = false
    live = true
    expect((await service.query({ type: "sessionDetail", sessionId: "old-chat" })).view?.status).toEqual(latestStatus)
  });

  test("subscribe captures an immediate live-to-durable transition and stops after unsubscribe", async () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
    })
    const events: FrontendEvent[] = []

    const unsubscribe = service.subscribe((event) => { events.push(event) })
    await store.remove("chat-1")
    await awaitProjectionFlush()
    unsubscribe()
    service.publish({ cursor: workspaceDomainCursor("chat_default"), payload: { kind: "chat_default.changed", chatDefault: { kind: "none" } } })

    expect(events.map((e) => e.type)).toEqual(["patch"])
    // The durable metadata row outlives the live entry, so losing the store
    // entry is a live-to-durable transition, not a catalog removal.
    const transition = events[0]
    if (transition?.type !== "patch") throw new Error("expected a patch event")
    expect(transition.patch.cursor).toEqual({ scope: "session", domain: "session", sessionId: "chat-1" })
    expect(transition.patch.payload).toEqual({ kind: "session.updated", row: expect.objectContaining({ id: "chat-1", lifecycleState: "inactive" }) })
    expect(transition.patch.position).toBeGreaterThan(transition.patch.prevPosition)
  })

  test("catalog subscription remains owned until shutdown after the last client detaches", async () => {
    const store = fakeSessionStore(new Map())
    const manager = managerWithSessions([durableRow("cold")])
    const baseProjection = createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD })
    let acquisitions = 0
    let releases = 0
    let publishChanges: ((changes: readonly SessionChange[]) => void) | undefined
    const projection: FrontendProjection = {
      ...baseProjection,
      subscribe: (listener) => {
        acquisitions += 1
        publishChanges = listener
        return () => { releases += 1 }
      },
    }
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection,
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
    })

    const warm = service.dispatch({ type: "background.warm" })
    const detach = service.subscribe(() => {})
    detach()
    detach()
    const initial = (await baseProjection.snapshot()).rows[0]
    if (!initial) throw new Error("expected initial catalog row")
    publishChanges?.([{
      kind: "updated",
      row: {
        ...initial, totalsLoading: false, totalCost: 1.5, totalBilledCost: 1.5,
        priceUnavailable: false, totalTokens: 42, contextPercent: 0, contextPromptTokens: 0,
        durationMs: 250, diffStats: { added: 3, modified: 1, removed: 2 },
      },
    }])
    const detachAgain = service.subscribe(() => {})
    await warm
    detachAgain()

    expect(acquisitions).toBe(1)
    expect(releases).toBe(0)
    // The projection still loads the session's totals; the runtime keeps
    // the ones it published rather than a loading row (PI-INTERACTION-006).
    const snapshot = await service.query({ type: "snapshot" })
    expect(snapshot).toEqual(expect.objectContaining({
      rows: [expect.objectContaining({ id: "cold", totalsLoading: false, totalCost: 1.5, totalTokens: 42, durationMs: 250, diffStats: { added: 3, modified: 1, removed: 2 } })],
    }))
    await runRuntimeShutdownBarrier(service.shutdown)
    expect(releases).toBe(1)
  })

  test("telemetry and repeated snapshots leave the catalog cursor unchanged until a rename publishes one update", async () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
    })
    const events: FrontendEvent[] = []
    service.subscribe((event) => { events.push(event) })
    const first = await service.query({ type: "snapshot" })

    // streamingToolText is not part of the catalog row; mutating it must
    // not mint a session patch.
    store.updateChatEntry("chat-1", { streamingToolText: { "tool-1": { content: "partial" } } })
    await awaitProjectionFlush()

    expect(events.filter((e) => e.type === "patch")).toEqual([])
    const second = await service.query({ type: "snapshot" })
    expect(typeof first.snapshotPosition).toBe("number")
    // No session publish between the two reads: the session domain snapshot is a
    // high-water mark, so a second consumer (a pane, diagnostic, retry) gets the
    // same baseline and the first consumer's cursor chain stays valid.
    expect(second.snapshotPosition).toBe(first.snapshotPosition)

    // A session change broadcasts a session patch, advancing the domain; the next
    // snapshot then re-mints past it.
    store.updateChatEntry("chat-1", { description: "Renamed" })
    await awaitProjectionFlush()

    const patches = events.filter((e) => e.type === "patch")
    expect(patches).toHaveLength(1)
    if (patches[0]?.type !== "patch") throw new Error("expected a patch event")
    expect(patches[0].patch.payload).toEqual({ kind: "session.updated", row: expect.objectContaining({ id: "chat-1", title: "Renamed" }) })
    expect((await service.query({ type: "snapshot" })).snapshotPosition).toBeGreaterThan(first.snapshotPosition)
  })

  test("successive output patches chain their cursor positions", () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
    })

    const first = service.publish({ cursor: { scope: "session", domain: "output", sessionId: "chat-1" }, payload: { kind: "output.delta", delta: { visibleMessageCount: 0, blocks: [] } } })
    const second = service.publish({ cursor: { scope: "session", domain: "output", sessionId: "chat-1" }, payload: { kind: "output.delta", delta: { visibleMessageCount: 0, blocks: [] } } })

    expect(first.cursor).toEqual({ scope: "session", domain: "output", sessionId: "chat-1" })
    expect(typeof first.position).toBe("number")
    expect(typeof first.prevPosition).toBe("number")
    expect(second.prevPosition).toBe(first.position)
    expect(second.position).toBeGreaterThan(first.position)
  })

  test("chat.open returns the created session id and delegates through the runtime supervisor", async () => {
    const store = fakeSessionStore(new Map())
    const manager = fakeManager()
    let opened = 0
    const sent: string[] = []
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor({
        openSessionRuntime: async () => {
          opened += 1
          return "chat-opened"
        },
        sendChat: async (sessionId, input) => {
          sent.push(`${sessionId}:${typeof input === "string" ? input : input.text}`)
          return { ok: true }
        },
      }),
    })

    await expect(service.dispatch({ type: "chat.open", initialMessage: "hi" })).resolves.toEqual({ ok: true, sessionId: "chat-opened" })
    expect(opened).toBe(1)
    expect(sent).toEqual(["chat-opened:hi"])
  })

  test("session.reorder delegates through the runtime supervisor", async () => {
    const store = fakeSessionStore(new Map([[
      "chat-1",
      chatEntry(),
    ]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const calls: Array<{ sessionId: string; beforeSessionId: string | null }> = []
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor({
        reorderSession: (sessionId, beforeSessionId) => {
          calls.push({ sessionId, beforeSessionId })
          return true
        },
      }),
    })

    await expect(service.dispatch({ type: "session.reorder", sessionId: "chat-1", beforeSessionId: null })).resolves.toEqual({ ok: true, sessionId: "chat-1", sessionCatalogRow: expect.objectContaining({ id: "chat-1", kind: "chat", title: "Chat title" }) })
    expect(calls).toEqual([{ sessionId: "chat-1", beforeSessionId: null }])
  })

  test("an answer that carries the session's row keeps what the action said", async () => {
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: fakeSessionStore(new Map([["chat-1", chatEntry()]])), manager: managerWithSessions([durableRow("chat-1")]), projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor({
        resumeChat: async () => ({ ok: true, nothingToResume: true }),
        sendChat: async () => ({ ok: true, confirmedSubmissionIds: ["submission-1"] }),
      }),
    })
    const sessionCatalogRow = expect.objectContaining({ id: "chat-1" })

    await expect(service.dispatch({ type: "chat.resume", sessionId: "chat-1" })).resolves.toEqual({ ok: true, sessionId: "chat-1", nothingToResume: true, sessionCatalogRow })
    await expect(service.dispatch({ type: "session.send", sessionId: "chat-1", input: "hi" })).resolves.toEqual({ ok: true, sessionId: "chat-1", confirmedSubmissionIds: ["submission-1"], inTranscript: true, sessionCatalogRow })
  })

  test("auth.refresh republishes the profile that changed", async () => {
    const store = fakeSessionStore(new Map())
    const manager = fakeManager()
    const refreshedProfiles: Array<string | undefined> = []
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
      authProfileSelection: {
        previewDelete: async (id) => ({ kind: "fresh-default", source: { id, displayName: "Work" } }),
        refresh: async () => {},
        settle: async (profileId) => { refreshedProfiles.push(profileId) },
        mutate: async () => { throw new Error("not used") },
      },
    })

    await expect(service.dispatch({ type: "auth.refresh", profileId: "work", operationId: "test-refresh" })).resolves.toEqual({ ok: true })
    expect(refreshedProfiles).toEqual(["work"])
    expect(await service.query({ type: "authProfileDeletionPreview", id: "work" })).toEqual({ kind: "fresh-default", source: { id: "work", displayName: "Work" } })
  })

})
