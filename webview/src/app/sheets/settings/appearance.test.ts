import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { RENAMED_THEME_IDS, THEME_NAMES } from "../../../../../src/protocol/settings/themes.js"
import { rgbContrastRatio, type RgbColor } from "../../../../../src/protocol/settings/color-contrast.js"

const { mountAppearance }: typeof import("./appearance-fixture.js") = await buildMemoryHostFixture(new URL("appearance-fixture.tsx", import.meta.url))
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

test("Theme keeps the same buttons on publication and checks the saved id, including absence and old names", async () => {
  const [oldId, renamed] = [...RENAMED_THEME_IDS][0]!
  const ui = mountAppearance()
  try {
    ui.open("theme")
    const current = ui.row(renamed)
    assert.ok(current, "Theme must open its picker")
    for (const name of THEME_NAMES) assert.ok(ui.row(name), name)
    ui.click("github")
    await settle()
    assert.match(ui.reports.join(" "), /configuration changed/)
    ui.publish(oldId)
    assert.equal(ui.row(renamed), current)
    assert.match(ui.text(), new RegExp(`${renamed}Current`))
    ui.click("system")
    await settle()
    assert.deepEqual(ui.mutations, [
      { type: "config.mutate", setting: { id: "theme", expected: { kind: "absent" }, desired: "github" } },
      { type: "config.mutate", setting: { id: "theme", expected: { kind: "value", value: oldId }, desired: "system" } },
    ])
  } finally { ui.dispose() }
})

test("published themes keep readable controls, respect host colors and leave Write alone", () => {
  const ui = mountAppearance()
  try {
    assert.equal(ui.style(), undefined)
    ui.publish("github")
    const github = ui.style()
    assert.equal(github?.["--fw-bg"], "light-dark(#ffffff, #0d1117)")
    ui.publish("github", true)
    assert.equal(ui.style(), github)
    // The background role has light and dark variants even though a same-named definition is dark.
    ui.publish("dracula")
    assert.equal(ui.style()?.["--fw-bg"], "light-dark(#f8f8f2, #282a36)")
    for (const name of THEME_NAMES) {
      ui.publish(name)
      const style = ui.style()
      if (name === "system") { assert.equal(style, undefined); continue }
      assert.ok(style)
      assert.ok(!Object.keys(style).some(key => key.startsWith("--fw-write-")))
      for (const mode of [0, 1]) {
        const read = (role: string): RgbColor => {
          const values = style[`--fw-${role}`]?.match(/#[a-f0-9]{6}/g)
          const hex = values?.[style["color-scheme"] === "dark" ? 0 : mode]
          assert.ok(hex, `${name}: ${role}`)
          const value = Number.parseInt(hex.slice(1), 16)
          return { r: value >> 16, g: (value >> 8) & 255, b: value & 255 }
        }
        for (const fg of ["fg", "fg-muted", "fg-prose", "accent", "error", "warning", "success", "info", "tool-name", "chat-code-keyword"]) {
          for (const bg of ["bg", "input-bg", "list-hover"]) {
            assert.ok(rgbContrastRatio(read(fg), read(bg)) >= 4.5, `${name}: ${fg} on ${bg}`)
          }
        }
        for (const bg of ["accent", "accent-hover"]) {
          assert.ok(rgbContrastRatio(read("accent-fg"), read(bg)) >= 4.5, `${name}: button on ${bg}`)
        }
      }
    }
  } finally { ui.dispose() }
})

test("Font identifies the serving computer and only dispatches the fixed install after confirmation", async () => {
  const ui = mountAppearance()
  try {
    ui.open("font", "STATUS")
    await settle()
    assert.match(ui.text(), /Not installed/)
    const tip = ui.row("Dismiss")
    assert.ok(tip)
    ui.click("Install")
    await settle()
    assert.match(ui.confirmations[0]?.detail ?? "", /computer serving Flywheel/)
    assert.deepEqual(ui.mutations, [])
    ui.confirm()
    ui.open("font", "InStAlL")
    await settle()
    assert.equal(ui.confirmations.length, 2)
    assert.deepEqual(ui.mutations, [{ type: "font.install" }])
    assert.ok(ui.reports.includes("Installation refused"))
    ui.open("font", "DISMISS")
    await settle()
    ui.publish("github", true)
    assert.equal(ui.row("Reset"), tip)
    ui.open("font", "RESET")
    await settle()
    assert.deepEqual(ui.mutations.slice(1), [
      { type: "config.mutate", setting: { id: "fontTipDismissed", expected: { kind: "value", value: false }, desired: true } },
      { type: "config.mutate", setting: { id: "fontTipDismissed", expected: { kind: "value", value: true }, desired: false } },
    ])
  } finally { ui.dispose() }
})
