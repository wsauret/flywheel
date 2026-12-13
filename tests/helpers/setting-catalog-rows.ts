import { SETTING_SECTIONS, type SettingCatalogRow } from "../../src/protocol/settings/setting-catalog.js"

/** Every fixed row in display order, before the host filter. */
export function settingCatalogRows(): readonly SettingCatalogRow[] {
  return SETTING_SECTIONS.flatMap((section) => section.entries)
}

/** The catalog rows that change one value in place. */
export function inPlaceSettingCatalogRows(): readonly SettingCatalogRow[] {
  return settingCatalogRows().filter((row) => row.control === "switch" || row.control === "choice" || row.control === "number")
}
