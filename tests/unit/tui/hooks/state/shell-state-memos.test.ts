import { describe, expect, it } from "bun:test"
import { createRenderEffect, createRoot, createSignal } from "solid-js"
import { createSessionStore } from "../../../../../src/orchestration/session-store/store"
import { EventReaderService } from "../../../../../src/infra/substrate/store/event-store-effect.js"
import type { SessionManager, SessionMetadataChange } from "../../../../../src/orchestration/session/manager"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer"
import type { ChildSessionRow, FrontendEvent, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types"
import { backgroundCursor, type BackgroundPatchPayload, type BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types"
import type { RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types"
import { createShellState } from "../../../../../src/tui/hooks/state/shell-state"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { configView, detailView } from "../../../../helpers/runtime-views.js"
import { catalogRow, snapshotResult } from "../../../../helpers/session-catalog.js"
import { chat, onePlace, PROJECT } from "../../../../helpers/terminal-places.js"
import { rangeOk, textBlock } from "../_output-transcript-cache-fixtures.js"
import {
  attachChat,
  buildShellState,
  createMockChatRunner,
  runtime,
  waitForAssertion,
} from "./shell-state-harness"


describe("Shell state derived memos", () => {
  it("foregroundRevision advances on every foreground write, same value included", () => {
    createRoot((dispose) => {
      try {
        const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
        const { signals } = buildShellState(sessionStore)

        const start = signals.foregroundRevision()
        signals.setForegroundId("a")
        expect(signals.foregroundRevision()).toBe(start + 1)

        signals.setForegroundId("b")
        signals.setForegroundId("a")
        expect(signals.foregroundId()).toBe("a")
        expect(signals.foregroundRevision()).toBe(start + 3)

        signals.setForegroundId("a")
        expect(signals.foregroundRevision()).toBe(start + 4)
      } finally { dispose() }
    })
  })

  it("counts exactly the sessions the Sessions list shows, which leaves out the foreground's empty new chat", async () => {
    await createRoot(async (dispose) => {
      try {
        const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
        const { signals } = buildShellState(sessionStore)
        attachChat(sessionStore, "kept", createMockChatRunner("kept"), "New session")
        attachChat(sessionStore, "prior", createMockChatRunner("prior"), "Prior chat")
        attachChat(sessionStore, "startup", createMockChatRunner("startup"), "New session")
        signals.setForegroundId("startup")
        await waitForAssertion(() => expect(signals.sessionCatalogRows().length).toBe(3))

        // An empty chat that is not in front stays listed and counted.
        expect(signals.sessionCount()).toBe(2)
        expect(signals.listedSessions().map((row) => row.id).toSorted()).toEqual(["kept", "prior"])

        // The foreground chat is listed and counted once it has content.
        sessionStore.updateChatEntry("startup", { outputBlocks: [{ kind: "userMessage", id: "user-1", content: "hello", timestamp: 1, pending: false, injected: false }], visibleMessageCountSuffix: 1 })
        await waitForAssertion(() => expect(signals.sessionCount()).toBe(3))
        expect(signals.listedSessions().map((row) => row.id).toSorted()).toEqual(["kept", "prior", "startup"])

        // A later block of the foreground changes nothing that the list or
        // the inbox shows, so neither runs again.
        let listRuns = 0
        let needsYouRuns = 0
        createRenderEffect(() => { signals.listedSessions(); listRuns += 1 })
        createRenderEffect(() => { signals.needsYou(); needsYouRuns += 1 })
        sessionStore.updateChatEntry("startup", { outputBlocks: [
          { kind: "userMessage", id: "user-1", content: "hello", timestamp: 1, pending: false, injected: false },
          { kind: "userMessage", id: "user-2", content: "again", timestamp: 2, pending: false, injected: false },
        ], visibleMessageCountSuffix: 2 })
        await waitForAssertion(() => expect(signals.outputView("startup")?.blocks.length).toBe(2))
        expect({ listRuns, needsYouRuns }).toEqual({ listRuns: 1, needsYouRuns: 1 })
      } finally {
        dispose()
      }
    })
  })

  it("keeps each chat whose discard waits on the runtime out of the Sessions list until its answer, and drops a confirmed removal before its removal patch", async () => {
    const sequencer = createRuntimeUiPatchSequencer()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const rows = [catalogRow("blank", "New session"), catalogRow("pong", "Pong"), catalogRow("spare", "New session")]
    const query = runtimeQuery({ snapshot: async () => snapshotResult(rows, sequencer.snapshotPosition({ kind: "workspace", domains: ["session"] })) })
    const subscribe = (listener: (event: FrontendEvent) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    await createRoot(async (dispose) => {
      try {
        const { signals, services } = createShellState({
          appService: { query, dispatch: runtimeDispatch({}), subscribe, ...fakeLanes().client },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/workspace", place: onePlace().place, showToast: () => {},
        })
        await waitForAssertion(() => expect(signals.sessionCatalogRows()).toHaveLength(3))
        signals.setForegroundId("pong")
        const listed = () => signals.listedSessions().map((row) => row.id)
        expect(listed()).toEqual(["blank", "pong", "spare"])

        const settleBlank = services.beginDiscard("blank")
        const settleSpare = services.beginDiscard("spare")
        expect(listed()).toEqual(["pong"])
        expect(signals.sessionCount()).toBe(1)
        expect([...signals.pendingDiscards()]).toEqual(["blank", "spare"])

        // Each answer settles only its own chat: a kept chat returns at once.
        settleSpare(false)
        expect(listed()).toEqual(["pong", "spare"])
        expect([...signals.pendingDiscards()]).toEqual(["blank"])

        // The confirming reply can beat the ordered removal patch.
        settleBlank(true)
        expect(signals.sessionCatalogRows().map((row) => row.id)).toEqual(["pong", "spare"])
        expect(listed()).toEqual(["pong", "spare"])
        expect(signals.pendingDiscards().size).toBe(0)

        const publishRemoval = (sessionId: string) => {
          const patch = sequencer.publish({ cursor: { scope: "session", domain: "session", sessionId }, payload: { kind: "session.removed" } })
          for (const listener of listeners) listener({ type: "patch", patch })
        }
        let catalogReads = 0
        createRenderEffect(() => { signals.sessionCatalogRows(); catalogReads++ })
        publishRemoval("blank")
        expect(catalogReads).toBe(1)
        expect(listed()).toEqual(["pong", "spare"])
        expect(signals.sessionCount()).toBe(2)

        // The removal patch can also come first; the answer then finds the row gone.
        const settleSpareAgain = services.beginDiscard("spare")
        publishRemoval("spare")
        expect(signals.sessionCatalogRows().map((row) => row.id)).toEqual(["pong"])
        settleSpareAgain(true)
        expect(listed()).toEqual(["pong"])
        expect(signals.pendingDiscards().size).toBe(0)
      } finally { dispose() }
    })
  })

  it("answers no latest turn times until the unread set's first read answers, then its times", async () => {
    const answer = Promise.withResolvers<void>()
    await createRoot(async (dispose) => {
      try {
        const query = runtimeQuery({
          unreadChatsSnapshot: async () => {
            await answer.promise
            return { stopped: [], unread: [], turns: { chat: 5 }, snapshotPosition: 0 }
          },
        }, async () => { throw new Error("not served") })
        const { signals } = createShellState({
          appService: { query, dispatch: runtimeDispatch({}), subscribe: () => () => {}, ...fakeLanes().client },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/scratch/flywheel-test", place: onePlace().place, showToast: () => {},
        })
        expect(signals.chatTurns()).toBeUndefined()
        answer.resolve()
        await waitForAssertion(() => expect(signals.chatTurns()).toEqual({ chat: 5 }))
      } finally { dispose() }
    })
  })

  it("keeps the last known branch of a directory that a restarted service does not hold yet, marked as updating, and clears a directory without one", async () => {
    const lanes = fakeLanes()
    const answers = [{ "/workspace": { branch: "root" }, "/side": { branch: "side" } }, { "/workspace": { branch: "root" } }, { "/workspace": {}, "/side": { branch: "moved" } }]
    await createRoot(async (dispose) => {
      try {
        const { signals } = createShellState({
          appService: {
            query: runtimeQuery({
              snapshot: async () => snapshotResult([{ ...catalogRow("side", "Side"), executionCwd: "/side" }, { ...catalogRow("root", "Root"), executionCwd: "/workspace" }], 0),
              gitSnapshot: async () => ({ git: { directories: answers.shift() ?? {} }, snapshotPosition: 0 }),
            }, async () => { throw new Error("not served") }),
            dispatch: runtimeDispatch({}), subscribe: () => () => {}, ...lanes.client,
          },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/workspace", place: onePlace().place, showToast: () => {},
        })
        const branches = () => [signals.branch("root"), signals.branch("side")]
        const updating = () => [signals.branchUpdating("root"), signals.branchUpdating("side")]
        await waitForAssertion(() => expect(branches()).toEqual(["root", "side"]))
        expect(updating()).toEqual([false, false])
        lanes.open()
        await waitForAssertion(() => expect(answers).toHaveLength(1))
        await Bun.sleep(1)
        expect(branches()).toEqual(["root", "side"])
        expect(updating()).toEqual([false, true])
        lanes.open()
        await waitForAssertion(() => expect(branches()).toEqual([undefined, "moved"]))
        expect(updating()).toEqual([false, false])
      } finally { dispose() }
    })
  })

  it("names no model for a chat whose roles are not read, and the default only for a chat without an assignment", async () => {
    const rows = [catalogRow("first", "First"), { ...catalogRow("second", "Second"), lifecycleState: "inactive" as const }, { ...catalogRow("bare", "Bare"), lifecycleState: "inactive" as const }]
    const answers = new Map<string, () => void>()
    const roles = (model: string) => ({ assignments: {}, serving: { slot: { kind: "role" as const, roleId: "chat" as const }, selection: { model, effort: "low" } } })
    await createRoot(async (dispose) => {
      try {
        const { signals, services } = createShellState({
          appService: {
            query: runtimeQuery({
              snapshot: async () => ({ ...snapshotResult(rows, 0), chatDefault: { kind: "model", model: "default-m", effort: "medium" } }),
              roleSnapshot: async ({ sessionIds }) => {
                await Promise.all(sessionIds.map((id) => new Promise<void>((resolve) => { answers.set(id, resolve) })))
                return { snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: sessionId === "bare" ? null : roles(`${sessionId}-m`) })) }
              },
            }, async () => { throw new Error("not served") }),
            dispatch: runtimeDispatch({}), subscribe: () => () => {}, ...fakeLanes().client,
          },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/workspace", place: onePlace().place, showToast: () => {},
        })
        await waitForAssertion(() => expect(signals.activeModelLabel()).toBe("default-m medium"))
        for (const [id, label] of [["first", "first-m low"], ["second", "second-m low"], ["bare", "default-m medium"]] as const) {
          signals.setForegroundId(id)
          expect(signals.activeModelLabel()).toBe("…")
          await waitForAssertion(() => expect(answers.has(id)).toBe(true))
          expect(signals.activeModelLabel()).toBe("…")
          answers.get(id)?.()
          await waitForAssertion(() => expect(signals.activeModelLabel()).toBe(label))
        }
        signals.setForegroundId("second")
        expect(signals.activeModelLabel()).toBe("second-m low")
        // A chat that this terminal opened starts on the default, so its label never leaves it.
        services.startKnownEmptyTranscript("opened")
        signals.setForegroundId("opened")
        expect(signals.activeModelLabel()).toBe("default-m medium")
      } finally { dispose() }
    })
  })

  it("updates active foreground roles from the ordered cache", async () => {
    await createRoot(async (dispose) => {
      try {
        const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
        sessionStore.openSessionRuntime({ sessionId: "chat-roles", conversationId: "conversation-roles" })
        sessionStore.attachChatRunner("chat-roles", createMockChatRunner("chat-roles"))
        let model = "gpt-5.5"
        let reads = 0
        const listeners = new Set<(change: SessionMetadataChange) => void>()
        const session = () => ({
          kind: "chat" as const,
          command: "chat" as const,
          conversationId: "conversation-roles",
          label: "Chat roles",
          lifecycleState: "active" as const,
          name: "Chat roles",
          lastUpdated: "2026-06-19T00:00:00.000Z",
          executionCwd: "/scratch/flywheel-test",
          roleAssignments: { defaults: {}, overrides: { chat: { model, effort: "medium" } } },
        })
        const manager: Partial<SessionManager> = {
          read: async (id) => {
            reads++
            return id === "chat-roles" ? session() : null
          },
          listMetadata: async () => ({
            sessions: [{
              id: "chat-roles",
              name: "Chat roles",
              label: "Chat roles",
              lifecycleState: "active",
              kind: "chat",
              command: "chat",
              totalCost: 0,
              totalTokens: 0,
              contextPercent: 0,
              lastUpdated: "2026-06-19T00:00:00.000Z",
              executionCwd: "/scratch/flywheel-test",
              conversationId: "conversation-roles",
            }],
            errors: [],
          }),
          subscribe: (listener) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
        }

        const { signals } = buildShellState(sessionStore, () => 0, manager)
        signals.setForegroundId("chat-roles")
        await waitForAssertion(() => {
          expect(signals.roleView("chat-roles")?.assignments.chat?.model).toBe("gpt-5.5")
        })
        await Bun.sleep(1)

        const readsAfterJoin = reads
        sessionStore.updateChatEntry("chat-roles", { outputBlocks: [{ kind: "text", id: "t1", content: "hello", timestamp: 1 }], visibleMessageCountSuffix: 1 })
        await waitForAssertion(() => {
          expect(signals.outputTranscript().visibleRange()?.blocks).toHaveLength(1)
        })
        expect(reads).toBe(readsAfterJoin)

        model = "gpt-6"
        for (const listener of listeners) listener({ kind: "changed", sessionIds: ["chat-roles"] })
        await waitForAssertion(() => {
          expect(signals.roleView("chat-roles")?.assignments.chat?.model).toBe("gpt-6")
        })
        expect(reads).toBeGreaterThan(readsAfterJoin)

      } finally { dispose() }
    })
  })

  it("outputTranscript reads published live deltas from the live output projector", async () => {
    const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
    attachChat(sessionStore, "chat-live")

    await createRoot(async (dispose) => {
      try {
        const { signals } = buildShellState(sessionStore)
        signals.setForegroundId("chat-live")
        const turns = () => Array.from(signals.outputTranscript().visibleRange()?.blocks ?? [], block => block.kind === "text" ? block.content : undefined)

        sessionStore.updateChatEntry("chat-live", { outputBlocks: [{ kind: "text", id: "t1", content: "turn one", timestamp: 1 }], visibleMessageCountSuffix: 1 })
        await waitForAssertion(() => expect(turns()).toEqual(["turn one"]))

        sessionStore.updateChatEntry("chat-live", { outputBlocks: [
          { kind: "text", id: "t1", content: "turn one", timestamp: 1 },
          { kind: "text", id: "t2", content: "turn two", timestamp: 2 },
        ], visibleMessageCountSuffix: 2 })

        await waitForAssertion(() => {
          expect(turns()).toEqual(["turn one", "turn two"])
        })
      } finally {
        dispose()
      }
    })
  })

  it("sessionRow returns the catalog row, then the held detail row when the catalog lacks it, and undefined otherwise", async () => {
    const listed: SessionCatalogRow = {
      id: "listed", kind: "chat", title: "Listed chat", lifecycleState: "active", notices: [], inputMode: { kind: "chat" },
      lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/scratch/flywheel-test", totalsLoading: true,
    }
    const child: ChildSessionRow = {
      id: "child", kind: "subagent", title: "Child", lifecycleState: "active", notices: [], inputMode: { kind: "message" },
      admittedActions: ["session.send"], parentSessionId: "listed",
      lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/scratch/flywheel-test", totalsLoading: true,
    }
    const sequencer = createRuntimeUiPatchSequencer()
    const query = runtimeQuery({
      snapshot: async () => snapshotResult([listed], sequencer.snapshotPosition({ kind: "workspace", domains: ["session"] })),
      // A child is never listed; only a held detail read knows its row.
      sessionDetailSnapshot: async (request) => ({
        snapshotPosition: sequencer.snapshotPosition({ kind: "workspace", domains: ["session_detail"] }),
        views: request.sessionIds.map((sessionId) => ({ sessionId, view: sessionId === child.id ? detailView(child) : null })),
      }),
    })
    await createRoot(async (dispose) => {
      try {
        const { signals, services } = createShellState({
          appService: { query, dispatch: runtimeDispatch({}), subscribe: () => () => {}, ...fakeLanes().client },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/scratch/project", place: onePlace().place, showToast: () => {},
        })
        await waitForAssertion(() => expect(signals.sessionRow("listed")).toEqual(listed))
        expect(signals.sessionRow("child")).toBeUndefined()

        services.sessionDetails.retain("child")
        await waitForAssertion(() => expect(signals.sessionRow("child")).toEqual(child))
        expect(signals.sessionRow("unknown")).toBeUndefined()
      } finally {
        dispose()
      }
    })
  })

  it("counts the work of every open tab, so a switch shows the counts at once with no read, and a closed tab lets its index go", async () => {
    const work = (id: string, kind: BackgroundWorkRow["kind"], status: BackgroundWorkRow["status"]): BackgroundWorkRow => ({ id, kind, title: id, status, startedAtMs: 0, cardToolUseId: id })
    const indexes = new Map<string, readonly BackgroundWorkRow[]>([["front", [work("agent-f", "subagent", "running")]], ["behind", [work("tool-b", "command", "running")]]])
    const listeners = new Set<(event: FrontendEvent) => void>()
    const positions = new Map<string, number>()
    const patch = (sessionId: string, payload: BackgroundPatchPayload) => {
      const prevPosition = positions.get(sessionId) ?? 1
      positions.set(sessionId, prevPosition + 1)
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: backgroundCursor(sessionId), position: prevPosition + 1, prevPosition, payload } })
    }
    const reads: string[] = []
    const released: string[] = []
    await createRoot(async (dispose) => {
      try {
        const { places, place } = onePlace(chat("front"))
        place.open(chat("front"))
        place.open(chat("behind"))
        const { signals, services } = createShellState({
          appService: {
            query: runtimeQuery({ sessionBackgroundWork: async ({ sessionId }) => { reads.push(sessionId); return { snapshotPosition: 1, rows: indexes.get(sessionId) ?? [] } } }),
            dispatch: runtimeDispatch({ "background.release": async ({ sessionId }) => { released.push(sessionId); return { ok: true } } }),
            subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, ...fakeLanes().client,
          },
          runtimeConfig: { view: () => undefined, settlePublication: async () => false },
          now: () => 0, projectRoot: "/scratch/project", place, showToast: () => {},
        })
        const counts = () => ({ agents: signals.agentsHeader(), commands: signals.runningCommands() })
        await Promise.resolve()
        expect(reads).toEqual([])
        services.startDeferredReadings()
        await waitForAssertion(() => expect(counts()).toEqual({ agents: { working: 1, label: "1 working" }, commands: 0 }))
        let frontChanges = 0
        createRenderEffect(() => { signals.backgroundIndex.state(signals.foregroundId() ?? ""); frontChanges += 1 })
        frontChanges = 0

        // Work ends and starts behind the tab in front.
        patch("behind", { kind: "background.row.updated", row: work("tool-b", "command", "completed") })
        patch("behind", { kind: "background.row.updated", row: work("tool-c", "command", "running") })
        patch("behind", { kind: "background.row.updated", row: work("tool-d", "command", "running") })
        patch("behind", { kind: "background.row.updated", row: work("agent-b", "subagent", "running") })
        patch("behind", { kind: "background.row.updated", row: work("agent-c", "subagent", "running") })
        expect(frontChanges).toBe(0)
        patch("front", { kind: "background.row.updated", row: work("tool-f", "command", "completed") })
        expect(frontChanges).toBe(1)
        signals.setForegroundId("behind")
        expect(counts()).toEqual({ agents: { working: 2, label: "2 working" }, commands: 2 })

        // A chat of another project in front changes nothing of what this project follows.
        places.setFront({ project: "/scratch/other", target: chat("other") })
        patch("front", { kind: "background.row.updated", row: work("agent-f", "subagent", "completed") })
        signals.setForegroundId("front")
        expect(counts()).toEqual({ agents: { working: 0, label: "Agents" }, commands: 0 })
        // The tab in front was read first, and each tab once.
        await Bun.sleep(1)
        expect([reads, released]).toEqual([["front", "behind"], []])

        // A chat whose tab closes while it is in front stays followed until it leaves the front.
        place.close("front")
        await Bun.sleep(1)
        expect([released, counts().agents?.label]).toEqual([[], "Agents"])
        places.setFront({ project: PROJECT, target: chat("behind") })
        await Bun.sleep(1)
        expect([reads, released]).toEqual([["front", "behind"], ["front"]])
        expect(signals.backgroundIndex.state("front")).toEqual({ status: "loading" })
      } finally {
        dispose()
      }
    })
    await Bun.sleep(1)
    expect(released).toEqual(["front", "behind"])
  })

  it("uses display defaults until config loads and returns to them on disposal", () => {
    createRoot((dispose) => {
      try {
        const [view, setView] = createSignal<RuntimeConfigView | undefined>()
        const sessionStore = createSessionStore(runtime, runtime.runSync(EventReaderService))
        const { signals } = buildShellState(sessionStore, () => 0, {}, { view, settlePublication: async () => false })
        // The context gauge waits for the person's threshold, so it has no default.
        const defaults = { showBuild: false, fontTipDismissed: false, showThinking: false, diffColors: "theme" as const, sessionListSide: "right" as const, reduceMotion: false, compactionThreshold: undefined }
        expect({ ...signals.display }).toEqual(defaults)

        const configured = configView({ showBuild: true, fontTipDismissed: true, showThinking: true, diffColors: "standard", sessionListSide: "left", reduceMotion: true, proactiveCompactionThreshold: 150_000 })
        setView(configured)
        expect({ ...signals.display }).toEqual({ showBuild: true, fontTipDismissed: true, showThinking: true, diffColors: "standard", sessionListSide: "left", reduceMotion: true, compactionThreshold: 150_000 })

        setView({ ...configured, status: { kind: "disposed", message: "The configuration owner is disposed." } })
        expect({ ...signals.display }).toEqual(defaults)
      } finally { dispose() }
    })
  })

  it("reads transcripts with thinking text until config says that it is hidden", async () => {
    await createRoot(async (dispose) => {
      try {
        const asked: (boolean | undefined)[] = []
        const query = runtimeQuery({
          outputWindow: async ({ request }) => {
            asked.push(request.range.includeThinkingContent)
            return { range: rangeOk([textBlock("b1", "loaded")], { startBlockIndex: 1, endBlockIndex: 1, hasBefore: true }), totalBlocks: 2, visibleMessageCount: 2, snapshotPosition: 0 }
          },
          outputRange: async ({ request }) => {
            asked.push(request.includeThinkingContent)
            return { ...rangeOk([textBlock("b0", "earlier")]), anchor: request.anchor }
          },
        })
        const [view, setView] = createSignal<RuntimeConfigView | undefined>()
        const { signals } = createShellState({
          appService: { query, dispatch: runtimeDispatch({}), subscribe: () => () => {}, ...fakeLanes().client },
          runtimeConfig: { view, settlePublication: async () => false },
          now: () => 0, projectRoot: "/scratch/project", place: onePlace().place, showToast: () => {},
        })
        // The chat in front reads its tail, then its older page in the background.
        signals.setForegroundId("early")
        await waitForAssertion(() => expect(asked).toEqual([true, true]))

        setView(configView({ showThinking: false }))
        signals.setForegroundId("late")
        await waitForAssertion(() => expect(asked).toEqual([true, true, false, false]))
      } finally { dispose() }
    })
  })
})
