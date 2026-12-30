import type { ContextView } from "../../src/protocol/modules/context-view.js"
import type { UsageSessionStats } from "../../src/protocol/modules/subscription-usage.js"
import type { BackgroundWorkRow } from "../../src/protocol/session/background-index-protocol-types.js"
import { PROMPT_SECTION_SWITCHES, type PromptSectionPreview } from "../../src/protocol/settings/prompt-sections.js"
import { usageModel } from "../unit/tui/usage-fixtures.js"

/** What the runtime answers about one chat, search or range, so a test sees whose answer is on screen. */
export const answersOf = (id: string) => ({
  stats: (): UsageSessionStats => {
    // Each chat has its own share of input from the cache, which every surface with these figures shows.
    const cacheRead = id === "a" ? 0 : id === "b" ? 100 : 300
    const model = usageModel(`stats-of-${id}`, 100, 1)
    const summary = { ...model, tokens: { ...model.tokens, cacheRead } }
    const totals = { outputTokens: 0, durationMs: 0, measuredRequests: 0, unmeasuredRequests: 0, measuredBlocks: 0, excludedBlocks: 0, averageTokensPerSecond: null }
    return {
      sessionId: id, asOf: 1, partial: false, descendantCount: 0, direct: summary, descendants: summary, totals: summary, models: [summary], tools: [], ownRequests: [],
      generation: { basis: "O200kBase", totals, coverageComplete: true, models: [] },
    }
  },
  context: (): ContextView => ({ reading: 1, resetSince: false, own: [], request: { requestId: id, model: `context-of-${id}`, sentAt: 0, total: 10, exact: true, groups: [{ id: "tools", parts: [{ id: "tool:read", name: "read", tokens: 10 }] }] } }),
  background: (): BackgroundWorkRow => ({ id: "command", kind: "command", title: `command-of-${id}`, startedAtMs: 0, cardToolUseId: "card", status: "running", stop: { sessionId: id, toolUseId: "tool" } }),
  sections: () => PROMPT_SECTION_SWITCHES.map((section): PromptSectionPreview => ({ id: section.id, texts: [{ reader: { kind: "chat" }, passages: [{ on: `text-of-${id}`, off: "" }] }] })),
})
