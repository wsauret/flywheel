import { describe, expect, it, mock } from "bun:test"
import type { ChildSessionRow, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeSessionDetailView } from "../../../../../src/protocol/session/session-detail-protocol-types.js"
import { createLinkNavigator, createSessionActivator, createSessionActivatorById } from "../../../../../src/tui/hooks/foreground/session-activation.js"
import { RuntimeCallTimeout } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { createChildViewerOpener } from "../../../../../src/tui/child-viewer/create-child-viewer-opener.js"
import { createOverlayLayers } from "../../../../../src/tui/components/modal-stack.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { runtimeDispatch, runtimeQuery, type DispatchAnswer } from "../../../../helpers/runtime-dispatch.js"
import { openerViewerProps, viewerComposer } from "../../child-viewer/_child-session-viewer-fixtures.js"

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
      activateSession: activate, chatInFront: () => foregroundId, openChild: async () => {}, seedSessionCatalogRow: () => {}, showToast,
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
const childDetail: RuntimeSessionDetailView = { source: "durable", id: "child", kind: "subagent", conversationId: "conv", budget: null, status, row: childRow }

describe("session activation by id", () => {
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
    const openChild = mock(async (_child: { readonly id: string; readonly kind: "chat" | "subagent" | "workflow-agent" }) => {})
    const seedSessionCatalogRow = mock((_row: SessionCatalogRow) => {})
    const showToast = mock((_toast: { message: string; variant: "info" | "warning" | "error" | "success" }) => {})
    const activate = createSessionActivatorById({ rows: () => rows, appService: client, activateSession, chatInFront: () => activateSession.mock.lastCall?.[0].id, openChild, seedSessionCatalogRow, showToast })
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

  it.each([
    ["opens each viewer of a nested child after the one under it, however long that one reads", "parent", ["member", "child"]],
    ["opens no further viewer once the person went to another chat", "other", ["member"]],
  ])("%s", async (_name, frontAfterRead, expected) => {
    const opened: string[] = []
    let front = "parent"
    const activate = createSessionActivatorById({
      rows: () => [session("parent", "chat")],
      appService: detailClient({
        member: {
          source: "durable", id: "member", kind: "workflow-agent", conversationId: "member-conv", budget: null, status,
          row: { ...childRow, id: "member", kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "attempt-1" }, admittedActions: ["session.delete"] },
        },
        child: { ...childDetail, kind: "subagent", row: { ...childRow, parentSessionId: "member" } },
      }),
      activateSession: async () => ({ ok: true as const }), chatInFront: () => front,
      // A workflow agent's view reads its workflow before it opens.
      openChild: async ({ id }) => { if (id === "member") { await Bun.sleep(1); front = frontAfterRead }; opened.push(id) },
      seedSessionCatalogRow: () => {}, showToast: () => {},
    })
    await activate("child")
    await Bun.sleep(5)
    expect(opened).toEqual(expected)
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

  /** A terminal with the source chat and its fork, whose card names a child of the source. */
  function terminal() {
    const overlay = createOverlayLayers()
    const tabs = ["fork"]
    const toasts: Toast[] = []
    let foreground: string | undefined = "fork"
    const chats = [session("parent", "chat"), session("fork", "chat")]
    const rows = () => chats
    const appService = {
      ...sessionClient(async () => ({ ok: true as const })),
      query: runtimeQuery({ sessionDetail: async ({ sessionId }) => ({ view: sessionId === "child" ? childDetail : null }) }),
    }
    const showToast = (toast: Toast) => { toasts.push(toast) }
    const { openChild, placeInFront } = createChildViewerOpener({
      viewerLayer: overlay.viewer, showToast, openModuleSession: async () => false, chatInFront: () => foreground,
      dispatchCommand: async () => false, composer: viewerComposer(), viewer: () => openerViewerProps(),
    })
    const goTo = createSessionActivatorById({
      rows, appService, openChild, chatInFront: () => foreground, showToast, seedSessionCatalogRow: () => {},
      activateSession: createSessionActivator({
        signals: { foregroundId: () => foreground, setForegroundId: (id) => { foreground = id }, pendingDiscards: noDiscards },
        draftCache: createDraftCache(), appService, openSessionTab: (id) => { if (!tabs.includes(id)) tabs.push(id) }, closeSessionTab: () => {},
        isTransientSessionTab: () => false, beginDiscard: settleNothing, showToast, dismissModalStack: overlay.clear,
      }),
    })
    const navigate = createLinkNavigator({ rows, appService, openChild, placeInFront, openSession: goTo, openModuleUri: async () => false, showToast })
    return {
      goTo, navigate, tabs, toasts, close: () => overlay.viewer.pop(),
      place: () => ({ foreground, views: overlay.viewer.stack.map(({ route }) => typeof route === "object" && route.kind === "child" ? route.sessionId : route) }),
    }
  }

  it("follows a forked chat's link to its source's child over the fork, which stays in front", async () => {
    const shown = terminal()
    await follow(shown.navigate, "flywheel://session/child")
    expect(shown.place()).toEqual({ foreground: "fork", views: ["child"] })
    expect(shown.tabs).toEqual(["fork"])
    shown.close()
    expect(shown.place()).toEqual({ foreground: "fork", views: [] })
  })

  it("opens a followed child once, and only while the view that the person followed it from is in front", async () => {
    const twice = terminal()
    twice.navigate("flywheel://session/child")
    await follow(twice.navigate, "flywheel://session/child")
    expect(twice.place()).toEqual({ foreground: "fork", views: ["child"] })

    const left = terminal()
    left.navigate("flywheel://session/child")
    await left.goTo("parent")
    await Bun.sleep(1)
    expect(left.place()).toEqual({ foreground: "parent", views: [] })
  })

  it("goes to a child named by its id over the chat that started it, and to a chat that a link names", async () => {
    const shown = terminal()
    await shown.goTo("child")
    expect(shown.place()).toEqual({ foreground: "parent", views: ["child"] })
    await follow(shown.navigate, "flywheel://session/fork")
    expect(shown.place()).toEqual({ foreground: "fork", views: [] })
    await follow(shown.navigate, "flywheel://session/gone")
    expect(shown.toasts).toEqual([{ message: "Session gone no longer exists", variant: "error" }])
    expect(shown.place()).toEqual({ foreground: "fork", views: [] })
  })

  it("reports a session link whose detail read times out instead of leaving the rejection unhandled", async () => {
    const timeout = RuntimeCallTimeout.forDeadline(5_000)
    const appService = { query: () => Promise.reject(timeout) }
    const activateById = createSessionActivatorById({
      rows: () => [],
      appService,
      activateSession: mock(async () => ({ ok: true as const })),
      chatInFront: () => undefined,
      openChild: async () => {},
      seedSessionCatalogRow: () => {},
      showToast: () => {},
    })
    const toasts: Toast[] = []
    const navigate = createLinkNavigator({ rows: () => [], appService, openChild: async () => {}, placeInFront: () => () => true, openSession: activateById, openModuleUri: async () => false, showToast: (toast) => { toasts.push(toast) } })

    await follow(navigate, "flywheel://session/child")
    expect(toasts).toEqual([{ message: `Open failed for child: ${timeout.message}`, variant: "error" }])
  })

  it("reports a module link whose open fails instead of leaving the rejection unhandled", async () => {
    const toasts: Toast[] = []
    const navigate = createLinkNavigator({
      rows: () => [], appService: { query: () => Promise.reject(new Error("unexpected query")) }, openChild: async () => {}, placeInFront: () => () => true, openSession: async () => {},
      openModuleUri: () => Promise.reject(new Error("workflow read failed")),
      showToast: (toast) => { toasts.push(toast) },
    })
    const uri = "flywheel://workflow/run"

    await follow(navigate, uri)
    expect(toasts).toEqual([{ message: `Open failed for ${uri}: workflow read failed`, variant: "error" }])
  })
})
