import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { THEME_NAMES } from "../../../../../src/protocol/settings/themes.js"
import { rgbContrastRatio, type RgbColor } from "../../../../../src/protocol/settings/color-contrast.js"

const { mountAppearance }: typeof import("./appearance-fixture.js") = await buildMemoryHostFixture(new URL("appearance-fixture.tsx", import.meta.url))
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

function rgb(hex: string): RgbColor {
  const value = Number.parseInt(hex.slice(1), 16)
  return { r: value >> 16, g: (value >> 8) & 255, b: value & 255 }
}

// Selected row pixels sampled in Chromium after compositing the translucent fill.
const selections = [
  { theme: "osaka-jade", mode: 0, surface: "rail", pixel: "#cecfba" },
  { theme: "kanagawa", mode: 0, surface: "sheet", pixel: "#d4cbc1" },
  { theme: "mercury", mode: 1, surface: "rail", pixel: "#3a3a43" },
  { theme: "everforest", mode: 1, surface: "sheet", pixel: "#4a4e50" },
]

test("Theme keeps the same buttons on publication and checks the saved id, including absence", async () => {
  const ui = mountAppearance()
  try {
    ui.open("theme")
    const current = ui.row("azure")
    assert.ok(current, "Theme must open its picker")
    for (const name of THEME_NAMES) assert.ok(ui.row(name), name)
    ui.click("github")
    await settle()
    assert.match(ui.reports.join(" "), /configuration changed/)
    ui.publish("azure")
    assert.equal(ui.row("azure"), current)
    assert.match(ui.text(), /azure Current/)
    ui.click("system")
    await settle()
    assert.deepEqual(ui.mutations, [
      { type: "config.mutate", setting: { id: "theme", expected: { kind: "absent" }, desired: "github" } },
      { type: "config.mutate", setting: { id: "theme", expected: { kind: "value", value: "azure" }, desired: "system" } },
    ])
  } finally { ui.dispose() }
})

test("Theme shows the device's colors first and each theme in the palette that the page would take", () => {
  const ui = mountAppearance()
  try {
    ui.publish("azure")
    ui.open("theme")
    const tiles = ui.tiles()
    assert.equal(tiles[0]?.name, "system Device colors")
    assert.equal(tiles[0]?.preview?.properties["data-theme"], undefined)
    assert.deepEqual(tiles.map(({ name }) => name.split(" ")[0]).sort(), [...THEME_NAMES].sort())
    for (const { name: words, preview } of tiles.slice(1)) {
      const name = words.replace(" Current", "")
      ui.publish(name)
      assert.equal(preview?.properties["data-theme"], "named", name)
      const page = Object.fromEntries(Object.entries(ui.style() ?? {}).filter(([token]) => !token.startsWith("--fw-project-")))
      assert.deepEqual(preview?.properties.style, page, name)
    }
  } finally { ui.dispose() }
})

test("Theme keeps its tiles and their samples through a search and a change of the current theme", () => {
  const ui = mountAppearance()
  try {
    ui.publish("github")
    ui.open("theme")
    const before = ui.tiles()
    ui.search("cat")
    assert.deepEqual(ui.tiles().map(({ name }) => name), ["catppuccin", "catppuccin-frappe", "catppuccin-macchiato"])
    ui.search("")
    ui.publish("azure")
    const after = ui.tiles()
    assert.equal(after.length, before.length)
    for (const [at, { tile, preview }] of after.entries()) assert.ok(tile === before[at]?.tile && preview === before[at]?.preview, before[at]?.name)
    assert.deepEqual(after.filter(({ name }) => name.endsWith("Current")).map(({ name }) => name), ["azure Current"])
  } finally { ui.dispose() }
})

test("Theme marks the choice that is being saved, takes no other until it ends, and then says why it failed", async () => {
  const ui = mountAppearance()
  try {
    ui.publish("azure")
    ui.open("theme")
    ui.click("github")
    assert.equal(ui.row("github")?.properties["aria-busy"], true)
    assert.equal(ui.row("aura")?.properties["aria-busy"], undefined)
    assert.ok(ui.tiles().every(({ tile }) => tile.properties["aria-disabled"] === true))
    ui.click("aura")
    await settle()
    assert.equal(ui.mutations.length, 1)
    assert.match(ui.reports.join(" "), /configuration changed/)
    assert.ok(ui.tiles().every(({ tile }) => tile.properties["aria-disabled"] === undefined && tile.properties["aria-busy"] === undefined))
    assert.ok(ui.row("azure Current"))
  } finally { ui.dispose() }
})

test("arrow keys move between theme tiles by row and column and stop at the edges", () => {
  const ui = mountAppearance()
  try {
    ui.open("theme")
    const tiles = ui.tiles().map(({ tile }) => tile)
    const at = () => tiles.findIndex(tile => ui.focused(tile))
    tiles[1]?.focus()
    const walk = (columns: number, ...keys: string[]) => keys.map(key => { ui.pressInGallery(key, columns); return at() })
    assert.deepEqual(walk(3, "ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "ArrowUp"), [4, 5, 2, 1, 1])
    assert.deepEqual(walk(2, "ArrowDown", "ArrowLeft"), [3, 2])
    tiles.at(-1)?.focus()
    assert.deepEqual(walk(3, "ArrowDown", "ArrowRight"), [tiles.length - 1, tiles.length - 1])
    assert.equal(ui.pressInGallery("a", 3), false)
  } finally { ui.dispose() }
})

test("Theme keeps its no-match line while the search still matches nothing and replaces it with a match", () => {
  const ui = mountAppearance()
  try {
    ui.open("theme")
    ui.search("zzz")
    const line = ui.noMatch()
    assert.ok(line)
    ui.search("zzzz")
    assert.ok(ui.noMatch() === line, "a second search without a match must not replace the line")
    ui.search("github")
    assert.equal(ui.noMatch(), undefined)
    assert.ok(ui.row("github"))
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
          return rgb(hex)
        }
        const projects = Array.from({ length: 12 }, (_, i) => `project-${i}`)
        const selected = selections.find(row => row.theme === name && row.mode === mode)
        if (selected) {
          for (const fg of projects) {
            assert.ok(rgbContrastRatio(read(fg), rgb(selected.pixel)) >= 4.5, `${name}: ${fg} on selected ${selected.surface}`)
          }
        }
        for (const fg of ["fg", "fg-muted", "fg-prose", "accent", "error", "warning", "success", "info", "tool-name", "chat-code-keyword", ...projects]) {
          for (const bg of ["bg", "input-bg", "list-hover"]) {
            assert.ok(rgbContrastRatio(read(fg), read(bg)) >= 4.5, `${name}: ${fg} on ${bg}`)
          }
        }
        // An agent's row in the list: its name, its result, and its type, time and model, also under the pointer.
        for (const bg of ["bg", "menu-bg", "list-hover"]) {
          const on = (fg: string) => rgbContrastRatio(read(fg), read(bg))
          const [title, result, facts] = [on("fg-strong"), on("fg-result"), on("fg-muted")]
          assert.ok(title / result >= 1.14 && result / facts >= 1.14 && facts >= 4.5, `${name}: agent row on ${bg}: ${title} ${result} ${facts}`)
        }
        // The phone's list: a ground darker than the page, a card lighter than that ground, and text that reads on both.
        const depth = (role: string) => rgbContrastRatio(read(role), { r: 0, g: 0, b: 0 })
        assert.ok(depth("list-ground") <= depth("bg") && depth("list-card") > depth("list-ground"), `${name}: list grounds`)
        for (const fg of ["fg-strong", "fg-prose", "fg", "fg-muted"]) {
          for (const bg of ["list-ground", "list-card"]) assert.ok(rgbContrastRatio(read(fg), read(bg)) >= 4.5, `${name}: ${fg} on ${bg}`)
        }
        for (const bg of ["accent", "accent-hover"]) {
          assert.ok(rgbContrastRatio(read("accent-fg"), read(bg)) >= 4.5, `${name}: button on ${bg}`)
        }
      }
    }
  } finally { ui.dispose() }
})

test("system project colors follow the host ground even while the phone still shows a named background", () => {
  const scheme = Object.assign(new EventTarget(), { matches: false })
  const dark = { "host-bg": "#1c1b19", fg: "#cfcbc3", "menu-bg": "#232220", "list-hover": "#2d2c29", warning: "#cca700", error: "#f85149" }
  const light = { "host-bg": "#faf9f7", fg: "#2b2926", "menu-bg": "#ffffff", "list-hover": "#f0eee9", warning: "#7c5300", error: "#a72e28" }
  let background = dark["host-bg"]
  const shims = {
    document: { documentElement: {} },
    matchMedia: () => scheme,
    getComputedStyle: () => {
      const tokens = new Map(Object.entries({ ...(scheme.matches ? light : dark), bg: background }))
      return { getPropertyValue: (name: string) => tokens.get(name.slice("--fw-".length)) ?? "" }
    },
  }
  const originals = Object.keys(shims).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  try {
    for (const [key, value] of Object.entries(shims)) Object.defineProperty(globalThis, key, { configurable: true, value })
    const ui = mountAppearance(true)
    try {
      const checkSelection = (rail: string, sheet: string) => {
        for (const surface of [rail, sheet]) {
          for (let i = 0; i < 12; i++) {
            const ink = ui.style()?.[`--fw-project-${i}`]
            assert.ok(ink && rgbContrastRatio(rgb(ink), rgb(surface)) >= 4.5, `System: ${ink} on ${surface}`)
          }
        }
      }
      assert.equal(ui.style()?.["--fw-project-0"], "#caade6")
      checkSelection("#3a3937", "#343330")
      background = light["host-bg"]
      scheme.matches = true
      scheme.dispatchEvent(new Event("change"))
      const system = ui.style()
      assert.equal(system?.["--fw-project-0"], "#5e3982")
      checkSelection("#d5d4d2", "#e9e9e9")
      ui.publish("github")
      background = ui.style()!["--fw-bg"]!
      ui.publish("system")
      assert.deepEqual(ui.style(), system)
    } finally { ui.dispose() }
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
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

test("Font keeps its last status when a check fails, says why, and installs nothing until a check succeeds", async () => {
  const ui = mountAppearance()
  try {
    ui.open("font")
    await settle()
    const check = ui.row("Check status")
    ui.failFont(true)
    ui.click("Check status")
    await settle()
    assert.match(ui.text(), /Check statusNot installed/)
    assert.match(ui.text(), /Not updated: offline/)
    assert.equal(ui.row("Install")?.properties["aria-disabled"], true)
    ui.click("Install")
    await settle()
    assert.equal(ui.confirmations.length, 0)
    ui.failFont(false)
    ui.click("Retry")
    await settle()
    assert.ok(ui.row("Check status") === check)
    assert.doesNotMatch(ui.text(), /Not updated/)
    assert.equal(ui.row("Install")?.properties["aria-disabled"], undefined)
  } finally { ui.dispose() }
})
