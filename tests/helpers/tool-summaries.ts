import type { ToolHistoryLinks, ToolHistorySummaries, ToolHistorySummary } from "../../src/orchestration/module-contract/module-seams.js"

/** Summaries by call, in the given order. They answer `linking` as the
 *  merged reader answers it for an owner that keeps no index of sessions:
 *  the first and the last summary in order that link the session. */
export function summaryHistory(entries: Iterable<readonly [string, ToolHistorySummary]> = []): ToolHistorySummaries {
  const summaries = new Map(entries)
  return Object.assign(summaries, {
    linking(linkUri: string): ToolHistoryLinks {
      const linked = [...summaries.values()].filter((summary) => summary.linkUri === linkUri)
      const first = linked.at(0)
      const latest = linked.at(-1)
      return { ...(first ? { first } : {}), ...(latest ? { latest } : {}) }
    },
  })
}
