import { describe, expect, it, mock } from "bun:test"
import { createRoot } from "solid-js"
import { parseKeypress } from "@opentui/core"
import type { useSessionModal } from "../../../../../../../src/tui/hooks/overlays/modals/session/use-session-modal.js"
import { chatRowId } from "../../../../../../../src/tui/modals/session-picker/picker-rows.js"
import { createModal, LIST_PROJECT, mockClipboardCopy, pressCtrl, rowLabels, rowOf, session } from "../../../_session-modal-fixtures.js"

function firstSessionRow(hook: ReturnType<typeof useSessionModal>) {
  const row = hook.sessionModalResult().rows.find((resultRow) => resultRow.kind === "session")
  if (row?.kind !== "session") throw new Error("session row not rendered")
  return row
}
const settle = () => Bun.sleep(1)

describe("useSessionModal", () => {
  it("jumps to list boundaries with Command arrows and wraps with plain arrows", () => {
    createRoot((dispose) => {
      const { hook, modals } = createModal({
        sessions: [session({ id: "first" }), session({ id: "middle" }), session({ id: "last", lastUpdated: "2026-05-21T00:00:00.000Z" })],
      })
      hook.openSessionsModal()
      const rows = hook.sessionModalResult().rows
      const first = rows.findIndex((row) => row.kind === "session")
      const last = rows.findLastIndex((row) => row.kind === "session")
      const key = (sequence: string) => {
        const event = parseKeypress(sequence)
        if (!event) throw new Error("key sequence was not parsed")
        modals.input(event)
      }
      key("\u001b[1;9B")
      expect(hook.modalCursor()).toBe(last)
      key("\u001b[1;9B")
      expect(hook.modalCursor()).toBe(last)
      key("\u001b[B")
      expect(hook.modalCursor()).toBe(first)
      key("\u001b[A")
      expect(hook.modalCursor()).toBe(last)
      key("\u001b[1;9A")
      expect(hook.modalCursor()).toBe(first)
      key("\u001b[1;9A")
      expect(hook.modalCursor()).toBe(first)
      dispose()
    })
  })

  it("copies the selected session id and opens the same row on Enter", async () => {
    await createRoot(async (dispose) => {
      mockClipboardCopy.mockClear()
      const showToast = mock(() => {})
      const selected = session({ id: "chat-1" })
      const { hook, modals, openChat } = createModal({
        sessions: [selected],
        showToast,
      })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().map((action) => action.label)).toEqual(["rename", "mark unread", "copy session ID", "pin", "delete"])

      pressCtrl(modals, "y")
      await Promise.resolve()
      expect(mockClipboardCopy).toHaveBeenCalledWith("chat-1")

      modals.input({ name: "Enter" })
      await Promise.resolve()
      expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "chat-1", "chat-1", undefined)
      expect(modals.stack).toHaveLength(0)
      expect(showToast).toHaveBeenCalledWith({ message: "Session ID copied to clipboard", variant: "info" })
      dispose()
    })
  })

  it("opens an exact unlisted child id through detail activation without a catalog row or control dispatch", async () => {
    await createRoot(async (dispose) => {
      const showToast = mock(() => {})
      const { hook, modals, appService, openById } = createModal({
        sessions: [session({ id: "parent", childSessionIds: ["0a1b2c3d4e5f"] })],
        showToast,
      })

      hook.openSessionsModal()
      hook.handleSessionFilter("0a1b2c3d4e5f")
      expect(hook.sessionModalResult().rows).toEqual([])
      modals.input({ name: "return" })
      await Promise.resolve()

      expect(openById).toHaveBeenCalledWith("0a1b2c3d4e5f")
      expect(appService.dispatch).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("keeps an unmatched query editable without opening a session on Enter", async () => {
    await createRoot(async (dispose) => {
      const showToast = mock(() => {})
      const { hook, modals, appService, openById } = createModal({ sessions: [session({ id: "parent" })], showToast })

      hook.openSessionsModal()
      modals.paste("refactor auth")
      expect(hook.sessionModalResult().rows).toEqual([])
      modals.input({ name: "return" })
      await Promise.resolve()

      expect(openById).not.toHaveBeenCalled()
      expect(appService.dispatch).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()
      expect(modals.stack).toHaveLength(1)
      modals.input({ name: "backspace" })
      modals.input({ name: "left" })
      modals.input({ name: "backspace" })
      expect(hook.filterQuery()).toBe("refactor at")
      dispose()
    })
  })

  it("shows Interrupt before Close and dispatches ctrl+g for an admitted running chat", async () => {
    await createRoot(async (dispose) => {
      const { hook, modals, appService } = createModal({ sessions: [session({ id: "chat-running", lifecycleState: "active", activity: "generating", admittedActions: ["chat.interrupt", "session.delete"] })] })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().map((action) => action.key)).toEqual(["ctrl+e", "ctrl+t", "ctrl+y", "ctrl+g", "ctrl+x", "ctrl+p", "ctrl+d"])

      pressCtrl(modals, "g")
      await Promise.resolve()

      expect(appService.dispatch).toHaveBeenCalledWith({ type: "chat.interrupt", sessionId: "chat-running" })
      dispose()
    })
  })

  it("offers Resume, not Interrupt, for a chat whose row admits both while no turn runs", () => {
    createRoot((dispose) => {
      const { hook } = createModal({ sessions: [session({ id: "chat-interrupted", lifecycleState: "active", activity: "idle", admittedActions: ["chat.interrupt", "chat.resume", "session.delete"] })] })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().find((action) => action.key === "ctrl+r")?.label).toBe("resume")
      expect(hook.sessionModalActions().some((action) => action.label === "interrupt")).toBe(false)
      dispose()
    })
  })

  it("offers neither control for an idle listed row that carries no resume evidence, rather than a wrong Interrupt", () => {
    createRoot((dispose) => {
      const { hook } = createModal({ sessions: [session({ id: "chat-idle-listed", lifecycleState: "active", activity: "idle", admittedActions: ["chat.interrupt", "session.delete"] })] })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().some((action) => action.label === "interrupt")).toBe(false)
      expect(hook.sessionModalActions().some((action) => action.label === "resume")).toBe(false)
      dispose()
    })
  })

  it("offers ctrl+x for an active chat without turn controls and names a refusal", async () => {
    await createRoot(async (dispose) => {
      const showToast = mock(() => {})
      const { hook, modals, closeChat } = createModal({
        sessions: [session({ id: "chat-active", lifecycleState: "active" })],
        closeChat: async () => { throw new Error("refused") },
        showToast,
      })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().map((action) => action.key)).toEqual(["ctrl+e", "ctrl+t", "ctrl+y", "ctrl+x", "ctrl+p", "ctrl+d"])
      expect(hook.sessionModalActions().find((action) => action.key === "ctrl+x")?.label).toBe("close session")

      pressCtrl(modals, "x")
      await Bun.sleep(1)

      expect(closeChat).toHaveBeenCalledWith(LIST_PROJECT, "chat-active")
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Close failed"), variant: "error" }))
      dispose()
    })
  })

  it("closes on escape and ctrl+s", () => {
    createRoot((dispose) => {
      const { hook, modals } = createModal({ sessions: [session({ id: "s1" })] })

      hook.openSessionsModal()
      modals.input({ name: "escape" })
      expect(modals.stack).toHaveLength(0)

      hook.openSessionsModal()
      modals.input({ name: "s", ctrl: true })
      expect(modals.stack).toHaveLength(0)
      dispose()
    })
  })

  it("types every letter into the search box while a row is selected, and acts on none", () => {
    createRoot((dispose) => {
      const { hook, modals, appService } = createModal({ sessions: [session({ id: "chat-1", title: "Dim land", lifecycleState: "active", admittedActions: ["chat.resume", "session.delete"] })] })

      hook.openSessionsModal()
      expect(hook.sessionModalActions()).not.toEqual([])
      for (const text of "dim_land") {
        const event = parseKeypress(text)
        if (!event) throw new Error("key sequence was not parsed")
        modals.input(event)
      }

      expect(hook.filterQuery()).toBe("dim_land")
      expect(rowLabels(hook)).toEqual(["Recent", "chat-1"])
      expect(hook.modalConfirmDelete()).toBeUndefined()
      expect(hook.renameState()).toBeUndefined()
      expect(appService.dispatch).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("routes row shortcuts instead of editing the active filter", async () => {
    await createRoot(async (dispose) => {
      const query = "chat"
      mockClipboardCopy.mockClear()
      const showToast = mock(() => {})
      const { hook, modals, appService, openChat, closeChat } = createModal({
        showToast,
        dispatch: async command => command.type === "chat.resume" ? { ok: true, nothingToResume: true } : { ok: true },
        sessions: [
          session({ id: "chat-running", title: "Running chat", lifecycleState: "active", activity: "generating", admittedActions: ["chat.interrupt", "session.delete"], lastUpdated: "2026-05-22T00:02:00.000Z" }),
          session({ id: "chat-paused", title: "Paused chat", admittedActions: ["chat.resume", "session.delete"], lastUpdated: "2026-05-22T00:01:00.000Z" }),
        ],
      })
      const select = (id: string) => hook.selectModalItem(rowOf(hook, id))
      hook.openSessionsModal()
      hook.handleSessionFilter(query)

      select("chat-paused")
      expect(hook.sessionModalActions().map((action) => `${action.key} ${action.label}`)).toEqual(["ctrl+e rename", "ctrl+t mark unread", "ctrl+y copy session ID", "ctrl+r resume", "ctrl+p pin", "ctrl+d delete"])
      pressCtrl(modals, "y")
      expect(mockClipboardCopy).toHaveBeenCalledWith("chat-paused")
      pressCtrl(modals, "r")
      expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "chat-paused", "Paused chat", undefined)
      expect(appService.dispatch).toHaveBeenCalledWith({ type: "chat.resume", sessionId: "chat-paused" })
      await Bun.sleep(0)
      expect(showToast).toHaveBeenCalledWith({ message: "Nothing to resume.", variant: "info", duration: 8000 })

      hook.openSessionsModal()
      hook.handleSessionFilter(query)
      select("chat-running")
      pressCtrl(modals, "x")
      expect(closeChat).toHaveBeenCalledWith(LIST_PROJECT, "chat-running")
      pressCtrl(modals, "e")
      expect(hook.renameState()?.sessionId).toBe("chat-running")
      modals.input({ name: "escape" })
      expect(hook.filterQuery()).toBe(query)
      pressCtrl(modals, "d")
      expect(hook.modalConfirmDelete()).toBe(chatRowId(LIST_PROJECT, "chat-running"))
      expect(appService.dispatch).not.toHaveBeenCalledWith({ type: "session.delete", sessionId: "chat-running" })
      pressCtrl(modals, "d")
      expect(appService.dispatch).toHaveBeenCalledWith({ type: "session.delete", sessionId: "chat-running" })
      pressCtrl(modals, "g")
      expect(appService.dispatch).toHaveBeenCalledWith({ type: "chat.interrupt", sessionId: "chat-running" })
      await Promise.resolve()
      dispose()
    })
  })

  it("edits the filter with Backspace and Delete while a matching row is selected", () => {
    createRoot((dispose) => {
      const { hook, modals } = createModal({ sessions: [session({ id: "alpha", title: "Alpha" })] })
      hook.openSessionsModal()
      const key = (sequence: string) => {
        const event = parseKeypress(sequence)
        if (!event) throw new Error("key sequence was not parsed")
        modals.input(event)
      }

      for (const text of ["a", "l", "p", "h"]) key(text)
      expect(rowLabels(hook)).toEqual(["Recent", "alpha"])
      key("\x7f")
      expect(hook.filterQuery()).toBe("alp")
      key("\x08")
      expect(hook.filterQuery()).toBe("al")
      key("\u001b[D")
      key("\u001b[3~")
      expect(hook.filterQuery()).toBe("a")
      dispose()
    })
  })

  it("routes editing and paste through separate filter and rename editors", () => {
    createRoot((dispose) => {
      const { hook, modals, appService } = createModal({ sessions: [session({ id: "alpha", title: "Alpha description", shortTitle: "Alpha" })] })

      hook.openSessionsModal()
      pressCtrl(modals, "e")
      expect(hook.renameState()?.field).toBe("title")
      modals.input({ name: "tab" })
      modals.input({ name: "left" })
      expect(modals.paste("X")).toBe(true)

      expect(hook.renameState()?.shortTitle).toBe("AlphXa")
      expect(hook.renameState()?.title).toBe("Alpha description")
      expect(hook.filterQuery()).toBe("")

      modals.input({ name: "enter" })
      expect(appService.dispatch).toHaveBeenCalledWith({ type: "session.rename", sessionId: "alpha", shortTitle: "AlphXa" })
      pressCtrl(modals, "e")
      modals.input({ name: "a", super: true })
      modals.paste("A description longer than the generated title limit of forty-six characters")
      modals.input({ name: "enter" })
      expect(appService.dispatch).toHaveBeenLastCalledWith({ type: "session.rename", sessionId: "alpha", title: "A description longer than the generated title limit of forty-six characters" })
      pressCtrl(modals, "e")
      modals.input({ name: "tab" })
      modals.input({ name: "a", super: true })
      modals.paste("12345678901234567890")
      modals.input({ name: "enter" })
      expect(appService.dispatch).toHaveBeenLastCalledWith({ type: "session.rename", sessionId: "alpha", shortTitle: "12345678901234" })
      pressCtrl(modals, "e")
      modals.input({ name: "escape" })
      expect(modals.paste("query")).toBe(true)
      expect(hook.renameState()).toBeUndefined()
      expect(hook.filterQuery()).toBe("query")
      dispose()
    })
  })

  for (const method of ["typing", "pasting"]) it(`keeps the tab draft intact when ${method} and fits it on submit`, () => {
    createRoot((dispose) => {
      const { hook, modals, appService } = createModal({ sessions: [session({ id: "alpha", shortTitle: "Alpha" })] })
      hook.openSessionsModal()
      pressCtrl(modals, "e")
      modals.input({ name: "tab" })
      modals.input({ name: "a", super: true })
      const draft = "Faster Checkout Page"
      if (method === "pasting") modals.paste(draft)
      else for (const character of draft) {
        const event = parseKeypress(character)
        if (!event) throw new Error("key sequence was not parsed")
        modals.input(event)
      }
      modals.input({ name: "left", shift: true })
      expect(hook.renamePresentation("shortTitle")).toMatchObject({
        value: draft, cursor: 19, selection: { start: 19, end: 20 },
      })
      modals.input({ name: "enter" })
      expect(appService.dispatch).toHaveBeenCalledWith({ type: "session.rename", sessionId: "alpha", shortTitle: "Faster" })
      dispose()
    })
  })

  it("starts rename with the effective compact title when a stored title is absent or empty", () => {
    for (const shortTitle of [undefined, ""]) createRoot((dispose) => {
      const { hook, modals } = createModal({ sessions: [session({ id: "alpha", title: "Original description", shortTitle })] })
      hook.openSessionsModal()
      pressCtrl(modals, "e")
      expect(hook.renameState()?.shortTitle).toBe("Original")
      expect(hook.renameState()?.title).toBe("Original description")
      dispose()
    })
  })

  it("lists only the chat parent without expanding its workflow and subagent ids", () => {
    createRoot((dispose) => {
      const parent = session({ id: "parent", childSessionIds: ["child-1", "child-2", "workflow"], lastUpdated: "2026-05-22T00:06:00.000Z" })
      const { hook, modals, openChat } = createModal({ sessions: [parent] })

      hook.openSessionsModal()
      expect(rowLabels(hook)).toEqual(["Recent", "parent"])
      modals.input({ name: "down" })
      modals.input({ name: "enter" })
      expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "parent", "parent", undefined)
      dispose()
    })
  })

  it("opens the single unhighlighted picker row matching an exact session id", async () => {
    await createRoot(async (dispose) => {
      try {
        const selected = session({ id: "beta-id" })
        const { hook, openChat } = createModal({ sessions: [session({ id: "alpha-id" }), selected] })

        hook.openSessionsModal()
        hook.handleSessionFilter("  beta-id  ")

        expect(rowLabels(hook)).toEqual(["Recent", "beta-id"])
        expect(hook.sessionModalResult().effectiveHighlightQuery).toBe("")
        hook.activateRow(hook.sessionModalResult().rows.indexOf(firstSessionRow(hook)))
        await Promise.resolve()

        expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "beta-id", "beta-id", undefined)
      } finally {
        dispose()
      }
    })
  })

  it("matches sessions whose title, short title, or id has a word that each typed word starts, and keeps group headings", () => {
    createRoot((dispose) => {
      const { hook } = createModal({ sessions: [
        session({ id: "0a1b2c3d4e5f", title: "Delay subagent spawn", lastUpdated: "2026-05-22T00:03:00.000Z" }),
        session({ id: "9f8e7d6c5b4a", title: "Lead agent trial", lastUpdated: "2026-05-22T00:02:00.000Z" }),
        session({ id: "1234abcd5678", title: "Untitled work", shortTitle: "Kafka lag", lastUpdated: "2026-05-22T00:01:00.000Z" }),
      ] })

      hook.openSessionsModal()
      hook.handleSessionFilter("lead agent")
      expect(rowLabels(hook)).toEqual(["Recent", "9f8e7d6c5b4a"])
      expect(hook.sessionModalResult().effectiveHighlightQuery).toBe("lead agent")
      hook.handleSessionFilter("a")
      expect(rowLabels(hook)).toEqual(["Recent", "9f8e7d6c5b4a"])
      hook.handleSessionFilter("kaf")
      expect(rowLabels(hook)).toEqual(["Recent", "1234abcd5678"])
      hook.handleSessionFilter("0a1b")
      expect(rowLabels(hook)).toEqual(["Recent", "0a1b2c3d4e5f"])
      hook.handleSessionFilter("s")
      expect(rowLabels(hook)).toEqual(["Recent", "0a1b2c3d4e5f"])
      dispose()
    })
  })

  it("lists unreadable sessions under a trailing header and refuses to open them", async () => {
    await createRoot(async (dispose) => {
      const { hook, modals, openChat } = createModal({
        sessions: [session({ id: "good" })],
        errors: [{ sessionId: "broken", scope: "metadata", reason: "bad created fact" }],
      })

      hook.openSessionsModal()
      expect(rowLabels(hook)).toEqual(["Recent", "good", "", "Unreadable", "corrupt:broken"])

      modals.input({ name: "down" })
      expect(hook.modalCursor()).toBe(4)
      modals.input({ name: "enter" })
      await Promise.resolve()

      expect(openChat).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("offers only copy and delete for a corrupt session and requires a second ctrl+d", async () => {
    await createRoot(async (dispose) => {
      const { hook, modals, appService } = createModal({
        sessions: [],
        errors: [{ sessionId: "broken", scope: "metadata", reason: "bad created fact" }],
      })

      hook.openSessionsModal()
      expect(hook.sessionModalActions().map((action) => [action.key, action.label])).toEqual([
        ["ctrl+y", "copy session ID"],
        ["ctrl+d", "delete"],
      ])
      pressCtrl(modals, "d")
      expect(appService.dispatch).not.toHaveBeenCalled()

      expect(hook.modalConfirmDelete()).toBe(chatRowId(LIST_PROJECT, "broken"))
      pressCtrl(modals, "d")
      await Promise.resolve()

      expect(appService.dispatch).toHaveBeenCalledWith({ type: "session.delete", sessionId: "broken" })
      dispose()
    })
  })

  it("keeps the list with its search while a chat opens, leaves a newer modal alone, and says why the open failed", async () => {
    await createRoot(async (dispose) => {
      const opening = Promise.withResolvers<void>()
      const showToast = mock(() => {})
      const { hook, modals } = createModal({ sessions: [session({ id: "s1", title: "Session One" })], openChat: () => opening.promise, showToast })

      hook.openSessionsModal()
      modals.paste("One")
      modals.input({ name: "enter" })
      expect([hook.isOpen(), hook.filterQuery()]).toEqual([true, "One"])
      const newer = modals.replace("newer-modals")
      opening.reject(new Error("activation failed"))
      await settle()

      expect(newer.isOpen()).toBe(true)
      expect(showToast).toHaveBeenCalledWith({ message: "Open failed for Session One: activation failed", variant: "error" })
      dispose()
    })
  })

  it("removes the tab of a chat once the runtime deleted it, and keeps it when the runtime refuses", async () => {
    await createRoot(async (dispose) => {
      const answers: ({ ok: true } | { ok: false; error: string })[] = [{ ok: false, error: "refused" }, { ok: true }]
      const toasts: string[] = []
      const showToast = ({ message, variant }: { message: string; variant: string }) => { toasts.push(`${variant}: ${message}`) }
      const { hook, modals, removeTab } = createModal({ sessions: [session({ id: "front", title: "Front" })], foregroundId: "front", dispatch: async () => answers.shift() ?? { ok: true }, showToast })
      hook.openSessionsModal()
      for (const removed of [0, 1]) {
        pressCtrl(modals, "d")
        pressCtrl(modals, "d")
        await settle()
        expect(removeTab).toHaveBeenCalledTimes(removed)
      }
      expect(removeTab).toHaveBeenCalledWith(LIST_PROJECT, "front")
      expect(toasts).toEqual(["error: Delete failed for Front: refused", "info: Session deleted: Front"])
      expect(modals.stack).toHaveLength(1)
      dispose()
    })
  })

  it("names the deleted session and leaves a newer modal's cursor alone", async () => {
    await createRoot(async (dispose) => {
      const deletion = Promise.withResolvers<{ ok: true }>()
      const showToast = mock(() => {})
      const { hook, modals } = createModal({
        sessions: [
          session({ id: "first", title: "First", lastUpdated: "2026-05-22T00:02:00.000Z" }),
          session({ id: "second", title: "Second", lastUpdated: "2026-05-22T00:01:00.000Z" }),
        ],
        dispatch: (command) => command.type === "session.delete" ? deletion.promise : Promise.resolve({ ok: true as const }),
        showToast,
      })

      hook.openSessionsModal()
      pressCtrl(modals, "d")
      pressCtrl(modals, "d")

      hook.openSessionsModal()
      modals.input({ name: "down" })
      const cursorOfNewerModal = hook.modalCursor()

      deletion.resolve({ ok: true })
      await Promise.resolve()
      await Promise.resolve()

      expect(hook.modalCursor()).toBe(cursorOfNewerModal)
      expect(showToast).toHaveBeenCalledWith({ message: "Session deleted: First", variant: "info" })
      dispose()
    })
  })
})
