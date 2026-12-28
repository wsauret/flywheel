import { SETTING_SECTIONS, type SettingCatalogRow, type SettingHost } from "../../src/protocol/settings/setting-catalog.js"

/** The fixed rows in display order: those that `host` shows, or every one. */
export function settingCatalogRows(host?: SettingHost): readonly SettingCatalogRow[] {
  return SETTING_SECTIONS.flatMap((section) => section.entries).filter((row) => host === undefined || !("host" in row) || row.host === host)
}

/** The catalog rows that change one value in place. */
export function inPlaceSettingCatalogRows(): readonly SettingCatalogRow[] {
  return settingCatalogRows().filter((row) => row.control === "switch" || row.control === "choice" || row.control === "number")
}
