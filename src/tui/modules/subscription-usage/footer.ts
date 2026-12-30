export interface UsageFooterVariant {
  readonly view: "accounts" | "spend" | "history"
  readonly multiple?: boolean
  readonly scroll?: boolean
  readonly range?: boolean
  readonly details?: boolean
  readonly open?: boolean
}

/** Omit availability flags to measure the longest footer for a view. */
export function usageFooterRows(variant: UsageFooterVariant): readonly [string, string] {
  const { view, multiple = true, scroll = true, range = true, details = true, open = true } = variant
  const navigation = multiple ? [view === "spend" ? "↑↓ select" : "↑↓ account"] : []
  const actions = []
  if (view === "accounts") {
    if (scroll) navigation.push("pgup/pgdn scroll")
    if (details) actions.push("c details")
  } else {
    if (range) navigation.push("←→ range")
    if (view === "spend" && open) actions.push("enter open account")
  }
  return [navigation.join(" · "), [...actions, "tab view"].join(" · ")]
}
