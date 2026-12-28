export interface UsageFooterVariant {
  readonly view: "accounts" | "spend" | "history"
}

export function usageFooterRows(variant: UsageFooterVariant): readonly [string, string] {
  if (variant.view === "accounts") return ["↑↓ account · pgup/pgdn scroll", "c details · tab view"]
  if (variant.view === "spend") return ["↑↓ select · ←→ range", "enter open account · tab view"]
  return ["↑↓ account · ←→ range", "c details · tab view"]
}
