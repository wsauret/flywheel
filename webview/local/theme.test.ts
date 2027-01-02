import assert from "node:assert/strict"
import { test } from "node:test"
import { mixRgb, rgbContrastRatio } from "../../src/protocol/settings/color-contrast.js"

// Comments go first: an assignment quoted or commented out in prose sets nothing.
const declarations = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "")
const tokens = declarations(await Bun.file(new URL("../src/styles/tokens.css", import.meta.url)).text())
const theme = declarations(await Bun.file(new URL("theme.css", import.meta.url)).text())
const editor = declarations(await Bun.file(new URL("../editor/vscode-theme.css", import.meta.url)).text())

/** Names whose value names a colour of its own: the palette a theme must
 *  restate. A value built only from other tokens follows them on its own; one
 *  that shades a token toward black or white follows the token's theme. */
function literalPaletteNames(css: string): Set<string> {
  const names = new Set<string>()
  for (const [, name, value] of css.matchAll(/(--fw-[\w-]+):\s*([^;]+);/g)) {
    if (value !== undefined && /^color-mix\(in srgb,\s*var\(--fw-[\w-]+\)\s*(?:[\d.]+%)?,\s*(?:black|white)\s*(?:[\d.]+%)?\)$/i.test(value)) continue
    if (name !== undefined && value !== undefined && /#[0-9a-f]{3,8}\b|\brgba?\(|\b(?:white|black)\b/i.test(value)) names.add(name)
  }
  return names
}

test("an agent's row reads in three steps on the host's own colors, also under the pointer", () => {
  const light = theme.match(/@media \(prefers-color-scheme: light\) \{([\s\S]*)\n\}/)?.[1] ?? ""
  for (const [scheme, css, ink] of [["dark", tokens, 255], ["light", light, 0]] as const) {
    const read = (name: string) => {
      const hex = css.match(new RegExp(`--fw-${name}: #([0-9a-f]{6});`))?.[1]
      assert.ok(hex, `${scheme} --fw-${name}`)
      const value = Number.parseInt(hex, 16)
      return { r: value >> 16, g: (value >> 8) & 255, b: value & 255 }
    }
    const share = (name: string, source: string) => Number(source.match(new RegExp(`--fw-${name}: color-mix\\(in srgb, var\\(--fw-fg\\) (\\d+)%`))?.[1]) / 100
    const [fg, muted] = [read("fg"), read("fg-muted")]
    const strong = mixRgb({ r: ink, g: ink, b: ink }, fg, share("fg-strong", css))
    const result = mixRgb(muted, fg, share("fg-result", tokens))
    for (const ground of ["host-bg", "menu-bg", "list-hover"]) {
      const on = (color: typeof fg) => rgbContrastRatio(color, read(ground))
      const [title, middle, facts] = [on(strong), on(result), on(muted)]
      assert.ok(title / middle >= 1.15 && middle / facts >= 1.15 && facts >= 4.5, `${scheme} on ${ground}: ${title} ${middle} ${facts}`)
    }
  }
})

test("the light set restates every literal colour of the dark default, so no dark value reaches a light ground", () => {
  assert.deepEqual([...literalPaletteNames(`
    --fw-token-shade: color-mix(in srgb, var(--fw-accent) 80%, black);
    --fw-token-lift: color-mix(in srgb, var(--fw-fg) 65%, white);
    --fw-dark-ground: #1c1b19;
    --fw-dark-mix: color-mix(in srgb, var(--fw-fg) 80%, #1c1b19);
    --fw-dark-named: black;
  `)], ["--fw-dark-ground", "--fw-dark-mix", "--fw-dark-named"])
  const light = theme.match(/@media \(prefers-color-scheme: light\) \{([\s\S]*)\n\}/)?.[1]
  assert.ok(light, "the browser hosts' theme has a light set")
  const assigned = literalPaletteNames(light)
  // Camera-readable codes keep black on white under every theme.
  const unchanged = new Set(["--fw-qr-ground", "--fw-qr-ink"])
  const missing = [...literalPaletteNames(tokens)].filter((name) => !assigned.has(name) && !unchanged.has(name))
  assert.deepEqual(missing, [])
  // A shade toward a pole follows its token but not the scheme, so a role that takes another pole or step on a light ground is restated in every host's light set.
  const editorLight = editor.match(/body\.vscode-light,\s*body\.vscode-high-contrast-light \{([^}]*)\}/)?.[1]
  assert.ok(editorLight, "the editor host has a light set")
  for (const name of ["--fw-fg-strong", "--fw-list-ground", "--fw-list-card"]) {
    assert.ok(light.includes(`${name}:`) && editorLight.includes(`${name}:`), `${name} has a light value in each host`)
  }
})
