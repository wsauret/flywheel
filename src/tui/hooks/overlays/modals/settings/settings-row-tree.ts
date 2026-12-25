import { searchSettings as rankSettings } from "../../../../../protocol/settings/setting-catalog.js"
import type { SettingsRow, SettingsVisibleRow } from "../../../../modals/settings/settings-modal-types.js"

/** Search actual destinations, not their folders, with the controls inside a destination's own view. Keep the topic on each hit. */
export function searchSettings(rows: readonly SettingsRow[], query: string): readonly SettingsVisibleRow[] {
  const destinations = rows.flatMap((group) => group.kind === "group"
    ? group.rows().flatMap((row) => [{ ...row, topic: group.label }, ...row.finds ?? []])
    : [])
  return rankSettings(destinations, query)
}
