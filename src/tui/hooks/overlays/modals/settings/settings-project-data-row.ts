import type { Accessor } from "solid-js"
import { PROJECT_DATA_COPY } from "../../../../../protocol/client/projects/project-data-copy.js"
import type { SettingCatalogRow } from "../../../../../protocol/settings/setting-catalog.js"
import { cycleRowActions, type SettingsRow } from "../../../../modals/settings/settings-modal-types.js"
import type { SettingsStore } from "../../../state/create-settings-store.js"
import type { SettingsModalController } from "./settings-modal-controller.js"

/** Builds the row that chooses the place of project data (PI-INTERACTION-260).
 *  Every step to the Flywheel folder asks first, because a project that moved
 *  cannot move back. */
export function createProjectDataRow(input: {
  /** The catalog row this row presents. */
  readonly row: Pick<SettingCatalogRow, "id" | "label" | "description"> & { readonly scopeMark: Accessor<string | undefined> }
  readonly settings: Pick<SettingsStore, "projectData" | "chooseProjectData">
  readonly pendingReason: Accessor<string>
  readonly confirm: SettingsModalController["confirmAction"]
  readonly save: (input: { readonly save: () => ReturnType<SettingsStore["chooseProjectData"]>; readonly label: string; readonly success: string; readonly successMs: number }) => Promise<void>
}): SettingsRow {
  const { row, settings } = input
  const choose = (place: keyof typeof PROJECT_DATA_COPY.places): void => {
    // Two sentences need longer than a toast stays by default.
    void input.save({ save: () => settings.chooseProjectData(place), label: row.label, success: PROJECT_DATA_COPY.chosen[place], successMs: 8000 })
  }
  return {
    kind: "cycle", id: row.id, label: row.label, description: row.description, scopeMark: row.scopeMark,
    value: () => {
      const place = settings.projectData()
      return place === undefined ? "N/A" : PROJECT_DATA_COPY.places[place]
    },
    unavailableReason: () => settings.projectData() === undefined ? input.pendingReason() : undefined,
    ...cycleRowActions(() => {
      if (settings.projectData() === "flywheel-folder") { choose("project-folder"); return }
      const { title, detail, action } = PROJECT_DATA_COPY.confirmation
      input.confirm(title, detail, action, () => choose("flywheel-folder"))
    }),
  }
}
