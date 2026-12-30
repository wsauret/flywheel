import { describe, expect, it, mock } from "bun:test"
import { createRoot } from "solid-js"
import { chatRowId } from "../../../../../../../src/tui/modals/session-picker/picker-rows.js"
import { createModal, LIST_PROJECT, mockClipboardCopy, pressCtrl, rowLabels, session } from "../../../_session-modal-fixtures.js"

describe("useSessionModal search by what was said", () => {
  const sessions = [session({ id: "alpha", title: "Kafka pipeline" }), session({ id: "beta", title: "Other work" }), session({ id: "gamma", title: "Third" })]
  const found = (sessionId: string) => ({ sessionId, entryId: `entry-${sessionId}`, snippet: "the [kafka] lag" })
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1))
  const type = (modals: ReturnType<typeof createModal>["modals"], text: string) => { for (const name of text) modals.input({ name, raw: name }) }

  it.each([false, true])("waits for a message unless the person selects the project offer (arrow: %s)", async (navigate) => {
    await createRoot(async (dispose) => {
      try {
        const answer = Promise.withResolvers<{ chats: ReturnType<typeof found>[] }>()
        const add = mock(async () => ({ kind: "added", project: "tools" } as const))
        const { hook, modals, openChat } = createModal({
          sessions: sessions.slice(1),
          chatSearch: async ({ request }) => request.query ? answer.promise : { chats: [] },
          offers: { read: async () => [{ kind: "new", id: "tools", name: "kafka-tools" }], add },
        })
        hook.openSessionsModal()
        type(modals, "ka")
        await pause()
        type(modals, "fka")
        const selected = () => hook.sessionModalResult().rows[hook.modalCursor()]?.kind
        expect(hook.sessionModalResult().rows.some(row => row.kind === "offer")).toBe(true)
        expect(selected()).not.toBe("offer")
        if (navigate) modals.input({ name: "down" })
        else modals.input({ name: "return" })
        expect(add).not.toHaveBeenCalled()
        answer.resolve({ chats: [found("beta")] })
        await pause()
        expect(selected()).toBe(navigate ? "offer" : "found")
        modals.input({ name: "return" })
        if (navigate) expect(add).toHaveBeenCalledTimes(1)
        else expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "beta", "Other work", "entry-beta")
      } finally {
        dispose()
      }
    })
  })

  it("shows titles first, then offers actions and opens the selected message match", async () => {
    await createRoot(async (dispose) => {
      try {
        mockClipboardCopy.mockClear()
        const chatSearch = mock(async ({ request }: { request: { query: string } }) => ({
          chats: request.query === "kafka" ? [found("beta"), found("alpha"), found("gamma")] : [],
        }))
        const { hook, modals, openChat } = createModal({ sessions, chatSearch })
        hook.openSessionsModal()
        // Opening catches up the message index with a blank search, which finds nothing.
        expect(chatSearch).toHaveBeenCalledTimes(1)
        expect(chatSearch).toHaveBeenCalledWith({ type: "chatSearch", request: { query: "", exclude: [] } })

        type(modals, "kafka")
        expect(rowLabels(hook)).toEqual(["Recent", "alpha"])
        expect(chatSearch).toHaveBeenCalledTimes(1)
        await pause()

        expect(chatSearch).toHaveBeenCalledTimes(2)
        expect(chatSearch).toHaveBeenLastCalledWith({ type: "chatSearch", request: { query: "kafka", exclude: ["alpha"] } })
        expect(rowLabels(hook)).toEqual(["Recent", "alpha", "", "In messages", "found:beta", "found:gamma"])
        expect(hook.modalCursor()).toBe(1)

        modals.input({ name: "down" })
        expect(hook.sessionModalResult().rows[hook.modalCursor()]?.kind).toBe("found")
        expect(hook.sessionModalActions().map((action) => action.label)).toEqual(["rename", "mark unread", "copy session ID", "pin", "delete"])

        pressCtrl(modals, "y")
        expect(mockClipboardCopy).toHaveBeenCalledWith("beta")

        modals.input({ name: "backspace" })
        expect(hook.filterQuery()).toBe("kafk")
        modals.input({ name: "down" })
        modals.input({ name: "return" })
        await pause()

        expect(openChat).toHaveBeenCalledWith(LIST_PROJECT, "beta", "Other work", "entry-beta")
        expect(chatSearch).toHaveBeenCalledTimes(2)
      } finally {
        dispose()
      }
    })
  })

  it("cancels a search that a later query replaced, and drops its answer", async () => {
    await createRoot(async (dispose) => {
      const answers = new Map<string, PromiseWithResolvers<{ chats: ReturnType<typeof found>[] }>>()
      const chatSearch = mock(({ request }: { request: { query: string } }) => {
        const answer = Promise.withResolvers<{ chats: ReturnType<typeof found>[] }>()
        answers.set(request.query, answer)
        return answer.promise
      })
      const { hook, modals, querySignals } = createModal({ sessions, chatSearch })
      hook.openSessionsModal()

      type(modals, "kaf")
      await pause()
      type(modals, "k")
      await pause()
      const [replaced, current] = querySignals.slice(-2)
      expect(replaced?.aborted).toBe(true)
      expect(current?.aborted).toBe(false)
      answers.get("kafk")?.resolve({ chats: [found("gamma")] })
      await pause()
      answers.get("kaf")?.resolve({ chats: [found("beta")] })
      await pause()

      expect(rowLabels(hook)).toEqual(["Recent", "alpha", "", "In messages", "found:gamma"])
      dispose()
    })
  })

  it("keeps the last answer's rows and selection while a newer query waits, says it searches only with nothing to show, and clears on failure", async () => {
    await createRoot(async (dispose) => {
      const answers = new Map<string, PromiseWithResolvers<{ chats: ReturnType<typeof found>[] }>>()
      const chatSearch = mock(({ request }: { request: { query: string } }) => {
        const answer = Promise.withResolvers<{ chats: ReturnType<typeof found>[] }>()
        answers.set(request.query, answer)
        return answer.promise
      })
      const { hook, modals } = createModal({ sessions, chatSearch })
      hook.openSessionsModal()

      type(modals, "lags")
      expect(rowLabels(hook)).toEqual([])
      expect(hook.sessionModalResult().searchingMessages).toBe(true)
      await pause()
      answers.get("lags")?.resolve({ chats: [found("beta")] })
      await pause()
      expect(rowLabels(hook)).toEqual(["In messages", "found:beta"])
      expect(hook.sessionModalResult().searchingMessages).toBe(false)

      modals.input({ name: "backspace" })
      expect(rowLabels(hook)).toEqual(["In messages", "found:beta"])
      expect(hook.sessionModalResult().rows[hook.modalCursor()]?.id).toBe(chatRowId(LIST_PROJECT, "beta"))
      await pause()
      answers.get("lag")?.resolve({ chats: [found("gamma"), found("beta")] })
      await pause()
      expect(rowLabels(hook)).toEqual(["In messages", "found:gamma", "found:beta"])
      expect(hook.sessionModalResult().rows[hook.modalCursor()]?.id).toBe(chatRowId(LIST_PROJECT, "beta"))

      type(modals, "x")
      expect(rowLabels(hook)).toEqual(["In messages", "found:gamma", "found:beta"])
      await pause()
      answers.get("lagx")?.reject(new Error("index closed"))
      await pause()
      expect(rowLabels(hook)).toEqual(["Try again"])
      expect(hook.sessionModalResult().searchingMessages).toBe(false)

      // The same words, asked again after a failure, search again.
      type(modals, " ")
      await pause()
      answers.get("lagx")?.resolve({ chats: [found("beta")] })
      await pause()
      expect(rowLabels(hook)).toEqual(["In messages", "found:beta"])

      for (let left = 5; left > 0; left--) modals.input({ name: "backspace" })
      expect(rowLabels(hook)).not.toContain("In messages")
      expect(hook.sessionModalResult().searchingMessages).toBe(false)
      dispose()
    })
  })

  it("keeps found rows while the query goes on with a word too short to search, and drops them for a new short query", async () => {
    await createRoot(async (dispose) => {
      const { hook, modals } = createModal({ sessions, chatSearch: async ({ request }: { request: { query: string } }) => ({ chats: request.query === "lags" ? [found("beta")] : [] }) })
      hook.openSessionsModal()
      type(modals, "lags")
      await pause()
      expect(rowLabels(hook)).toEqual(["In messages", "found:beta"])
      hook.handleSessionFilter("lags x")
      expect(rowLabels(hook)).toEqual(["In messages", "found:beta"])
      hook.handleSessionFilter("zz")
      expect(rowLabels(hook)).toEqual([])
      dispose()
    })
  })
})
