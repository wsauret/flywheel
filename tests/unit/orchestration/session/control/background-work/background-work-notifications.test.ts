import { describe, expect, it } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import {
  childSessionBackgroundResult,
  formatStandaloneNotification,
  formatSubagentNotificationBatch,
} from "../../../../../../src/orchestration/session/control/background-work/background-work-notifications.js"

describe("subagent completion notifications", () => {
  it("preserves a partial run and explains its turn budget to the parent", () => {
    const result = childSessionBackgroundResult({
      status: "partial", agentType: "general", description: "audit", result: "half", totalTokens: 1, toolUses: 1, durationMs: 1,
    })
    expect(result.status).toBe("partial")
    expect(result.content).toBe("half")
    const text = formatSubagentNotificationBatch([{
      meta: { type: "subagent", description: "audit the parser", toolUseId: "tu-1" },
      result,
    }], 0)
    expect(text).toContain("<status>partial</status>")
    expect(text).toContain("stopped at its turn budget")
  })

  // A notification reaches a root chat and a child alike. It says "ask the
  // person" and names no module tool; the identity section tells a child to
  // message its parent wherever an instruction says to ask the person.
  it("tells the reader to ask the person for a needed decision and names no question tool", () => {
    const batch = formatSubagentNotificationBatch([{ meta: { type: "subagent", description: "audit" }, result: { status: "completed", content: "done" } }], 0)
    expect(batch).toContain("<status>completed</status>")
    expect(batch).not.toContain("turn budget")
    const standalone = formatStandaloneNotification({ meta: { type: "background_command", description: "build" }, result: { status: "completed", content: "done" } })
    for (const text of [batch, standalone]) {
      expect(text).toContain("needs a decision from the person, ask the person")
      expect(text).not.toContain("ask_user")
    }
  })

  it("retires the result that a script took without reading the other owed results", async () => {
    const reads = async (owed: number): Promise<number> => {
      const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
      let read = 0
      const countedMeta = (index: number) => ({ type: "subagent", description: "Review", get id() { read += 1; return `run-${index}` } }) as const
      for (let index = 0; index < owed; index += 1) registry.track({ done: Promise.resolve({ status: "completed", content: "done" }), meta: countedMeta(index) })
      await delay(0)
      expect(registry.pendingDeliveryCount()).toBe(owed)
      read = 0
      registry.retireReadSubagent("run-1")
      const visited = read
      expect(registry.pendingDeliveryCount()).toBe(owed - 1)
      return visited
    }
    expect(await reads(300)).toBe(await reads(30))
  })
})
