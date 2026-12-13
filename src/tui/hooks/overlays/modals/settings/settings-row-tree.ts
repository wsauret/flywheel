import { searchSettings as rankSettings } from "../../../../../protocol/settings/setting-catalog.js"
import type { SettingsRow, SettingsVisibleRow } from "../../../../modals/settings/settings-modal-types.js"

/** Search actual destinations, not their folders. Keep the topic on each hit. */
export function searchSettings(rows: readonly SettingsRow[], query: string): readonly SettingsVisibleRow[] {
  const destinations = rows.flatMap((group) => group.kind === "group"
    ? group.rows().map((row) => ({ ...row, topic: group.label }))
    : [])
  return rankSettings(destinations, query)
}
