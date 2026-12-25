import { describe, expect, it, mock } from "bun:test"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { discardIfTransientForeground } from "../../../../../src/tui/hooks/foreground/background-foreground.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { createForegroundSwitcher } from "../../../../../src/tui/hooks/foreground/create-foreground-switcher.js"
import type { ForegroundTarget } from "../../../../../src/tui/hooks/state/shell-state.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import type { FrontendMutation, MutationResult } from "../../../../../src/protocol/runtime/app-service-types.js"

type DiscardAnswer = MutationResult<Extract<FrontendMutation, { readonly type: "session.discard_transient" }>>

/** A discard whose runtime answer the test releases, with every step that
 *  reaches the shell recorded in order. */
function heldDiscard(transient = true) {
  const events: string[] = []
  const answer = Promise.withResolvers<DiscardAnswer>()
  const entered = Promise.withResolvers<void>()
  const deps = {
    draftCache: createDraftCache(),
    appService: { dispatch: runtimeDispatch({ "session.discard_transient": async ({ sessionId }) => { events.push(`dispatch:${sessionId}`); entered.resolve(); return answer.promise } }) },
    showToast: (toast: { message: string }) => { events.push(`toast:${toast.message}`) },
    closeSessionTab: (sessionId: string) => { events.push(`close:${sessionId}`) },
    isTransientSessionTab: () => transient,
    beginDiscard: (sessionId: string) => {
      events.push(`begin:${sessionId}`)
      return (removed: boolean) => { events.push(`settle:${sessionId}:${removed}`) }
    },
  }
  return { deps, events, answer, entered: entered.promise }
}

describe("background foreground policy", () => {
  it("ignores a removed pending key and switches existing local pending rows without durable selection", async () => {
    const setForegroundId = mock(() => {})
    const setForegroundTarget = mock((_value: ForegroundTarget | undefined) => {})
    const switchForeground = createForegroundSwitcher({
      signals: { setForegroundId, setForegroundTarget },
      sessions: () => [],
      tabs: () => [{ kind: "pending", id: "local", title: "Opening", isForeground: false, isBusy: false }],
    })
    await switchForeground("removed")
    expect(setForegroundTarget).not.toHaveBeenCalled()
    await switchForeground("local")
    expect(setForegroundTarget).toHaveBeenCalledWith({ kind: "pending", key: "local" })
    expect(setForegroundId).not.toHaveBeenCalled()
  })

  it("keeps a chat with history available in navigation", async () => {
    const discard = heldDiscard(false)
    const discarding = discardIfTransientForeground(discard.deps, "chat-with-history")
    await discard.entered
    discard.answer.resolve({ ok: true, sessionRemoved: true })
    await discarding

    expect(discard.events).toEqual(["dispatch:chat-with-history"])
  })

  it("holds an empty tab out of navigation until the runtime answers, and closes it only on a confirmed removal", async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly answer: DiscardAnswer; readonly after: readonly string[] }> = [
      { name: "removed", answer: { ok: true, sessionRemoved: true }, after: ["close:new", "settle:new:true"] },
      { name: "kept", answer: { ok: true, sessionRemoved: false }, after: ["settle:new:false"] },
      { name: "failed", answer: { ok: false, error: "boom" }, after: ["toast:boom", "settle:new:false"] },
    ]
    for (const { name, answer, after } of cases) {
      const discard = heldDiscard()
      const discarding = discardIfTransientForeground(discard.deps, "new")
      await discard.entered
      expect({ name, events: discard.events }).toEqual({ name, events: ["begin:new", "dispatch:new"] })
      discard.answer.resolve(answer)
      await discarding
      expect({ name, events: discard.events }).toEqual({ name, events: ["begin:new", "dispatch:new", ...after] })
    }
  })

  it("restores the tab and reports a failed discard even when no caller awaits it", async () => {
    const discard = heldDiscard()
    const discarding = discardIfTransientForeground(discard.deps, "new")
    await discard.entered
    discard.answer.reject(new Error("transport ended"))

    await discarding
    expect(discard.events).toEqual(["begin:new", "dispatch:new", "toast:transport ended", "settle:new:false"])
  })

  it("restores the tab without a notice when the discard is lost with its connection", async () => {
    const discard = heldDiscard()
    const discarding = discardIfTransientForeground(discard.deps, "new")
    await discard.entered
    discard.answer.reject(new RuntimeLaneLost(new Error("the lane the call ran on ended")))

    await discarding
    expect(discard.events).toEqual(["begin:new", "dispatch:new", "settle:new:false"])
  })
})
