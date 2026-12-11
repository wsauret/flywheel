import assert from "node:assert/strict"
import { test } from "node:test"
import { SETTING_SECTIONS, shownOn, type SettingCatalogEntry, type SettingCatalogSlot } from "../../../../../src/protocol/settings/setting-catalog.js"
import { settingCatalogRows } from "../../../../../tests/helpers/setting-catalog-rows.js"
import { loadStabilityFixture } from "../../../modules/workflows/stability-fixture-loader.js"

const fixture = await loadStabilityFixture()

test("Settings shows every catalog row the browser shows, by its catalog name and in catalog order", async () => {
  const mounted = fixture.mountModuleSheetIdentity("settings", { ids: ["remote", "mcp"], views: { mcp: { servers: [], claudeAiConnectors: false } } })
  try {
    await mounted.ready()
    const catalog: readonly string[] = settingCatalogRows().filter((row) => shownOn(row, "browser")).map((row) => row.label)
    const shown = mounted.rowLabels()
    assert.deepEqual(shown.filter((label) => catalog.includes(label)), catalog)
    for (const terminalOnly of settingCatalogRows().filter((row) => !shownOn(row, "browser"))) assert.ok(!shown.includes(terminalOnly.label))
    // Each row is marked with what it applies to; a row for every project
    // carries no mark. A slot's own rows, such as a provider's or a module's,
    // take the slot's scope, and a renamed profile renames every mark.
    const slotScope = (id: string) => SETTING_SECTIONS.flatMap((section) => section.entries.flatMap((entry): readonly SettingCatalogEntry[] => entry.kind === "subsection" ? entry.entries : [entry])).find((entry): entry is SettingCatalogSlot => entry.kind === "slot" && entry.id === id)?.scope
    for (const profile of ["Default", "Renamed"]) {
      await mounted.renameProfile(profile)
      const marks = mounted.rowMarks()
      const expected = { account: undefined, project: "This project", profile } as const
      for (const row of settingCatalogRows().filter((candidate) => shownOn(candidate, "browser"))) assert.equal(marks.get(row.label), expected[row.scope], row.label)
      for (const [label, slot] of [["Copilot limit", "provider-settings"], ["Bash", "capability-groups"], ["Steps", "capability-groups"]] as const) {
        const scope = slotScope(slot)
        assert.ok(scope !== undefined && marks.has(label), label)
        assert.equal(marks.get(label), expected[scope], label)
      }
    }
  } finally {
    mounted.dispose()
  }
})
