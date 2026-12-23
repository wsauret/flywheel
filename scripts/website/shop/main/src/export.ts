import type { Database } from "bun:sqlite"

interface ExportRow {
  id: number
  customer: string
  total: number
}

const quote = (text: string) => `"${text.replaceAll('"', '""')}"`

/** The orders of one month, such as "2026-11", as CSV for finance. */
export function exportOrders(db: Database, month: string): string {
  const rows = db
    .query<ExportRow, [string]>("SELECT id, customer, total FROM orders WHERE created_at LIKE ? || '-%' ORDER BY id")
    .all(month)
  return ["order,customer,total", ...rows.map((row) => [row.id, quote(row.customer), (row.total / 100).toFixed(2)].join(","))].join("\n")
}
