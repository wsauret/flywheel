import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import type { RuntimeHealth } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createConfirmEnded } from "../../../../../../src/tui/hooks/state/runtime/create-confirm-ended.js"

const REFUSED: RuntimeHealth = { kind: "faulted", since: 1, cause: "refused", refusal: { kind: "open-on-another-system", since: 7, running: false } }

const local = (confirmEnded: (since: number) => Promise<void>) => ({ kind: "local" as const, lane: "installed" as const, restart: () => Promise.reject(new Error("unused")), confirmEnded })

describe("the act that ends another system's hold", () => {
  it("is offered for that refusal alone, and not while the other one is known to run", () => {
    createRoot((dispose) => {
      const [health, setHealth] = createSignal<RuntimeHealth>({ kind: "healthy" })
      const reopen = mock(() => {})
      const action = createConfirmEnded({ attach: { ...local(async () => {}), reopen }, health, showToast: () => {} })
      expect(action()).toBeUndefined()
      setHealth({ kind: "faulted", since: 1, refusal: { kind: "state-from-older-release", stateEpoch: 1 } })
      expect(action()).toBeUndefined()
      setHealth({ kind: "faulted", since: 1, refusal: { kind: "project-released" } })
      expect(action()?.label).toBe("Open")
      action()?.run()
      expect(reopen).toHaveBeenCalledTimes(1)
      setHealth(REFUSED)
      expect(action()).toMatchObject({ label: "It has ended. Open the project", risk: "If it still runs, both can destroy the sessions of this project." })
      setHealth({ kind: "faulted", since: 1, refusal: { kind: "open-on-another-system", since: 7, running: true } })
      expect(action()).toBeUndefined()
      setHealth({ kind: "healthy" })
      expect(action()).toBeUndefined()
      dispose()
    })
  })

  it("is not offered to a terminal on another machine", () => {
    createRoot((dispose) => {
      const attach = { kind: "relay" as const, machine: "studio", log: "~/log", install: { subscribe: () => () => {} } }
      expect(createConfirmEnded({ attach, health: () => REFUSED, showToast: () => {} })()).toBeUndefined()
      dispose()
    })
  })

  it("sends one request however often it is pressed, then says why it failed and can be pressed again", async () => {
    const sent: PromiseWithResolvers<void>[] = []
    const times: number[] = []
    const showToast = mock((_toast: { readonly message: string; readonly variant: string }) => {})
    const { action, dispose } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      action: createConfirmEnded({ attach: local((since) => { const next = Promise.withResolvers<void>(); sent.push(next); times.push(since); return next.promise }), health: () => REFUSED, showToast }),
    }))
    try {
      const act = action() ?? expect.unreachable("no act is offered")
      act.run()
      act.run()
      expect(sent).toHaveLength(1)
      expect(act.busy()).toBe(true)
      sent[0]?.reject(new Error("the service is gone"))
      await Bun.sleep(0)
      expect(showToast.mock.calls).toEqual([[{ message: "Could not open the project: the service is gone", variant: "error" }]])
      expect(act.busy()).toBe(false)
      act.run()
      expect(sent).toHaveLength(2)
      // The word covers the owner that the notice named, by the time it opened the project.
      expect(times).toEqual([7, 7])
    } finally {
      dispose()
    }
  })
})
