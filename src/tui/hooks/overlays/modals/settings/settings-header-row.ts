import type { Accessor } from "solid-js"
import { headerChoiceSummary } from "../../../../../protocol/client/session/header/header-composition.js"
import type { ModuleId } from "../../../../../protocol/runtime/module-ids.js"
import type { SettingCatalogRow } from "../../../../../protocol/settings/setting-catalog.js"
import type { SettingsRow } from "../../../../modals/settings/settings-modal-types.js"
import type { SettingsStore } from "../../../state/create-settings-store.js"

/** Builds the row that opens the header editor and counts the readings that show. */
export function createHeaderRow(input: {
  /** The catalog row this row presents. */
  readonly row: Pick<SettingCatalogRow, "id" | "label" | "description"> & { readonly scopeMark: Accessor<string | undefined> }
  readonly settings: Pick<SettingsStore, "header">
  readonly enabled: Accessor<readonly ModuleId[] | undefined>
  readonly pendingReason: Accessor<string>
  readonly onActivate: () => void
}): SettingsRow {
  const { row, settings, onActivate } = input
  return {
    kind: "picker", id: row.id, label: row.label, description: row.description, scopeMark: row.scopeMark,
    value: () => {
      const header = settings.header()
      return header === undefined ? "N/A" : headerChoiceSummary({ choice: header.choice, enabled: input.enabled() })
    },
    unavailableReason: () => settings.header() === undefined ? input.pendingReason() : undefined,
    onActivate,
  }
}
