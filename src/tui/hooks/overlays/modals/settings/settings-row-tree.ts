import type { SettingsRow, SettingsVisibleRow } from "../../../../modals/settings/settings-modal-types.js"

/** Search actual destinations, not their folders. Ties retain the catalog's order. */
export function searchSettings(rows: readonly SettingsRow[], query: string): readonly SettingsVisibleRow[] {
  const terms = query.split(/\s+/)
  // A plural task ("files") names File tools before a suffix in "profiles".
  const singular = query.endsWith("s") ? query.slice(0, -1) : undefined
  const matchesAll = (text: string) => terms.every((term) => text.includes(term))
  const matches: { row: SettingsVisibleRow; score: number }[] = []
  for (const group of rows) {
    if (group.kind !== "group") continue
    const topic = group.label.toLowerCase()
    for (const row of group.rows()) {
      const label = row.label.toLowerCase()
      const details = [row.keywords, row.description, row.scopeMark?.()].join(" ").toLowerCase()
      let score: number
      if (label === query) score = 0
      else if (label.startsWith(query) || (singular && label.startsWith(`${singular} `))) score = 1
      else if (matchesAll(label)) score = 2
      // A task like "rename profile" can combine a verb with a name. Without
      // a name match, require a phrase, not unrelated words in a long description.
      else if (details.includes(query) || (terms.some((term) => label.includes(term)) && matchesAll(`${label} ${details}`))) score = 3
      else if (matchesAll(topic)) score = 4
      else continue
      matches.push({ row: { ...row, topic: group.label }, score })
    }
  }
  return matches.sort((left, right) => left.score - right.score).map(({ row }) => row)
}
