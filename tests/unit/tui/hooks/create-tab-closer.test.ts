import { describe, expect, it, mock } from "bun:test"
import { createComputed, createRoot } from "solid-js"
import type { FrontendMutation, MutationResult, SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { runtimeDispatch } from "../../../helpers/runtime-dispatch.js"
import { createTabCloser } from "../../../../src/tui/hooks/create-tab-closer.js"
import type { TerminalTab } from "../../../../src/tui/hooks/create-tabs.js"
import { createTerminalPlaces, samePlace, tabKey } from "../../../../src/tui/terminal/terminal-places.js"
import { chat, opening, placed, PROJECT } from "../../../helpers/terminal-places.js"

function tab(id: string, overrides: Partial<TerminalTab> = {}): TerminalTab {
  return {
    ...placed(chat(id)),
    id,
    title: "Chat",
    isForeground: false,
    isBusy: false,
    ...overrides,
  }
}

function catalogRow(id: string): SessionCatalogRow {
  return {
    id,
    kind: "chat",
    title: "History",
    lifecycleState: "inactive",
    notices: [],
    inputMode: { kind: "chat" },
    lastUpdated: "2026-06-24T00:00:00.000Z",
    executionCwd: "/workspace",
    totalsLoading: true,
  }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A runtime dispatch that records each session close and answers it through `answer`. */
function recordingDispatch(answer: () => Promise<MutationResult>) {
  const commands = mock((_command: FrontendMutation) => answer())
  return { dispatch: runtimeDispatch({ "session.close": commands }), commands }
}

/** A closer over the terminal's own tab list, which holds `tabs` with the
 *  foreground one in front, and every step that reaches an owner, in order. */
function makeCloser(
  tabs: readonly TerminalTab[],
  dispatchImpl: () => Promise<MutationResult>,
  overrides: { readonly startChat?: () => Promise<void> } = {},
) {
  const calls: string[] = []
  const { dispatch, commands } = recordingDispatch(async () => {
    calls.push("dispatch")
    return await dispatchImpl()
  })
  const showToast = mock((toast: { message: string }) => { calls.push(`toast:${toast.message}`) })
  const front = tabs.find((row) => row.isForeground)
  const places = createTerminalPlaces({ front: { project: front?.project ?? PROJECT, target: front?.target }, tabs })
  const open = () => places.tabs().flatMap((held) => tabs.filter((row) => samePlace(row, held)))
  const { closeTab, closeChat } = createTabCloser({
    tabs: open,
    places: {
      front: places.front,
      setFront: places.setFront,
      close: (key) => { calls.push(`close:${tabs.find((row) => tabKey(row) === key)?.id}`); places.close(key) },
    },
    bring: (next) => { calls.push(`foreground:${tabs.find((row) => samePlace(row, next))?.id}`); places.setFront(next) },
    startChat: overrides.startChat ?? (async (project) => { calls.push(`startChat:${project}`) }),
    owner: () => ({
      appService: { dispatch },
      view: () => ({
        clearDraft: (key) => { calls.push(`clear:${key}`) },
        seedSessionCatalogRow: (row) => { calls.push(`seed:${row.id}:${row.lifecycleState}`) },
      }),
      showToast,
    }),
  })
  return {
    closeTab: (id: string) => { closeTab(tabs.find((row) => row.id === id)!) },
    closeChat: (id: string) => closeChat(PROJECT, id),
    calls, dispatch: commands, showToast, places,
  }
}

describe("createTabCloser", () => {
  it("publishes pending removal and adjacent focus in one local update", () => {
    createRoot((dispose) => {
      const { closeTab, places, dispatch } = makeCloser([tab("pending", { target: opening("pending"), isForeground: true }), tab("durable")], async () => ({ ok: true }))
      const frames: Array<{ readonly tabs: number; readonly front: unknown }> = []
      createComputed(() => { frames.push({ tabs: places.tabs().length, front: places.front().target }) })
      closeTab("pending")
      expect(frames).toEqual([{ tabs: 2, front: opening("pending") }, { tabs: 1, front: chat("durable") }])
      expect(dispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("closes a pending row locally and clears its draft after adjacent mixed-tab focus", async () => {
    const h = makeCloser([
      tab("opening", { target: opening("opening"), isForeground: true }),
      tab("next", { target: opening("next") }),
    ], async () => ({ ok: true }))
    h.closeTab("opening")
    await settle()
    expect(h.calls).toEqual(["close:opening", "foreground:next", "clear:opening"])
    expect(h.dispatch).not.toHaveBeenCalled()
  })

  it("closes the last pending row without a runtime close", async () => {
    const h = makeCloser([tab("opening", { target: opening("opening"), title: "Opening", isForeground: true })], async () => ({ ok: true }))
    h.closeTab("opening")
    await settle()
    expect(h.calls).toEqual(["close:opening", `startChat:${PROJECT}`, "clear:opening"])
    expect(h.dispatch).not.toHaveBeenCalled()
  })

  it("removes the tab first, asks the runtime to close the chat at rest, and keeps the answered row in the local catalog", async () => {
    const inactiveRow = catalogRow("chat-1")
    const { closeTab, calls, dispatch } = makeCloser(
      [tab("chat-1"), tab("chat-2", { isForeground: true })],
      async () => ({ ok: true as const, sessionId: "chat-1", sessionCatalogRow: inactiveRow }),
    )

    closeTab("chat-1")
    await settle()

    expect(dispatch).toHaveBeenCalledWith({ type: "session.close", sessionId: "chat-1", atRest: true })
    expect(calls).toEqual(["close:chat-1", "dispatch", "seed:chat-1:inactive"])
  })

  // The incident case: a poisoned session whose runtime close is refused must
  // still lose its tab. Closing a tab is UI intent and structurally
  // unrefusable; the backend failure surfaces as a toast only.
  it("closes the tab even when the runtime close fails", async () => {
    const { closeTab, calls, showToast } = makeCloser(
      [tab("chat-1"), tab("chat-2", { isForeground: true })],
      async () => ({ ok: false as const, error: "Unable to close session chat-1" }),
    )

    closeTab("chat-1")
    await settle()

    expect(calls).toEqual(["close:chat-1", "dispatch", "toast:Unable to close session chat-1"])
    expect(showToast).toHaveBeenCalledWith({ message: "Unable to close session chat-1", variant: "error" })
  })

  it("switches to the adjacent tab when the foreground closes, even when the runtime close fails", async () => {
    const { closeTab, calls } = makeCloser(
      [tab("chat-1", { isForeground: true }), tab("chat-2")],
      async () => { throw new Error("runtime unreachable") },
    )

    closeTab("chat-1")
    await settle()

    expect(calls).toEqual(["close:chat-1", "foreground:chat-2", "dispatch", "toast:runtime unreachable"])
  })

  it("starts a fresh chat when the last tab's foreground closes", async () => {
    const { closeTab, calls } = makeCloser(
      [tab("chat-1", { isForeground: true })],
      async () => ({ ok: true as const, sessionId: "chat-1" }),
    )

    closeTab("chat-1")
    await settle()

    expect(calls).toEqual(["close:chat-1", `startChat:${PROJECT}`, "dispatch"])
  })

  // The two chains are independent: a broken foreground fallback must not
  // prevent the runtime close (which would leak the session), and vice versa.
  it("still dispatches the runtime close when the fresh chat fails", async () => {
    const { closeTab, calls } = makeCloser(
      [tab("chat-1", { isForeground: true })],
      async () => ({ ok: true as const, sessionId: "chat-1" }),
      { startChat: async () => { throw new Error("start failed") } },
    )

    closeTab("chat-1")
    await settle()

    expect(calls).toEqual(["close:chat-1", "dispatch", "toast:start failed"])
  })

  it("closes a sole New Chat tab that is busy", async () => {
    const { closeTab, calls } = makeCloser(
      [tab("chat-1", { isForeground: true, title: "New session", isBusy: true })],
      async () => ({ ok: true as const, sessionId: "chat-1" }),
    )

    closeTab("chat-1")
    await settle()

    expect(calls).toEqual(["close:chat-1", `startChat:${PROJECT}`, "dispatch"])
  })

  // Close chat ends the work now, then its tab goes with the same foreground
  // fallback, even a sole idle New Chat, because the close removed that chat.
  it("keeps the sole idle New Chat on tab close but removes it after an explicit chat close", async () => {
    const { closeTab, closeChat, calls, dispatch } = makeCloser(
      [tab("chat-1", { isForeground: true, title: "New session" })],
      async () => ({ ok: true as const, sessionId: "chat-1", sessionCatalogRow: catalogRow("chat-1") }),
    )

    closeTab("chat-1")
    await settle()
    expect(calls).toEqual([])
    expect(dispatch).not.toHaveBeenCalled()

    await closeChat("chat-1")
    await settle()

    expect(dispatch.mock.calls[0]?.[0]).toEqual({ type: "session.close", sessionId: "chat-1" })
    expect(calls).toEqual(["dispatch", "seed:chat-1:inactive", "close:chat-1", `startChat:${PROJECT}`])
  })

  it("goes to the neighbour of any project, and starts the last chat's successor in the project of the closed one", async () => {
    const other = "/scratch/other"
    const h = makeCloser([
      tab("same", { isForeground: true }),
      tab("twin", { ...placed(chat("same"), other) }),
    ], async () => ({ ok: true as const, sessionId: "same" }))

    h.closeTab("same")
    expect(h.places.front()).toMatchObject({ project: other, target: chat("same") })
    expect(h.places.tabs().map((row) => row.project)).toEqual([other])

    h.closeTab("twin")
    expect(h.places.front()).toEqual({ project: other, target: undefined })
    expect(h.calls.filter((call) => call.startsWith("startChat"))).toEqual([`startChat:${other}`])
  })

  it("keeps the tab of a chat whose close the runtime refused", async () => {
    const { closeChat, calls } = makeCloser([tab("chat-1", { isForeground: true }), tab("chat-2")], async () => ({ ok: false as const, error: "refused" }))

    await expect(closeChat("chat-1")).rejects.toThrow("refused")

    expect(calls).toEqual(["dispatch"])
  })
})
