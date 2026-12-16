import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import type { FrontendEvent, RuntimeClient } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createRuntimeHealth } from "../../../../../../src/tui/hooks/state/runtime/create-runtime-health.js"

function fakeAppService() {
  let listener: ((event: FrontendEvent) => void) | null = null
  let unsubscribed = false
  const service = {
    subscribe: (l: (event: FrontendEvent) => void) => {
      listener = l
      return () => { unsubscribed = true; listener = null }
    },
  } satisfies Pick<RuntimeClient, "subscribe">
  return {
    service,
    reconnectRequired: () => listener?.({
      type: "patch",
      patch: { cursor: { scope: "workspace", domain: "runtime" }, position: 0, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "reconnect_required" } },
    }),
    faulted: (cause?: string) => listener?.({ type: "runtime.health", health: { kind: "faulted", since: 5, ...(cause === undefined ? {} : { cause }) } }),
    /** The connection reports health again once the runtime answers. */
    answered: () => listener?.({ type: "runtime.health", health: { kind: "healthy" } }),
    isUnsubscribed: () => unsubscribed,
  }
}

describe("createRuntimeHealth", () => {
  it("stays healthy on reconnect, then shows a reported fault until the runtime answers", () => {
    createRoot((dispose) => {
      const fake = fakeAppService()
      const health = createRuntimeHealth({ appService: fake.service })
      expect(health()).toEqual({ kind: "healthy" })
      // The reconnect loop's invalidation is a reseed instruction, not a status.
      fake.reconnectRequired()
      expect(health()).toEqual({ kind: "healthy" })
      fake.faulted("Module services failed to settle")
      expect(health()).toEqual({ kind: "faulted", since: 5, cause: "Module services failed to settle" })
      fake.answered()
      expect(health()).toEqual({ kind: "healthy" })
      dispose()
      expect(fake.isUnsubscribed()).toBe(true)
    })
  })
})
