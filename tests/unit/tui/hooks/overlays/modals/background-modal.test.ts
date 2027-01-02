import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal, onCleanup } from "solid-js"
import type { FrontendEvent, FrontendMutation, MutationResult } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { backgroundCursor, type BackgroundPatchPayload, type BackgroundWorkRow, type BackgroundWorkTarget } from "../../../../../../src/protocol/session/background-index-protocol-types.js"
import type { BackgroundIndexState } from "../../../../../../src/protocol/client/work/background-index.js"
import type { RoleAssignmentView } from "../../../../../../src/protocol/auth/role-protocol-types.js"
import { useBackgroundModal } from "../../../../../../src/tui/hooks/overlays/modals/use-background-modal.js"
import { createBackgroundIndexFollower, type BackgroundIndexView } from "../../../../../../src/tui/hooks/state/create-background-index.js"
import { withSnapshotHydrationLimit } from "../../../../../../src/tui/hooks/state/sessions/snapshot-hydration-limit.js"
import type { TranscriptSnapshot } from "../../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import type { ShellServices } from "../../../../../../src/tui/hooks/state/shell-state.js"
import { createModalStack } from "../../../../../../src/tui/components/modal-stack.js"
import { buildCommandCatalog } from "../../../../../helpers/command-catalog.js"
import { fakeLanes, LANE_BREAK } from "../../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../../helpers/runtime-dispatch.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

type BackgroundTerminate = Extract<FrontendMutation, { readonly type: "background.terminate" }>

const BG_COMMAND = { id: "bg", title: "Agents and commands", description: "See the agents and commands", aliases: ["tasks"] } as const
const row = (fields: Partial<BackgroundWorkRow> & Pick<BackgroundWorkRow, "id" | "status">): BackgroundWorkRow => ({
  kind: "command", title: fields.id, startedAtMs: 0, cardToolUseId: fields.id, ...fields,
})
/** Two running commands, a running workflow with a finished subagent nested
 *  under it, and a finished command. */
const ROWS: readonly BackgroundWorkRow[] = [
  row({ id: "tool-a", title: "first server", status: "running", startedAtMs: 100, stop: { sessionId: "chat-1", toolUseId: "tool-a" } }),
  row({ id: "workflow", kind: "workflow", title: "Implement", status: "running", startedAtMs: 200, target: { kind: "workflow", workflowId: "workflow" }, cardToolUseId: "toolu_workflow", stop: { sessionId: "chat-1", toolUseId: "toolu_workflow" } }),
  row({ id: "reviewer", kind: "subagent", title: "Reviewer", status: "completed", startedAtMs: 250, target: { kind: "session", sessionId: "reviewer" }, parentRowId: "workflow", cardToolUseId: "toolu_workflow" }),
  row({ id: "tool-b", title: "second worker", status: "running", startedAtMs: 300, stop: { sessionId: "chat-1", toolUseId: "tool-b" } }),
  row({ id: "tool-c", title: "unit tests", status: "completed", startedAtMs: 400, exitCode: 0, durationMs: 2_000 }),
]

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

interface StreamingToolText {
  [toolUseId: string]: { content: string }
}

interface RoleViews {
  readonly [sessionId: string]: RoleAssignmentView | undefined
}

function createModal(options: {
  rows?: readonly BackgroundWorkRow[]
  dispatch?: (command: BackgroundTerminate) => Promise<MutationResult<BackgroundTerminate>>
  showToast?: ShellServices["showToast"]
  streamingToolText?: StreamingToolText
  roles?: RoleViews
  /** The real follower, in place of a fake that holds `rows` for every session. */
  index?: BackgroundIndexView
} = {}) {
  const [state, setState] = createSignal<BackgroundIndexState>({ status: "ready", rows: options.rows ?? ROWS })
  const [streamingToolText, setStreamingToolText] = createSignal(options.streamingToolText ?? {})
  const [roles, setRoles] = createSignal(options.roles ?? {})
  // The sessions whose held index the list read, and those it followed: none.
  const shown = new Set<string>()
  const followed: string[] = []
  const modals = createModalStack()
  const dispatch = mock<NonNullable<typeof options.dispatch>>(options.dispatch ?? (async () => ({ ok: true })))
  const showToast = mock<ShellServices["showToast"]>(options.showToast ?? (() => {}))
  const navigateToProcess = mock((_toolUseId: string) => {})
  const openTarget = mock((_target: BackgroundWorkTarget) => {})
  // The subagents whose sessions the list follows now, each with its own output.
  const surfaces: string[] = []
  const [subagentText, setSubagentText] = createSignal<{ readonly [sessionId: string]: StreamingToolText }>({})
  const [subagentStatus, setSubagentStatus] = createSignal<TranscriptSnapshot["status"]>({ kind: "complete" })
  const ensureRoleViews = mock((_sessionIds: readonly string[]) => {})
  const modal = useBackgroundModal({
    modal: modals,
    renderModal: () => "mock-element",
    openLink: () => {}, revealQuestion: () => {},
    signals: {
      foregroundId: () => "chat-1", pendingQuestion: () => undefined,
      backgroundIndex: options.index ?? {
        state: (sessionId) => { shown.add(sessionId); return state() },
        follow: (sessionId) => { followed.push(sessionId); return () => {} },
        start: () => {}, refresh: () => {},
      },
      streamingToolText,
      roleView: (sessionId: string) => roles()[sessionId],
      ensureRoleViews,
    },
    appService: { dispatch: runtimeDispatch({ "background.terminate": dispatch }) },
    showToast,
    navigateToProcess,
    openTarget,
    createSessionSurface: (sessionId) => {
      const id = sessionId() ?? ""
      surfaces.push(id)
      onCleanup(() => { surfaces.splice(surfaces.indexOf(id), 1) })
      return {
        streamingToolText: () => subagentText()[id] ?? {},
        transcript: { visibleRange: () => ({
          status: subagentStatus(), source: { kind: "live" }, totalBlocks: 0, heightEstimates: [], blocks: [], seedEpoch: 0, generation: 0,
          window: { startBlockIndex: null, endBlockIndex: null, hasBefore: false, hasAfter: false, contentBytes: 0, estimatedRows: 0 },
        }) },
      }
    },
  })
  const press = (name: string) => modals.stack[0]?.onKey?.({ name })
  const view = () => modal.backgroundModalView(modal.backgroundModalTab())
  const ids = () => view().rows.map((candidate) => candidate.id)
  const highlighted = () => ids()[view().cursor]
  return { view, highlighted, modal, modals, dispatch, showToast, navigateToProcess, openTarget, ensureRoleViews, setState, setStreamingToolText, setRoles, shown, followed, press, ids, surfaces, setSubagentText, setSubagentStatus }
}

describe("useBackgroundModal", () => {
  it("each tab keeps its own highlight and open output, and the list opens again on the tab used last", async () => {
    await createRoot(async (dispose) => {
      const { modal, press, ids, view, highlighted, dispatch } = createModal({ streamingToolText: { "tool-b": { content: "worker line" } } })
      modal.openBackgroundModal()
      expect([modal.backgroundModalTab(), ids(), highlighted()]).toEqual(["agents", ["heading:working", "workflow", "reviewer"], "workflow"])
      press("down")
      const { revision } = modal.backgroundModalView("commands")
      press("tab")
      expect([modal.backgroundModalTab(), ids(), highlighted()]).toEqual(["commands", ["heading:working", "tool-a", "tool-b", "heading:finished", "tool-c"], "tool-a"])
      // The list shows the highlight of the tab again.
      expect(view().revision).toBeGreaterThan(revision)
      press("down")
      press("space")
      press("tab")
      expect(highlighted()).toBe("reviewer")
      modal.setBackgroundTab("commands")
      expect([highlighted(), modal.backgroundModalTail("tool-b")]).toEqual(["tool-b", ["worker line"]])
      press("x")
      await flush()
      expect(dispatch.mock.calls).toEqual([[{ type: "background.terminate", sessionId: "chat-1", toolUseId: "tool-b" }]])
      press("escape")
      modal.openBackgroundModal()
      expect(modal.backgroundModalTab()).toBe("commands")
      // The header's count names the tab, and so does the prompt bar's.
      modal.openBackgroundModal({ tab: "agents" })
      expect(modal.backgroundModalTab()).toBe("agents")
      dispose()
    })
  })

  it("confirms the neighbour of removed work before a click on it lands, opens or shows output", () => {
    createRoot((dispose) => {
      const { modal, modals, press, ids, setState, navigateToProcess, openTarget } = createModal()
      const remove = (id: string) => setState({ status: "ready", rows: ROWS.filter((candidate) => candidate.id !== id) })
      for (const act of [() => modal.pressBackgroundRow(ids().indexOf("tool-b")), () => press("return"), () => press("space"), () => press("c")]) {
        setState({ status: "ready", rows: ROWS })
        modal.openBackgroundModal({ tab: "commands" })
        remove("tool-a")
        act()
        expect(modals.stack).toHaveLength(1)
        expect([navigateToProcess.mock.calls, openTarget.mock.calls]).toEqual([[], []])
      }
      press("return")
      expect(navigateToProcess).toHaveBeenCalledTimes(1)
      dispose()
    })
  })
  it("opens a viewer's index, reads its output, and lands on its own transcript", () => {
    createRoot((dispose) => {
      const fixture = createModal({ streamingToolText: { "tool-a": { content: "parent output" } } })
      const navigateToProcess = mock((_toolUseId: string) => {})
      fixture.modal.openBackgroundModal({ tab: "commands", target: {
        sessionId: "workflow",
        streamingToolText: () => ({ "tool-a": { content: "workflow output\n" } }),
        navigateToProcess,
      } })
      // The viewer follows its index; the list only reads what it holds.
      expect([...fixture.shown]).toEqual(["workflow"])
      expect(fixture.followed).toEqual([])
      fixture.press("space")
      expect(fixture.modal.backgroundModalTail("tool-a")).toEqual(["workflow output"])
      fixture.modal.pressBackgroundRow(1)
      expect(navigateToProcess).toHaveBeenCalledWith("tool-a")
      expect(fixture.navigateToProcess).not.toHaveBeenCalled()
      fixture.modal.openBackgroundModal()
      fixture.press("space")
      expect(fixture.modal.backgroundModalTail("tool-a")).toEqual(["parent output"])
      fixture.modal.pressBackgroundRow(1)
      expect(fixture.navigateToProcess).toHaveBeenCalledWith("tool-a")
      dispose()
    })
  })

  it("shows the foreground chat's held index in groups that follow each change, with the highlight on its agent", () => {
    createRoot((dispose) => {
      const agent = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number) => row({ id, kind: "subagent", status, startedAtMs, target: { kind: "session", sessionId: id } })
      const running = [agent("a", "running", 1), agent("b", "running", 2), ...Array.from({ length: 6 }, (_, index) => agent(`done-${index}`, "completed", 10 + index))]
      const fixture = createModal({ rows: running })
      fixture.modal.openBackgroundModal()
      expect([...fixture.shown]).toEqual(["chat-1"])
      expect(fixture.ids()).toEqual(["heading:working", "a", "b", "heading:finished", "done-5", "done-4", "done-3", "done-2", "done-1", "more"])
      expect(fixture.view().count).toBe(8)
      fixture.press("down")
      fixture.setState({ status: "ready", rows: running.map((entry) => entry.id === "b" ? { ...entry, status: "failed" } : { ...entry }) })
      expect([fixture.ids().slice(0, 5), fixture.highlighted()]).toEqual([["heading:working", "a", "heading:failed", "b", "heading:finished"], "b"])
      // The control of the long group is a row that Enter presses.
      fixture.press("up")
      fixture.press("up")
      expect(fixture.highlighted()).toBe("more")
      fixture.press("x")
      fixture.press("return")
      expect(fixture.ids().slice(-3)).toEqual(["done-1", "done-0", "more"])
      expect(fixture.highlighted()).toBe("more")
      fixture.press("escape")
      // Opening and closing the list follow and let go of nothing.
      expect([fixture.followed, fixture.openTarget.mock.calls, fixture.dispatch.mock.calls]).toEqual([[], [], []])
      dispose()
    })
  })

  it("draws the running and the newest finished commands of a long chat, and a row at the end brings the older ones", () => {
    createRoot((dispose) => {
      const rows = Array.from({ length: 210 }, (_, index) => row({ id: `tool-${index}`, status: index === 3 || index === 205 ? "running" : "completed", startedAtMs: index }))
      const { modal, ids, view, highlighted, press, setState, navigateToProcess } = createModal({ rows })
      modal.openBackgroundModal({ tab: "commands" })
      expect(ids().slice(0, 5)).toEqual(["heading:working", "tool-3", "tool-205", "heading:finished", "tool-209"])
      expect([ids().at(-2), view().rows.at(-1)]).toEqual(["tool-11", { kind: "more", id: "more", label: "Show 10 older commands" }])
      expect([view().count, highlighted()]).toEqual([210, "tool-3"])
      // Up from the first command passes its heading.
      press("up")
      expect(highlighted()).toBe("more")
      press("return")
      expect([ids().length, ids().slice(-3), view().rows.at(-1), highlighted()]).toEqual([213, ["tool-1", "tool-0", "more"], { kind: "more", id: "more", label: "Show fewer" }, "more"])
      press("return")
      expect(ids()).toHaveLength(203)
      press("return")
      press("up")
      press("return")
      expect(navigateToProcess.mock.calls).toEqual([["tool-0"]])
      // The rest stays folded in a list that opens again, and with no running command the highlight starts on the newest.
      setState({ status: "ready", rows: rows.map((entry) => ({ ...entry, status: "completed" })) })
      modal.openBackgroundModal({ tab: "commands" })
      expect([ids().length, ids().at(-2), highlighted()]).toEqual([202, "tool-10", "tool-209"])
      dispose()
    })
  })

  it("keeps the highlight and the open output on an old command that ends behind the drawn ones", () => {
    createRoot((dispose) => {
      const rows = Array.from({ length: 210 }, (_, index) => row({ id: `tool-${index}`, status: index < 2 ? "running" : "completed", startedAtMs: index }))
      const { modal, ids, highlighted, press, setState } = createModal({ rows, streamingToolText: { "tool-0": { content: "last line" } } })
      modal.openBackgroundModal({ tab: "commands" })
      press("space")
      press("down")
      // One ends with its output open and the other with the highlight.
      setState({ status: "ready", rows: rows.map((entry) => ({ ...entry, status: "completed" })) })
      expect([ids().slice(0, 2), ids().slice(-3), highlighted()]).toEqual([["heading:finished", "tool-209"], ["tool-1", "tool-0", "more"], "tool-1"])
      expect(modal.backgroundModalTail("tool-0")).toEqual(["last line"])
      // The row that the person left goes with the next change.
      press("down")
      setState({ status: "ready", rows: rows.map((entry) => ({ ...entry, status: "completed" })) })
      expect([ids().slice(-2), highlighted()]).toEqual([["tool-0", "more"], "tool-0"])
      expect(ids()).not.toContain("tool-1")
      dispose()
    })
  })

  it("opens on the held rows of the followed foreground chat with no read, and row patches change them while open and while closed", async () => {
    const lanes = fakeLanes()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const counter = countStateRequests({ query: runtimeQuery({ sessionBackgroundWork: async () => ({ snapshotPosition: 1, rows: ROWS }) }) })
    let position = 1
    const patch = (payload: BackgroundPatchPayload) => {
      position += 1
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: backgroundCursor("chat-1"), position, prevPosition: position - 1, payload } })
    }
    await createRoot(async (dispose) => {
      const index = createBackgroundIndexFollower({
        client: {
          query: (request) => counter.reader.query(request),
          dispatch: runtimeDispatch({ "background.release": async () => ({ ok: true }) }),
          subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
          onLane: lanes.onLane,
        },
        hydration: { query: (request) => counter.reader.query(request) },
        foregroundId: () => "chat-1",
        tabIds: () => [],
      })
      const fixture = createModal({ index })
      fixture.modal.openBackgroundModal()
      expect(fixture.view().empty).toBe("Reading agents…")
      fixture.press("escape")
      expect(counter.take()).toEqual([])

      index.start()
      await flush()
      expect(counter.take().map((request) => request.method)).toEqual(["query"])

      fixture.modal.openBackgroundModal()
      expect(fixture.ids()).toEqual(["heading:working", "workflow", "reviewer"])
      patch({ kind: "background.row.updated", row: { ...ROWS[1]!, status: "failed" } })
      expect(fixture.ids()).toEqual(["heading:failed", "workflow", "reviewer"])
      fixture.press("escape")

      patch({ kind: "background.row.removed", rowId: "reviewer" })
      fixture.modal.openBackgroundModal()
      expect(fixture.ids()).toEqual(["heading:failed", "workflow"])
      await flush()
      expect(counter.take()).toEqual([])
      dispose()
    })
  })

  it("follows each child an open viewer shows beside the foreground chat, and lets the runtime go of it when the viewer closes", async () => {
    const lanes = fakeLanes()
    const counter = countStateRequests({ query: runtimeQuery({ sessionBackgroundWork: async () => ({ snapshotPosition: 1, rows: ROWS }) }) })
    const released: string[] = []
    await createRoot(async (dispose) => {
      const index = createBackgroundIndexFollower({
        client: {
          query: (request) => counter.reader.query(request),
          dispatch: runtimeDispatch({ "background.release": async (mutation) => { released.push(mutation.sessionId); return { ok: true } } }),
          subscribe: () => () => {},
          onLane: lanes.onLane,
        },
        hydration: { query: (request) => counter.reader.query(request) },
        foregroundId: () => "chat-1",
        tabIds: () => [],
      })
      index.start()
      const closeFirst = index.follow("child-1")
      // A second viewer of the same child keeps it followed when the first closes.
      const closeSecond = index.follow("child-1")
      await flush()
      expect(index.state("child-1")).toEqual({ status: "ready", rows: ROWS })
      closeFirst()
      await flush()
      expect(released).toEqual([])
      expect(index.state("child-1")).toEqual({ status: "ready", rows: ROWS })

      closeSecond()
      await flush()
      expect(counter.take().map((request) => request.args[0])).toEqual([
        { type: "sessionBackgroundWork", sessionId: "chat-1" },
        { type: "sessionBackgroundWork", sessionId: "child-1" },
      ])
      expect(released).toEqual(["child-1"])
      expect(index.state("child-1")).toEqual({ status: "loading" })
      expect(index.state("chat-1")).toEqual({ status: "ready", rows: ROWS })
      dispose()
    })
  })

  it("reads the chat in front at the start and on a new lane while the reads of the tabs behind wait", async () => {
    const lanes = fakeLanes()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const reads: string[] = []
    const client = {
      query: runtimeQuery({ sessionBackgroundWork: ({ sessionId }) => {
        reads.push(sessionId)
        return sessionId === "front" ? Promise.resolve({ snapshotPosition: 1, rows: ROWS }) : new Promise<never>(() => {})
      } }),
      dispatch: runtimeDispatch({ "background.release": async () => ({ ok: true }) }),
      subscribe: (listener: (event: FrontendEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      onLane: lanes.onLane,
    }
    await createRoot(async (dispose) => {
      const index = createBackgroundIndexFollower({
        client, hydration: withSnapshotHydrationLimit(client, 2),
        foregroundId: () => "front", tabIds: () => ["tab-1", "tab-2", "tab-3", "front"],
      })
      index.start()
      await flush()
      expect(reads).toEqual(["front", "tab-1", "tab-2"])
      expect(index.state("front").status).toBe("ready")

      lanes.end()
      for (const listener of listeners) listener(LANE_BREAK)
      reads.length = 0
      lanes.open()
      await flush()
      expect(reads).toEqual(["front"])
      dispose()
    })
  })

  it("hydrates linked child roles in one batch and reacts to their current model, effort, and speed", async () => {
    const rows = [
      row({ id: "review", kind: "subagent", status: "running", startedAtMs: 1, target: { kind: "session", sessionId: "review" }, model: "gpt-6.1-sol", effort: "low", roleSessionId: "child-review" }),
      row({ id: "analyze", kind: "subagent", status: "running", startedAtMs: 2, target: { kind: "session", sessionId: "analyze" }, model: "claude-haiku-4-5", effort: "low", roleSessionId: "child-analyze" }),
      row({ id: "server", status: "running", startedAtMs: 3, watch: true }),
    ]
    const fixture = await new Promise<ReturnType<typeof createModal> & { dispose: () => void }>((resolve) => {
      createRoot((dispose) => resolve({ ...createModal({ rows }), dispose }))
    })
    fixture.modal.openBackgroundModal()
    await flush()

    expect(fixture.ensureRoleViews.mock.calls.at(-1)?.[0]).toEqual(["child-review", "child-analyze"])
    const models = () => fixture.modal.backgroundModalView("agents").rows.flatMap((item) => item.kind === "agent" ? [item.words.model] : [])
    expect(models()).toEqual(["gpt-6.1-sol low", "claude-haiku-4-5 low"])
    expect(fixture.modal.backgroundModalView("commands").rows[1]).toMatchObject({ detail: "Running · watch" })

    fixture.setRoles({ "child-review": { assignments: { chat: { model: "wrong", effort: "low" } }, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: "claude-opus-4-6", effort: "high", speed: "fast", runsFast: true } } } })
    expect(models()).toEqual(["claude-opus-4-6 high fast", "claude-haiku-4-5 low"])
    fixture.dispose()
  })

  it("`x` stops a command at once, cancels a child only after its confirmation, and a finished row has no Stop", async () => {
    const fixture = await new Promise<ReturnType<typeof createModal>>((resolve) => {
      createRoot(() => resolve(createModal()))
    })
    fixture.modal.openBackgroundModal({ tab: "commands" })
    fixture.press("x")
    await flush()
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "background.terminate", sessionId: "chat-1", toolUseId: "tool-a" }]])
    expect(fixture.modals.stack).toHaveLength(1)

    // A canceled child is final: the list asks inside itself, so it stays
    // mounted, the question takes every key, and Escape keeps the child.
    fixture.press("tab")
    fixture.press("x")
    expect(fixture.modals.stack).toHaveLength(1)
    fixture.press("return")
    expect(fixture.modal.backgroundModalCancelQuestion()).toMatchObject({ name: "Implement", kind: "workflow" })
    fixture.press("down")
    expect(fixture.view().cursor).toBe(1)
    fixture.press("escape")
    await flush()
    expect(fixture.modals.stack).toHaveLength(1)
    expect(fixture.modal.backgroundModalCancelQuestion()).toBeUndefined()
    expect(fixture.dispatch.mock.calls).toHaveLength(1)

    fixture.press("x")
    fixture.press("y")
    await flush()
    expect(fixture.modals.stack).toHaveLength(1)
    expect(fixture.modal.backgroundModalCancelQuestion()).toBeUndefined()
    expect(fixture.dispatch.mock.calls.slice(1)).toEqual([[{ type: "background.terminate", sessionId: "chat-1", toolUseId: "toolu_workflow" }]])
    expect(fixture.showToast).not.toHaveBeenCalled()

    fixture.press("down")
    fixture.press("x")
    fixture.modal.setBackgroundTab("commands")
    fixture.modal.stopBackgroundRow(4)
    await flush()
    expect(fixture.dispatch.mock.calls).toHaveLength(2)
  })

  it("shows the runtime's reason when it refuses a Cancel", async () => {
    const showToast = mock((_toast: { message: string; variant: string }) => {})
    const { modal, modals } = await new Promise<ReturnType<typeof createModal>>((resolve) => {
      createRoot(() => resolve(createModal({ showToast, dispatch: async () => ({ ok: false, error: "Cancellation was not confirmed." }) })))
    })
    modal.openBackgroundModal()
    modal.stopBackgroundRow(1)
    modal.answerBackgroundCancel(true)
    await flush()
    expect(showToast.mock.calls).toEqual([[{ message: "Cancellation was not confirmed.", variant: "error" }]])
    // A list that closes under its question cancels nothing.
    modal.stopBackgroundRow(1)
    modals.clear()
    await flush()
    expect(showToast.mock.calls).toHaveLength(1)
    expect(modal.backgroundModalCancelQuestion()).toBeUndefined()
  })

  it("Enter and a click open an agent, and c shows its card, which for a nested agent is the card of its top-level child", () => {
    createRoot((dispose) => {
      const fixture = createModal()
      for (const open of [() => fixture.press("return"), () => fixture.modal.pressBackgroundRow(1)]) {
        fixture.modal.openBackgroundModal()
        open()
        expect(fixture.modals.stack).toHaveLength(0)
        // A workflow opens as its full-size card.
        expect(fixture.openTarget.mock.calls.at(-1)).toEqual([{ kind: "workflow", workflowId: "workflow" }])
      }
      expect(fixture.openTarget).toHaveBeenCalledTimes(2)
      fixture.modal.openBackgroundModal()
      fixture.press("down")
      fixture.press("c")
      expect(fixture.modals.stack).toHaveLength(0)
      expect(fixture.navigateToProcess.mock.calls).toEqual([["toolu_workflow"]])
      expect(fixture.dispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("Enter and a click show the card of a command, also of one that a subagent runs", () => {
    createRoot((dispose) => {
      const nested = row({ id: "tool-w", title: "agent server", status: "running", startedAtMs: 500, parentRowId: "member", cardToolUseId: "toolu_workflow", target: { kind: "session", sessionId: "member" } })
      const { modal, press, openTarget, navigateToProcess } = createModal({ rows: [...ROWS, nested] })
      modal.openBackgroundModal({ tab: "commands" })
      press("return")
      modal.openBackgroundModal()
      modal.pressBackgroundRow(3)
      expect(navigateToProcess.mock.calls).toEqual([["tool-a"], ["toolu_workflow"]])
      expect(openTarget).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("surfaces a transport failure as an error toast", async () => {
    const dispatch = mock(async () => { throw new Error("worker gone") })
    const showToast = mock((_toast: { message: string; variant: string }) => {})
    const { modal } = await new Promise<ReturnType<typeof createModal>>((resolve) => {
      createRoot(() => resolve(createModal({ dispatch, showToast })))
    })
    modal.openBackgroundModal({ tab: "commands" })
    modal.stopBackgroundRow(1)
    await flush()

    expect(showToast.mock.calls.at(-1)?.[0]).toEqual({ message: "worker gone", variant: "error" })
  })

  it("says which tab is empty, with its count, as work disappears", () => {
    createRoot((dispose) => {
      const { modal, setState, view, ids } = createModal()
      modal.openBackgroundModal()
      setState({ status: "ready", rows: [ROWS[0]!] })
      expect([ids(), view().count, view().empty, view().cursor]).toEqual([[], 0, "No agents in this session", 0])
      setState({ status: "error", error: "the store is busy", rows: [] })
      modal.setBackgroundTab("commands")
      expect([view().count, view().empty]).toEqual([0, "Could not read the commands: the store is busy"])
      dispose()
    })
  })

  it("keeps the last lines of an expanded command after it ends, until Space collapses them for good", () => {
    createRoot((dispose) => {
      const { modal, setState, setStreamingToolText, press } = createModal({ streamingToolText: { "tool-a": { content: "one\ntwo\n" } } })
      const commandAt = (index: number) => ROWS[index]!
      modal.openBackgroundModal({ tab: "commands" })
      press("space")
      // The runtime takes the live text away first, and the row ends after.
      setStreamingToolText({})
      expect(modal.backgroundModalTail("tool-a")).toEqual(["one", "two"])
      const ended = { ...commandAt(0), status: "completed" } as const
      setState({ status: "ready", rows: [ended, ...ROWS.slice(1)] })
      expect(modal.backgroundModalTail("tool-a")).toEqual(["one", "two"])
      expect(modal.backgroundModalTogglesOutput(ended)).toBe(true)
      press("space")
      expect(modal.backgroundModalTail("tool-a")).toBeUndefined()
      expect(modal.backgroundModalTogglesOutput(ended)).toBe(false)
      press("space")
      expect(modal.backgroundModalTail("tool-a")).toBeUndefined()
      dispose()
    })
  })

  it("follows the subagent that runs a command while its output is open, reads that subagent's text, and keeps its last lines", () => {
    createRoot((dispose) => {
      const nested = (id: string) => row({ id, status: "running", startedAtMs: 500, parentRowId: "member", cardToolUseId: "toolu_member", target: { kind: "session", sessionId: "member" } })
      const { modal, press, surfaces, setSubagentText, setSubagentStatus, setState } = createModal({ rows: [nested("a"), nested("b")], streamingToolText: { a: { content: "parent text" } } })
      modal.openBackgroundModal({ tab: "commands" })
      expect(surfaces).toEqual([])
      setSubagentStatus({ kind: "loading" })
      press("space")
      expect(modal.backgroundModalTail("a")).toEqual(["Reading output…"])
      setSubagentStatus({ kind: "recovery-failed", message: "the store is busy", updatedAt: 1 })
      expect(modal.backgroundModalTail("a")).toEqual(["Could not read the output: the store is busy"])
      setSubagentStatus({ kind: "complete" })
      expect(modal.backgroundModalTail("a")).toEqual([])
      setSubagentText({ member: { a: { content: "child text\n" }, b: { content: "other text" } } })
      expect(modal.backgroundModalTail("a")).toEqual(["child text"])
      press("down")
      press("space")
      expect([modal.backgroundModalTail("b"), surfaces]).toEqual([["other text"], ["member"]])
      press("space")
      expect(surfaces).toEqual(["member"])
      setState({ status: "ready", rows: [{ ...nested("a"), status: "completed" }, nested("b")] })
      expect([modal.backgroundModalTail("a"), surfaces]).toEqual([["child text"], []])
      press("space")
      expect(surfaces).toEqual(["member"])
      press("escape")
      expect(surfaces).toEqual([])
      dispose()
    })
  })

  it("expands the live tail of a running command with Space, never of a child, and resets on reopen", () => {
    createRoot((dispose) => {
      const { modal, dispatch, navigateToProcess, setStreamingToolText, press } = createModal()
      modal.openBackgroundModal({ tab: "commands" })

      setStreamingToolText({ "tool-a": { content: "one\ntwo\nthree\n" } })
      expect(modal.backgroundModalTail("tool-a")).toBeUndefined()
      press("space")
      expect(modal.backgroundModalTail("tool-a")).toEqual(["one", "two", "three"])

      press("tab")
      press("space")
      expect(modal.backgroundModalTail("workflow")).toBeUndefined()
      press("tab")
      press("down")
      press("space")
      expect(modal.backgroundModalTail("tool-b")).toEqual([])

      const long = Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n")
      setStreamingToolText({ "tool-a": { content: "updated\n" }, "tool-b": { content: long } })
      expect(modal.backgroundModalTail("tool-a")).toEqual(["updated"])
      expect(modal.backgroundModalTail("tool-b")).toEqual(Array.from({ length: 12 }, (_, i) => `line-${i + 8}`))

      press("escape")
      modal.openBackgroundModal()
      expect(modal.backgroundModalTail("tool-b")).toBeUndefined()
      expect(dispatch).not.toHaveBeenCalled()
      expect(navigateToProcess).not.toHaveBeenCalled()
      dispose()
    })
  })
})

it("publishes /bg only after its descriptor arrives and adds no unpublished commands", () => {
  expect(buildCommandCatalog(() => "ctrl+x").map(spec => spec.id)).not.toContain("bg")
  expect(buildCommandCatalog(() => "ctrl+x", [BG_COMMAND]).map(spec => spec.id)).toEqual(["bg"])
})
