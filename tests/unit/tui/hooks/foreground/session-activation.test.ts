import { describe, expect, it, mock } from "bun:test"
import type { ChildSessionRow, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeSessionDetailView } from "../../../../../src/protocol/session/session-detail-protocol-types.js"
import { createLinkNavigator, createSessionActivator, createSessionActivatorById } from "../../../../../src/tui/hooks/foreground/session-activation.js"
import { RuntimeCallTimeout } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { createOverlayLayers } from "../../../../../src/tui/components/modal-stack.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { runtimeDispatch, runtimeQuery, type DispatchAnswer } from "../../../../helpers/runtime-dispatch.js"

function sessionClient(discard: DispatchAnswer<"session.discard_transient">) {
  return { dispatch: runtimeDispatch({ "session.discard_transient": discard }) }
}

const noDiscards = (): ReadonlySet<string> => new Set()
const settleNothing = () => () => {}

function session(id: string, kind: "chat"): SessionCatalogRow {
  const common = {
    id,
    title: id,
    shortTitle: id,
    executionCwd: "/scratch/flywheel-test",
    lifecycleState: "inactive" as const,
    activity: "idle" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUpdated: "2026-01-01T00:00:00.000Z",
    notices: [],
    totalsLoading: true as const,
  }
  return { ...common, kind, inputMode: { kind: "chat" } }
}

describe("session selection", () => {
  it("selects a durable catalog row from a pending foreground without dispatching cleanup for the local key", async () => {
    let foregroundId: string | undefined
    const dispatch = mock(async () => ({ ok: true as const }))
    const transientLookup = mock(() => true)
    const activate = createSessionActivator({
      signals: { foregroundId: () => foregroundId, setForegroundId: (id) => { foregroundId = id }, pendingDiscards: noDiscards },
      draftCache: { hasDraft: () => true }, appService: sessionClient(dispatch),
      openSessionTab: () => {}, closeSessionTab: () => {}, isTransientSessionTab: transientLookup, showToast: () => {}, beginDiscard: settleNothing
    })
    await activate(session("durable", "chat"))
    expect(foregroundId).toBe("durable")
    expect(transientLookup).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("clears both overlays before opening a cold chat and keeps the previous nontransient tab", async () => {
    const overlay = createOverlayLayers()
    overlay.viewer.push("viewer")
    overlay.dialog.push("dialog")
    const order: string[] = []
    const dispatch = mock(async () => ({ ok: true as const }))
    const activate = createSessionActivator({
      signals: { foregroundId: () => "current", setForegroundId: (id) => { order.push(`foreground:${id}`) }, pendingDiscards: noDiscards },
      draftCache: createDraftCache(),
      appService: sessionClient(dispatch),
      openSessionTab: (id) => {
        expect(overlay.dialog.stack).toHaveLength(0)
        expect(overlay.viewer.stack).toHaveLength(0)
        order.push(`tab:${id}`)
      },
      closeSessionTab: () => {},
      isTransientSessionTab: () => false,
      showToast: () => {},
      beginDiscard: settleNothing,
      dismissModalStack: overlay.clear,
    })

    expect(await activate(session("cold", "chat"))).toEqual({ ok: true })
    expect(order).toEqual(["tab:cold", "foreground:cold"])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("discards an empty New Chat only when leaving it, not when reselecting it", async () => {
    let foregroundId: string | undefined = "new"
    const order: string[] = []
    const dispatch = mock(async () => ({ ok: true as const, sessionRemoved: true }))
    const closeSessionTab = mock(() => {})
    const activate = createSessionActivator({
      signals: {
        foregroundId: () => foregroundId,
        setForegroundId: (id) => { foregroundId = id; order.push(`foreground:${id}`) },
        pendingDiscards: noDiscards,
      },
      draftCache: createDraftCache(),
      appService: sessionClient(dispatch),
      openSessionTab: mock(() => {}),
      closeSessionTab,
      isTransientSessionTab: (id) => id === "new",
      showToast: mock(() => {}),
      beginDiscard: (id) => { order.push(`begin:${id}`); return (removed) => { order.push(`settle:${id}:${removed}`) } },
    })

    await activate(session("new", "chat"))
    expect(dispatch).not.toHaveBeenCalled()
    expect(closeSessionTab).not.toHaveBeenCalled()

    expect(await activate(session("existing", "chat"))).toEqual({ ok: true })
    expect(dispatch).toHaveBeenCalledWith({ type: "session.discard_transient", sessionId: "new" })
    expect(closeSessionTab).toHaveBeenCalledWith("new")
    expect(foregroundId).toBe("existing")
    // The composer saves the left chat's draft on the focus change, so the
    // discard decides only after the foreground moved.
    expect(order).toEqual(["foreground:new", "foreground:existing", "begin:new", "settle:new:true"])
  })

  it("preserves an empty New Chat tab with a draft", async () => {
    let foregroundId: string | undefined = "new"
    const dispatch = mock(async () => ({ ok: true as const, sessionRemoved: true }))
    const closeSessionTab = mock(() => {})
    const draftCache = createDraftCache()
    draftCache.set("new", { text: "unsent", pastes: [], attachments: [] })
    const activate = createSessionActivator({
      signals: {
        foregroundId: () => foregroundId,
        setForegroundId: (id) => { foregroundId = id },
        pendingDiscards: noDiscards,
      },
      draftCache,
      appService: sessionClient(dispatch),
      openSessionTab: mock(() => {}),
      closeSessionTab,
      isTransientSessionTab: (id) => id === "new",
      showToast: mock(() => {}),
      beginDiscard: settleNothing,
    })

    await activate(session("existing", "chat"))

    expect(dispatch).not.toHaveBeenCalled()
    expect(closeSessionTab).not.toHaveBeenCalled()
  })

  it("preserves the empty New Chat tab when the runtime refuses removal", async () => {
    let foregroundId: string | undefined = "new"
    const dispatch = mock(async () => ({ ok: true as const, sessionRemoved: false }))
    const closeSessionTab = mock(() => {})
    const activate = createSessionActivator({
      signals: {
        foregroundId: () => foregroundId,
        setForegroundId: (id) => { foregroundId = id },
        pendingDiscards: noDiscards,
      },
      draftCache: { hasDraft: () => false },
      appService: sessionClient(dispatch),
      openSessionTab: mock(() => {}),
      closeSessionTab,
      isTransientSessionTab: () => true,
      showToast: mock(() => {}),
      beginDiscard: settleNothing,
    })

    await activate(session("existing", "chat"))

    expect(dispatch).toHaveBeenCalledWith({ type: "session.discard_transient", sessionId: "new" })
    expect(closeSessionTab).not.toHaveBeenCalled()
  })

  it("refuses a chat whose discard waits on the runtime, by row or by id, without opening, focusing, or reading it", async () => {
    let foregroundId: string | undefined = "pong"
    const dispatch = mock(async () => ({ ok: true as const, sessionRemoved: true }))
    const openSessionTab = mock(() => {})
    const dismissModalStack = mock(() => {})
    const activate = createSessionActivator({
      signals: { foregroundId: () => foregroundId, setForegroundId: (id) => { foregroundId = id }, pendingDiscards: () => new Set(["blank"]) },
      draftCache: createDraftCache(), appService: sessionClient(dispatch),
      openSessionTab, closeSessionTab: () => {}, isTransientSessionTab: () => true, showToast: () => {}, beginDiscard: settleNothing, dismissModalStack,
    })
    const blank = session("blank", "chat")
    expect(await activate(blank)).toEqual({ ok: false })

    const queried: string[] = []
    const showToast = mock(() => {})
    const activateById = createSessionActivatorById({
      rows: () => [blank, session("pong", "chat")],
      appService: { query: runtimeQuery({ sessionDetail: async (request) => { queried.push(request.sessionId); return { view: null } } }) },
      activateSession: activate, openChild: () => {}, seedSessionCatalogRow: () => {}, showToast,
    })
    await activateById("blank")

    expect(foregroundId).toBe("pong")
    expect(openSessionTab).not.toHaveBeenCalled()
    expect(dismissModalStack).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(queried).toEqual([])
    expect(showToast).not.toHaveBeenCalled()
  })
})

describe("session activation by id", () => {
  const status: RuntimeSessionDetailView["status"] = {
    activity: "idle", activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0,
    activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false,
    startedAt: 0, streamingStartedAt: null, accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
  }
  const childRow: ChildSessionRow = {
    id: "child", kind: "subagent", title: "Child", lifecycleState: "active", notices: [], inputMode: { kind: "message" },
    admittedActions: ["session.send", "subagent.interrupt", "background.terminate", "session.delete"], parentSessionId: "parent",
    lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/scratch/flywheel-test", totalsLoading: true,
  }
  function detailClient(views: { readonly [sessionId: string]: RuntimeSessionDetailView | null }) {
    const queried: string[] = []
    const query = runtimeQuery({
      sessionDetail: async (request) => {
        queried.push(request.sessionId)
        return { view: views[request.sessionId] ?? null }
      },
    })
    return { query, queried }
  }
  function activator(views: { readonly [sessionId: string]: RuntimeSessionDetailView | null }, rows: readonly SessionCatalogRow[] = []) {
    const client = detailClient(views)
    const activateSession = mock(async (_session: SessionCatalogRow) => ({ ok: true as const }))
    const openChild = mock((_child: { readonly id: string; readonly kind: "chat" | "subagent" | "workflow-agent" }) => {})
    const seedSessionCatalogRow = mock((_row: SessionCatalogRow) => {})
    const showToast = mock((_toast: { message: string; variant: "info" | "warning" | "error" | "success" }) => {})
    const activate = createSessionActivatorById({ rows: () => rows, appService: client, activateSession, openChild, seedSessionCatalogRow, showToast })
    return { activate, activateSession, openChild, seedSessionCatalogRow, showToast, queried: client.queried }
  }

  it("activates a listed session from its catalog row without a detail read", async () => {
    const listed = session("listed", "chat")
    const a = activator({}, [listed])
    await a.activate("listed")
    expect(a.activateSession).toHaveBeenCalledWith(listed)
    expect(a.queried).toEqual([])
  })

  it("activates a listed session whose row has not reached this window from the row its detail carries", async () => {
    const late = session("late", "chat")
    const a = activator({ late: { source: "durable", id: "late", kind: "chat", conversationId: "conv", budget: null, row: late, status } })
    await a.activate("late")
    expect(a.seedSessionCatalogRow).toHaveBeenCalledWith(late)
    expect(a.activateSession).toHaveBeenCalledWith(late)
  })

  it("resolves a workflow member and its subagent into root-to-leaf viewers without child catalog rows", async () => {
    const parent = session("parent", "chat")
    const a = activator({
      workflow: {
        source: "durable", id: "workflow", kind: "workflow-agent", conversationId: "member-conv", budget: null, status,
        row: { ...childRow, id: "workflow", kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "attempt-1" }, inputMode: { kind: "message" }, admittedActions: ["session.delete"] },
      },
      child: { source: "durable", id: "child", kind: "subagent", conversationId: "conv", budget: null, status, row: { ...childRow, parentSessionId: "workflow" } },
    }, [parent])
    await a.activate("child")
    expect(a.queried).toEqual(["child", "workflow"])
    expect(a.activateSession).toHaveBeenCalledWith(parent)
    expect(a.openChild.mock.calls).toEqual([[{ id: "workflow", kind: "workflow-agent" }], [{ id: "child", kind: "subagent" }]])
    expect(a.seedSessionCatalogRow).not.toHaveBeenCalled()
    expect(a.showToast).not.toHaveBeenCalled()
  })

  it("reports only a session the runtime no longer has", async () => {
    const a = activator({ gone: null })
    await a.activate("gone")
    expect(a.showToast).toHaveBeenCalledWith({ message: "Session gone no longer exists", variant: "error" })
    expect(a.activateSession).not.toHaveBeenCalled()
    expect(a.openChild).not.toHaveBeenCalled()
  })
})

describe("link navigation", () => {
  type Toast = { message: string; variant: "info" | "warning" | "error" | "success" }
  /** Follows one link and waits past the turn in which a rejection nobody
   *  handled would fail this test. */
  async function follow(navigate: (uri: string) => void, uri: string): Promise<void> {
    navigate(uri)
    await Bun.sleep(1)
  }

  it("reports a session link whose detail read times out instead of leaving the rejection unhandled", async () => {
    const timeout = RuntimeCallTimeout.forDeadline(5_000)
    const activateById = createSessionActivatorById({
      rows: () => [],
      appService: { query: () => Promise.reject(timeout) },
      activateSession: mock(async () => ({ ok: true as const })),
      openChild: () => {},
      seedSessionCatalogRow: () => {},
      showToast: () => {},
    })
    const toasts: Toast[] = []
    const navigate = createLinkNavigator({ openSession: activateById, openModuleUri: async () => false, showToast: (toast) => { toasts.push(toast) } })

    await follow(navigate, "flywheel://session/child")
    expect(toasts).toEqual([{ message: `Open failed for child: ${timeout.message}`, variant: "error" }])
  })

  it("reports a module link whose open fails instead of leaving the rejection unhandled", async () => {
    const toasts: Toast[] = []
    const navigate = createLinkNavigator({
      openSession: async () => {},
      openModuleUri: () => Promise.reject(new Error("workflow read failed")),
      showToast: (toast) => { toasts.push(toast) },
    })
    const uri = "flywheel://workflow/run"

    await follow(navigate, uri)
    expect(toasts).toEqual([{ message: `Open failed for ${uri}: workflow read failed`, variant: "error" }])
  })
})
