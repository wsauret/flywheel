import { describe, expect, it, mock } from "bun:test"
import { Effect, Layer } from "effect"
import { createRoot, createSignal } from "solid-js"
import { createMessageSearch } from "../../../../../../../src/tui/hooks/overlays/modals/session/create-message-search.js"
import { chatRowId } from "../../../../../../../src/tui/modals/session-picker/picker-rows.js"
import { errorMessage } from "../../../../../../../src/infra/diagnostics/error-message.js"
import { createRuntimeConnection } from "../../../../../../../src/protocol/client/runtime/connection.js"
import { RuntimeLaneLost, RuntimeSilent } from "../../../../../../../src/protocol/client/runtime/connection-failures.js"
import { createContentSearch, type ContentAnswer, type ContentSearchClient } from "../../../../../../../src/protocol/client/session/session-search.js"
import { RuntimeCallTimeout } from "../../../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { AccountAttachFailedError, type FrontendEvent, type RuntimeTransportHealth } from "../../../../../../../src/protocol/runtime/app-service-types.js"
import { takeTimers } from "../../../../../../helpers/fake-clock.js"
import { fakeLanes } from "../../../../../../helpers/fake-lanes.js"
import { feedProject } from "../../../../../../helpers/feed-projects.js"
import { brokenReadingRule, type DrivenReading, type ReadingRuntime } from "../../../../../../helpers/reading-orders.js"
import { runtimeQuery } from "../../../../../../helpers/runtime-dispatch.js"
import { servedRuntime, waitFor } from "../../../../../protocol/client/runtime/_connection-fixtures.js"
import { createModal, LIST_PROJECT, mockClipboardCopy, pressCtrl, rowLabels, session } from "../../../_session-modal-fixtures.js"

/** The message search of one project. A choice is a query. */
function messageSearch({ client, read }: ReadingRuntime): DrivenReading {
  return createRoot((dispose) => {
    const [query, setQuery] = createSignal("")
    const search = createMessageSearch({
      client: () => ({ ...client, query: runtimeQuery({ chatSearch: ({ request }) => request.query === "" ? { chats: [] }
        : read(request.query === "alpha" ? "A" : "B", ({ text }) => ({ chats: [{ sessionId: text, entryId: "entry", snippet: "" }] })) }) }),
      query, projects: () => [feedProject("project", [])], titleMatches: () => [],
    })
    search.start(["project"])
    const result = () => search.results()[0]
    return {
      choose(scope) { setQuery(scope === "A" ? "alpha" : "beta"); search.update() },
      retry: () => search.update("project"),
      shown() {
        const [chat] = result()?.chats ?? []
        const issue = result()?.issue
        return { content: chat && { text: chat.sessionId, current: !result()?.searching }, failure: issue?.kind === "failed" ? issue.cause : undefined }
      },
      dispose() { search.stop(); dispose() },
    }
  })
}

describe("useSessionModal search by what was said", () => {
  it("keeps the rules of a reading in every short order of events", async () => {
    expect(await brokenReadingRule(messageSearch)).toBeUndefined()
  })

  const sessions = [session({ id: "alpha", title: "Kafka pipeline" }), session({ id: "beta", title: "Other work" }), session({ id: "gamma", title: "Third" })]
  const found = (sessionId: string) => ({ sessionId, entryId: `entry-${sessionId}`, snippet: "the [kafka] lag" })
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1))
  const type = (modals: ReturnType<typeof createModal>["modals"], text: string) => { for (const name of text) modals.input({ name, raw: name }) }

  it("says nothing of a silent runtime, and searches again on the same lane", async () => {
    using timers = takeTimers()
    const answers: (ContentAnswer | undefined)[] = []
    const asked: PromiseWithResolvers<{ chats: ReturnType<typeof found>[] }>[] = []
    const search = createContentSearch({
      client: () => ({ onLane: fakeLanes().onLane, subscribe: () => () => {}, query: runtimeQuery({ chatSearch: () => { const answer = Promise.withResolvers<{ chats: ReturnType<typeof found>[] }>(); asked.push(answer); return answer.promise } }) }),
      publish: (answer) => { answers.push(answer) },
    })
    try {
      search.update("kafka", [])
      await timers.advance(200)
      asked[0]!.reject(new RuntimeSilent(RuntimeCallTimeout.forDeadline(12_000)))
      await timers.advance(0)
      expect([asked.length, answers.length]).toEqual([1, 0])
      await timers.advance(1_000)
      expect(asked).toHaveLength(2)
      asked[1]!.resolve({ chats: [found("beta")] })
      await timers.advance(0)
      expect(answers).toEqual([{ query: "kafka", chats: [found("beta")] }])
    } finally { search.dispose() }
  })

  it("says why a project that left before the list opened is not searched, and shows what the other projects found", async () => {
    const runtime = await servedRuntime({}, undefined, runtimeQuery({ chatSearch: async ({ request }) => ({ chats: request.query === "" ? [] : [found("beta")] }) }))
    const left = createRuntimeConnection({ socket: Layer.unwrap(Effect.die(new AccountAttachFailedError("Project released", { kind: "project-released" }))) })
    const open = createRuntimeConnection({ socket: runtime.client })
    try {
      // The project's tab, which heard of the refusal. No attach follows it.
      left.subscribe(() => {})
      await waitFor(() => left.health.kind === "faulted")
      await createRoot(async (dispose) => {
        const search = createMessageSearch({
          client: (id) => id === "left" ? left : open, query: () => "kafka", delayMs: 0,
          projects: () => [feedProject("left", []), feedProject("open", [])], titleMatches: () => [],
        })
        try {
          search.start(["left", "open"])
          const shown = () => search.results().map(({ issue, chats, searching }) => ({ says: issue?.kind === "failed" ? errorMessage(issue.cause) : undefined, chats: chats.map((chat) => chat.sessionId), searching }))
          const settled = [{ says: "Project released", chats: [], searching: false }, { says: undefined, chats: ["beta"], searching: false }]
          search.update()
          await waitFor(() => search.results().every((result) => !result.searching))
          expect(shown()).toEqual(settled)
          // Retry gives the reason again.
          search.update("left")
          expect(search.results()[0]?.issue?.kind).toBe("reading")
          await waitFor(() => search.results()[0]?.issue?.kind === "failed")
          expect(shown()).toEqual(settled)
        } finally { search.stop(); dispose() }
      })
    } finally {
      await Promise.all([left.close(), open.close()])
      await runtime.close()
    }
  })

  it("says nothing of a drop until the project refuses the connection, and searches again on the next lane", async () => {
    using timers = takeTimers()
    const lanes = fakeLanes()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const health = (next: RuntimeTransportHealth) => { for (const listener of listeners) listener({ type: "runtime.health", health: next }) }
    const refuse = () => { health({ kind: "faulted", since: 0, cause: "its folder is gone" }) }
    const answers: (ContentAnswer | undefined)[] = []
    const says = () => answers.map((answer) => answer?.failure && errorMessage(answer.failure.cause))
    const asked: PromiseWithResolvers<{ chats: ReturnType<typeof found>[] }>[] = []
    const client: ContentSearchClient = {
      onLane: lanes.onLane,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      query: runtimeQuery({ chatSearch: () => { const answer = Promise.withResolvers<{ chats: ReturnType<typeof found>[] }>(); asked.push(answer); return answer.promise } }),
    }
    const search = createContentSearch({ client: () => client, publish: (answer) => { answers.push(answer) } })
    try {
      search.update("kafka", [])
      await timers.advance(200)
      lanes.end()
      asked[0]!.reject(new RuntimeLaneLost(new Error("the lane ended")))
      // A runtime that does not answer states no reason, and every project shares that runtime.
      health({ kind: "faulted", since: 0 })
      await timers.advance(60_000)
      expect(says()).toEqual([])
      refuse()
      expect(says()).toEqual(["its folder is gone"])
      await timers.advance(3_600_000)
      expect([asked.length, says().length]).toEqual([1, 1])

      // Retry while the refusal stands gives the reason again, also when no attach follows.
      search.update("kafka", [])
      await timers.advance(200)
      expect([asked.length, says()]).toEqual([2, ["its folder is gone", "its folder is gone"]])
      asked[1]!.reject(new RuntimeLaneLost(new AccountAttachFailedError("its folder is gone")))
      await timers.advance(3_600_000)
      expect([asked.length, says().length]).toEqual([2, 2])

      health({ kind: "healthy" })
      lanes.open()
      await timers.advance(0)
      asked[2]!.resolve({ chats: [found("beta")] })
      await timers.advance(0)
      expect(answers.at(-1)).toEqual({ query: "kafka", chats: [found("beta")] })

      // An answered search has nothing to say of a later refusal.
      refuse()
      expect(answers).toHaveLength(3)
    } finally { search.dispose() }
    expect(listeners.size).toBe(0)
  })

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
