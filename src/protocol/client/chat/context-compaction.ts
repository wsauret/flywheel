interface ContextBudget {
  readonly contextPercent: number
  readonly contextPromptTokens: number
  readonly compactionThreshold: number | undefined
  readonly compactionTriggerTokens?: number | undefined
}

export interface ContextGaugeCopy {
  readonly title: string
  /** Fraction of the compaction trigger used, or window share when none runs. */
  readonly used: number
  readonly percent: string
  readonly percentUsed: string
  readonly status: string
  readonly reading: string
  readonly detail: string
}

/** The action beside the explanation that opens the view of what the chat sends. */
export const SHOW_CONTEXT_CONTENTS_LABEL = "Show what is sent"

type ContextSummary = Pick<ContextGaugeCopy, "percentUsed" | "status">

/** The header waits for settings. Status and commands can show a loading
 *  reading while the rest of the budget is already available. */
export function contextGaugeCopy(budget: ContextBudget & { readonly compactionThreshold: number }, updating?: boolean): ContextGaugeCopy
export function contextGaugeCopy(budget: ContextBudget): ContextSummary
export function contextGaugeCopy(budget: ContextBudget, updating = false): ContextGaugeCopy | ContextSummary {
  const threshold = budget.compactionThreshold
  if (threshold === undefined) return { percentUsed: "totals loading", status: "totals loading" }
  // A measurement can predate switching compaction off. While enabled, a
  // measured zero means no automatic size fits this session.
  const trigger = threshold === 0 ? 0 : budget.compactionTriggerTokens ?? threshold
  const automatic = Number.isFinite(trigger) && trigger > 0
  const used = Math.min(1, Math.max(0, automatic ? budget.contextPromptTokens / trigger : budget.contextPercent / 100))
  const percent = `${Math.round(used * 100)}%`
  const percentUsed = `${percent} used`
  const tokens = budget.contextPromptTokens.toLocaleString()
  return {
    title: "Context",
    used,
    percent,
    percentUsed,
    status: `${percentUsed} · ${tokens} tokens${updating ? " · totals updating" : ""}`,
    reading: automatic ? `${tokens} tokens used.` : `${tokens} tokens used, ${percent} of the model's window.`,
    detail: automatic ? `This session compacts by itself at ${trigger.toLocaleString()} tokens.`
      : threshold > 0 ? "This session compacts by itself when the window is full." : "Automatic compaction is off.",
  }
}
