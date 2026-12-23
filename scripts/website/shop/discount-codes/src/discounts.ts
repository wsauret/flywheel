import type { Database } from "bun:sqlite"

export interface DiscountCode {
  code: string
  kind: "percent" | "fixed"
  value: number
  last_day: string
  max_uses: number
  uses: number
}

/** The code that a customer typed, or undefined when it cannot be used. */
export function findCode(db: Database, typed: string, now: Date): DiscountCode | undefined {
  const code = db.query<DiscountCode, [string]>("SELECT * FROM discount_codes WHERE code = ?").get(typed.trim())
  if (!code) return undefined
  if (code.last_day < now.toISOString()) return undefined
  if (code.uses >= code.max_uses) return undefined
  return code
}

/** Counts one use. Returns false when another order took the last one. */
export function redeemCode(db: Database, code: string): boolean {
  const { changes } = db.query("UPDATE discount_codes SET uses = uses + 1 WHERE code = ? AND uses < max_uses").run(code)
  return changes === 1
}
