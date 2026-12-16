import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { createRoot, createSignal } from "solid-js"
import type { SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createHeaderDisplay } from "../../../../../src/tui/hooks/state/create-header-display.js"
import type { BudgetView } from "../../../../../src/protocol/session/budget-protocol-types.js"

const summary: SessionCatalogRow = {
  id: "session-1",
  kind: "chat",
  title: "New Chat",
  executionCwd: "/project",
  lifecycleState: "active",
  notices: [],
  inputMode: { kind: "chat" },
  lastUpdated: "2026-09-22T21:00:00.000Z",
  totalsLoading: true,
}

const theme = {
  primary: RGBA.fromInts(100, 200, 255, 255),
  text: RGBA.fromInts(255, 255, 255, 255),
  textMuted: RGBA.fromInts(128, 128, 128, 255),
  textSubtle: RGBA.fromInts(100, 100, 100, 255),
  borderSubtle: RGBA.fromInts(60, 60, 60, 255),
  error: RGBA.fromInts(255, 80, 80, 255),
  warning: RGBA.fromInts(255, 200, 50, 255),
  success: RGBA.fromInts(80, 255, 80, 255),
}

const unused: BudgetView = { totalsLoading: false, tokens: 0, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 0, contextPromptTokens: 0, averageGenerationTokensPerSecond: 18.24 }

test("a blank new chat shows statistics once a side question records usage without a transcript block", () => {
  createRoot((dispose) => {
    const [budgetView, setBudget] = createSignal<BudgetView>(unused)
    const [foregroundSummary, setSummary] = createSignal<SessionCatalogRow>(summary)
    try {
      const header = createHeaderDisplay({
        signals: {
          budgetView,
          elapsed: () => 0,
          foregroundId: () => summary.id,
          foregroundSummary,
          outputView: () => ({ blocks: [], streamingToolText: {} }),
          sessionState: () => "active",
        },
        dimensions: () => ({ width: 120, height: 24 }),
        compactionThreshold: () => 270_000,
        theme,
      })
      const text = () => header.headerStats().content.chunks.map((chunk) => chunk.text).join("").trim()
      expect(text()).toBe("")
      setSummary({ ...summary, totalsLoading: false, totalCost: 0.008698, totalBilledCost: 0, priceUnavailable: false, totalTokens: 4329, contextPercent: 0, contextPromptTokens: 0, durationMs: 0 })
      setBudget({ ...unused, tokens: 4329, cost: 0.008698 })
      expect(text()).toContain("~$0.01")
    } finally { dispose() }
  })
})
