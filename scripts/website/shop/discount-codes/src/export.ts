import type { Database } from "bun:sqlite"

interface ExportRow {
  id: number
  customer: string
  code: string | null
  discount: number
  total: number
}

const quote = (text: string) => `"${text.replaceAll('"', '""')}"`
const dollars = (cents: number) => `${Math.floor(cents / 100)}.${cents % 100}`

/** The orders of one month, such as "2026-11", as CSV for finance. */
export function exportOrders(db: Database, month: string): string {
  const rows = db
    .query<ExportRow, [string]>("SELECT id, customer, code, discount, total FROM orders WHERE created_at LIKE ? || '-%' ORDER BY id")
    .all(month)
  return [
    "order,customer,code,discount,total",
    ...rows.map((row) => [row.id, quote(row.customer), quote(row.code ?? ""), dollars(row.discount), dollars(row.total)].join(",")),
  ].join("\n")
}
