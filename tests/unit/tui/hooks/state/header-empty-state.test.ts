import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { BudgetView } from "../../../../../src/protocol/session/budget-protocol-types.js"
import { chatRow, headerDisplay, readingsText, readyBudget } from "../../header-fixtures.js"

const newChat: SessionRow = {
  id: "session-1", kind: "chat", title: "New session", executionCwd: "/project", lifecycleState: "active", notices: [], inputMode: { kind: "chat" },
  lastUpdated: "2026-09-22T21:00:00.000Z", totalsLoading: true,
}
const unused = readyBudget({ tokens: 0, contextPercent: 0, contextPromptTokens: 0, averageGenerationTokensPerSecond: 18.24 })

test("a blank new chat shows statistics once a side question records usage without a transcript block", () => {
  createRoot((dispose) => {
    const [budgetView, setBudget] = createSignal<BudgetView>(unused)
    const [foregroundSummary, setSummary] = createSignal<SessionRow>(newChat)
    try {
      const header = headerDisplay({ signals: { budgetView, foregroundSummary, outputView: () => ({ blocks: [], streamingToolText: {} }) } })
      expect(readingsText(header.drawn())).toBe("project")
      setSummary(chatRow({ title: "New session", totalCost: 0.008698, totalTokens: 4329 }))
      setBudget({ ...unused, tokens: 4329, cost: 0.008698 })
      expect(readingsText(header.drawn())).toContain("~$0.01")
    } finally { dispose() }
  })
})
