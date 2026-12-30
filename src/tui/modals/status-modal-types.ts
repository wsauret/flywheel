import type { ModuleRowAction } from "../../protocol/protocol-module.js"

/** One row of the status modal. */
export interface StatusRow {
  /** Module rows identify themselves. Kernel labels are unique and fixed. */
  id?: string
  label: string
  value: string
  /** Clipboard payload when the row is highlighted; defaults to value. */
  copy?: string
  hint?: string
  tone?: "warning"
  /** The row is of another session or profile, and stands in until the wanted one answers. Neither Copy nor its action runs. */
  waits?: boolean
  /** Enter and a click run this instead of copying the row. */
  action?: ModuleRowAction
}

/** What names a row while its value changes. */
export const statusRowKey = (row: StatusRow): string => row.id ?? row.label
