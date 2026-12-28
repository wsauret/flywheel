import { describe, expect, it, mock } from "bun:test"
import type { ChildSessionRow, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeSessionDetailView } from "../../../../../src/protocol/session/session-detail-protocol-types.js"
import { createLinkNavigator, createSessionActivator, createSessionActivatorById } from "../../../../../src/tui/hooks/foreground/session-activation.js"
import { RuntimeCallTimeout } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { createChildViewerOpener } from "../../../../../src/tui/child-viewer/create-child-viewer-opener.js"
import { createOverlayLayers } from "../../../../../src/tui/components/modal-stack.js"
import { discardIfTransientForeground } from "../../../../../src/tui/hooks/foreground/background-foreground.js"
import { targetId, type ForegroundTarget, type PlacedTarget } from "../../../../../src/tui/terminal/terminal-places.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { runtimeDispatch, runtimeQuery, type DispatchAnswer } from "../../../../helpers/runtime-dispatch.js"
import { chat, frontMoves, onePlace, placed, PROJECT } from "../../../../helpers/terminal-places.js"
import { openerViewerProps, viewerComposer } from "../../child-viewer/_child-session-viewer-fixtures.js"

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

/** An activator over the terminal's tab list with `current` in front, and
 *  the discard that a retired chat of either project goes through. */
function selection(options: {
  readonly current?: ForegroundTarget
  readonly project?: string
  readonly discard?: DispatchAnswer<"session.discard_transient">
  readonly isTransient?: (sessionId: string) => boolean
  readonly dismissModalStack?: () => void
  readonly pendingDiscards?: ReadonlySet<string>
}) {
  const order: string[] = []
  const dispatch = mock(options.discard ?? (async () => ({ ok: true as const, sessionRemoved: true })))
  const draftCache = createDraftCache()
  const { places } = onePlace(options.current, options.project)
  const place = places.placeOf(PROJECT)
  const isTransient = mock((left: PlacedTarget) => options.isTransient?.(targetId(left.target)) ?? false)
  const closed: string[] = []
  const activate = createSessionActivator({
    project: PROJECT,
    signals: { setForegroundId: (id) => { order.push(`foreground:${id}`); if (id !== undefined) place.setTarget(chat(id)) }, pendingDiscards: () => options.pendingDiscards ?? new Set() },
    front: frontMoves(places, {
      isTransient,
      retire: (left) => discardIfTransientForeground({
        draftCache, appService: { dispatch: runtimeDispatch({ "session.discard_transient": dispatch }) },
        closeSessionTab: (id) => { closed.push(id); places.placeOf(left.project).close(id) },
        isTransientSessionTab: (id) => options.isTransient?.(id) ?? false,
        showToast: () => {},
        beginDiscard: (id) => { order.push(`begin:${id}`); return (removed) => { order.push(`settle:${id}:${removed}`) } },
      }, targetId(left.target)),
    }),
    openSessionTab: (id) => { order.push(`tab:${id}`); place.open(chat(id)) },
    ...(options.dismissModalStack === undefined ? {} : { dismissModalStack: options.dismissModalStack }),
  })
  const foreground = () => { const target = place.target(); return target?.kind === "session" ? target.sessionId : undefined }
  return { activate, order, dispatch, draftCache, places, foreground, closed, isTransient }
}

describe("session selection", () => {
  it("clears both overlays before opening a cold chat and keeps the previous nontransient tab", async () => {
    const overlay = createOverlayLayers()
    overlay.viewer.push("viewer")
    overlay.dialog.push("dialog")
    const h = selection({ current: chat("current"), dismissModalStack: () => { h.order.push("dismiss"); overlay.clear() } })

    expect(await h.activate(session("cold", "chat"))).toEqual({ ok: true })
    expect(overlay.dialog.stack).toHaveLength(0)
    expect(overlay.viewer.stack).toHaveLength(0)
    expect(h.order).toEqual(["dismiss", "tab:cold", "foreground:cold"])
    expect(h.dispatch).not.toHaveBeenCalled()
  })

  it("discards an empty New Chat of any project only when leaving it, not when reselecting it", async () => {
    for (const project of [PROJECT, "/scratch/other"]) {
      const h = selection({ current: chat("new"), project, isTransient: (id) => id === "new" })
      h.places.setFront(placed(chat("new"), project))
      if (project === PROJECT) {
        await h.activate(session("new", "chat"))
        expect(h.dispatch).not.toHaveBeenCalled()
      }
      h.order.length = 0

      // The chat is open before the runtime answers the discard.
      expect(await h.activate(session("existing", "chat"))).toEqual({ ok: true })
      expect(h.dispatch).toHaveBeenCalledWith({ type: "session.discard_transient", sessionId: "new" })
      await Bun.sleep(0)
      expect(h.places.tabs().map((tab) => [tab.project, targetId(tab.target)])).toEqual([[PROJECT, "existing"]])
      expect(h.places.front()).toEqual(placed(chat("existing")))
      // The composer saves the left chat's draft on the focus change, so the
      // discard decides only after the foreground moved.
      expect(h.order).toEqual(["tab:existing", "foreground:existing", "begin:new", "settle:new:true"])
    }
  })

  it("discards the empty chat of another project that has the id of the selected chat", async () => {
    const h = selection({ current: chat("same"), project: "/scratch/other", isTransient: () => true })

    await h.activate(session("same", "chat"))

    expect(h.dispatch).toHaveBeenCalledTimes(1)
    expect(h.places.front()).toEqual(placed(chat("same")))
  })

  it("preserves an empty New Chat tab with a draft", async () => {
    const h = selection({ current: chat("new"), isTransient: (id) => id === "new" })
    h.draftCache.set("new", { text: "unsent", pastes: [], attachments: [] })

    await h.activate(session("existing", "chat"))

    expect(h.dispatch).not.toHaveBeenCalled()
    expect(h.closed).toEqual([])
  })

  it("preserves the empty New Chat tab when the runtime refuses removal", async () => {
    const h = selection({ current: chat("new"), isTransient: () => true, discard: async () => ({ ok: true as const, sessionRemoved: false }) })

    await h.activate(session("existing", "chat"))

    expect(h.dispatch).toHaveBeenCalledWith({ type: "session.discard_transient", sessionId: "new" })
    expect(h.closed).toEqual([])
  })

  it("refuses a chat whose discard waits on the runtime, by row or by id, without opening, focusing, or reading it", async () => {
    const dismissModalStack = mock(() => {})
    const h = selection({ current: chat("pong"), isTransient: () => true, pendingDiscards: new Set(["blank"]), dismissModalStack })
    const blank = session("blank", "chat")
    expect(await h.activate(blank)).toEqual({ ok: false })

    const queried: string[] = []
    const showToast = mock(() => {})
    const activateById = createSessionActivatorById({
      signals: { foregroundRevision: h.places.placeOf(PROJECT).revision },
      rows: () => [blank, session("pong", "chat")],
      appService: { query: runtimeQuery({ sessionDetail: async (request) => { queried.push(request.sessionId); return { view: null } } }) },
      activateSession: h.activate, chatInFront: h.foreground, openChild: async () => {}, seedSessionCatalogRow: () => {}, showToast,
    })
    await activateById("blank")

    expect(h.places.front()).toEqual(placed(chat("pong")))
    expect(h.order).toEqual([])
    expect(dismissModalStack).not.toHaveBeenCalled()
    expect(h.dispatch).not.toHaveBeenCalled()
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
    const activate = createSessionActivatorById({ signals: { foregroundRevision: () => 0 }, rows: () => rows, appService: client, activateSession, chatInFront: () => activateSession.mock.lastCall?.[0].id, openChild, seedSessionCatalogRow, showToast })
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

  it("leaves the front and its overlays alone when the person went to another project during the detail read", async () => {
    const parent = session("parent", "chat")
    const elsewhere = placed(chat("beta"), "/scratch/other")
    for (const moves of [false, true]) {
      const dismissModalStack = mock(() => {})
      const openChild = mock(async () => {})
      const h = selection({ current: chat("current"), dismissModalStack })
      const detail = Promise.withResolvers<{ view: RuntimeSessionDetailView }>()
      const activateById = createSessionActivatorById({
        signals: { foregroundRevision: h.places.placeOf(PROJECT).revision },
        rows: () => [parent],
        appService: { query: runtimeQuery({ sessionDetail: () => detail.promise }) },
        activateSession: h.activate, chatInFront: h.foreground, openChild, seedSessionCatalogRow: () => {}, showToast: () => {},
      })

      const opening = activateById("child")
      if (moves) h.places.setFront(elsewhere)
      detail.resolve({ view: childDetail })
      await opening

      expect(h.places.front()).toEqual(moves ? elsewhere : placed(chat("parent")))
      expect(dismissModalStack).toHaveBeenCalledTimes(moves ? 0 : 1)
      expect(openChild).toHaveBeenCalledTimes(moves ? 0 : 1)
    }
  })

  it.each([
    ["opens each viewer of a nested child after the one under it, however long that one reads", placed(chat("parent")), ["member", "child"]],
    ["opens no further viewer once the person went to another chat", placed(chat("other")), ["member"]],
    ["opens no further viewer once the person went to a chat with the same id in another project", placed(chat("parent"), "/scratch/other"), ["member"]],
  ])("%s", async (_name, frontAfterRead, expected) => {
    const opened: string[] = []
    const h = selection({ current: chat("current") })
    const activate = createSessionActivatorById({
      signals: { foregroundRevision: h.places.placeOf(PROJECT).revision },
      rows: () => [session("parent", "chat")],
      appService: detailClient({
        member: {
          source: "durable", id: "member", kind: "workflow-agent", conversationId: "member-conv", budget: null, status,
          row: { ...childRow, id: "member", kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "attempt-1" }, admittedActions: ["session.delete"] },
        },
        child: { ...childDetail, kind: "subagent", row: { ...childRow, parentSessionId: "member" } },
      }),
      activateSession: h.activate, chatInFront: h.foreground,
      // A workflow agent's view reads its workflow before it opens.
      openChild: async ({ id }) => { if (id === "member") { await Bun.sleep(1); h.places.setFront(frontAfterRead) }; opened.push(id) },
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
    const toasts: Toast[] = []
    const h = selection({ dismissModalStack: overlay.clear })
    h.places.setFront(placed(chat("fork")))
    const chats = [session("parent", "chat"), session("fork", "chat")]
    const rows = () => chats
    const appService = { query: runtimeQuery({ sessionDetail: async ({ sessionId }) => ({ view: sessionId === "child" ? childDetail : null }) }) }
    const showToast = (toast: Toast) => { toasts.push(toast) }
    const { openChild, placeInFront } = createChildViewerOpener({
      viewerLayer: overlay.viewer, showToast, openModuleSession: async () => false, chatInFront: h.foreground,
      dispatchCommand: async () => false, composer: viewerComposer(), viewer: () => openerViewerProps(),
    })
    const goTo = createSessionActivatorById({
      signals: { foregroundRevision: h.places.placeOf(PROJECT).revision },
      rows, appService, openChild, chatInFront: h.foreground, showToast, seedSessionCatalogRow: () => {}, activateSession: h.activate,
    })
    const navigate = createLinkNavigator({ rows, appService, openChild, placeInFront, openSession: goTo, openModuleUri: async () => false, showToast })
    return {
      goTo, navigate, toasts, tabs: () => h.places.tabs().map(({ target }) => targetId(target)), close: () => overlay.viewer.pop(),
      place: () => ({ foreground: h.foreground(), views: overlay.viewer.stack.map(({ route }) => typeof route === "object" && route.kind === "child" ? route.sessionId : route) }),
    }
  }

  it("follows a forked chat's link to its source's child over the fork, which stays in front", async () => {
    const shown = terminal()
    await follow(shown.navigate, "flywheel://session/child")
    expect(shown.place()).toEqual({ foreground: "fork", views: ["child"] })
    expect(shown.tabs()).toEqual(["fork"])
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
      signals: { foregroundRevision: () => 0 },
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
