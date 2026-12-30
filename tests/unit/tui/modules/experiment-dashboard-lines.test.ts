import { describe, expect, it } from "bun:test"
import type { RGBA } from "@opentui/core"
import type { FrontendExperimentRun, FrontendExperimentView } from "../../../../src/protocol/modules/experiments.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { renderDashboardLines, type DashboardLine } from "../../../../src/tui/modules/experiments/dashboard-lines.js"
import { chunkDisplayWidth } from "../../../../src/tui/transcript/output-blocks/tools/tool-row-wrap.js"

const theme = resolveTheme(flywheelTheme, "dark")

function run(overrides: Partial<FrontendExperimentRun> & { run: number }): FrontendExperimentRun {
  return { segment: 1, commit: "abc1234", metric: 100, metrics: {}, status: "keep", description: `run ${overrides.run}`, confidence: null, durationMs: 1000, label: null, proxyValue: null, ...overrides }
}

function view(overrides: Partial<FrontendExperimentView> = {}): FrontendExperimentView {
  const runs = overrides.runs ?? []
  const current = runs.filter((r) => r.segment === (overrides.segment ?? 1))
  return {
    name: "speedup",
    metric: { name: "time", unit: "ms" },
    secondaryMetrics: [],
    direction: "lower",
    segment: 1,
    baseline: current[0]?.metric ?? null,
    baselineMeasured: false,
    best: null,
    confidence: null,
    noiseFloor: null,
    proxy: null,
    runCounts: {
      total: current.length,
      kept: current.filter((r) => r.status === "keep").length,
      discarded: current.filter((r) => r.status === "discard").length,
      crashed: current.filter((r) => r.status === "crash").length,
      checksFailed: current.filter((r) => r.status === "checks_failed").length,
    },
    active: true,
    running: false,
    ...overrides,
    runs,
  }
}

const text = (line: DashboardLine): string => line.map((chunk) => chunk.text).join("")
const lineWith = (lines: DashboardLine[], needle: string): DashboardLine => {
  const found = lines.find((line) => text(line).includes(needle))
  if (!found) throw new Error(`no line contains ${JSON.stringify(needle)}: ${lines.map(text).join("\n")}`)
  return found
}
const colorOf = (line: DashboardLine, needle: string): RGBA => {
  const chunk = line.find((candidate) => candidate.text.includes(needle))
  if (!chunk?.fg) throw new Error(`no colored chunk contains ${JSON.stringify(needle)} in ${JSON.stringify(text(line))}`)
  return chunk.fg
}

const history = [
  run({ run: 1, segment: 0, metric: 250, status: "keep", commit: "0000000", description: "old baseline" }),
  run({ run: 2, segment: 1, metric: 200, status: "keep", commit: "aaaaaaa", description: "baseline" }),
  run({ run: 3, segment: 1, metric: 180, status: "keep", commit: "bbbbbbb", description: "faster loop" }),
  run({ run: 4, segment: 1, metric: 240, status: "discard", commit: "", description: "slower" }),
  run({ run: 5, segment: 1, metric: 0, status: "crash", commit: "", description: "exploded" }),
]

describe("renderDashboardLines", () => {
  it("preserves column order and kept-commit display for current and old rows", () => {
    const lines = renderDashboardLines(view({ runs: history, best: 180, confidence: 2.4 }), 100, theme)
    const rendered = lines.map(text)

    // Runs counts every segment; kept/discarded/crashed count the current one.
    expect(rendered[0]).toBe("  Runs: 5  2 kept  (conf: 2.4×)  1 discarded  1 crashed")
    expect(rendered[1]).toBe("  Baseline: ★ time: 200ms #2")
    expect(rendered[2]).toBe("  Noise floor: not measured")
    expect(rendered[3]).toBe("  Progress: ★ time: 180ms #3 (-10.0%)")
    expect(rendered[4]).toBe("")
    // A legacy history carries no labels, so the label column stays away.
    expect(rendered[5]).toMatch(/^ {2}# {2}commit {2}★ time {5}status {9}description$/)
    expect(rendered[6]).toBe(`  ${"─".repeat(96)}`)

    const oldRow = lineWith(lines, "(old)")
    expect(text(oldRow)).toMatch(/^ {2}1 {2}\(old\) {3}250ms {6}keep {11}old baseline$/)
    expect(colorOf(oldRow, "(old)").equals(theme.textSubtle)).toBe(true)
    expect(colorOf(oldRow, "250ms").equals(theme.textSubtle)).toBe(true)
    expect(colorOf(oldRow, "keep").equals(theme.textSubtle)).toBe(true)

    const keptRow = lineWith(lines, "bbbbbbb")
    expect(colorOf(keptRow, "bbbbbbb").equals(theme.accent)).toBe(true)
    expect(colorOf(keptRow, "180ms").equals(theme.success)).toBe(true)
    expect(colorOf(keptRow, "keep").equals(theme.success)).toBe(true)

    const baselineRow = lineWith(lines, "aaaaaaa")
    expect(colorOf(baselineRow, "200ms").equals(theme.text)).toBe(true)

    const discardRow = lineWith(lines, "slower")
    expect(text(discardRow)).toContain("    —   ")
    expect(colorOf(discardRow, "discard").equals(theme.warning)).toBe(true)
    expect(colorOf(lineWith(lines, "exploded"), "crash").equals(theme.error)).toBe(true)
  })

  it("plots only completed attempts in the current segment and carries the best across failures", () => {
    const runs = [...history, run({ run: 6, status: "checks_failed", metric: 1 })]
    const current = view({ runs, best: 180, running: true })
    for (const mode of ["light", "dark"] as const) {
      const palette = resolveTheme(flywheelTheme, mode)
      const lines = renderDashboardLines(current, 48, palette, 0)
      const curve = lineWith(lines, "Best kept")
      expect(text(curve)).toBe("  Best kept #2–6  ▁████")
      expect(colorOf(curve, "▁").equals(palette.accent)).toBe(true)
      expect(text(lineWith(lines, "Progress:"))).toContain("180ms #3")
    }
    expect(renderDashboardLines(current, 80, theme, 3).map(text).join("")).not.toContain("Best kept")
    const long = view({ runs: Array.from({ length: 100 }, (_, i) => run({ run: i + 1, metric: 100 - i })) })
    const compressed = lineWith(renderDashboardLines(long, 32, theme, 0), "Best kept")
    expect(chunkDisplayWidth(compressed)).toBeLessThanOrEqual(32)
    expect(text(compressed)).toMatch(/▁.*█$/)
  })

  it("starts at the measured baseline and distinguishes it from a kept result", () => {
    const before = [run({ run: 1, status: "discard", metric: 999 })]
    const curve = (runs: FrontendExperimentRun[], best: number | null) => renderDashboardLines(view({
      direction: "higher", baselineMeasured: true, baseline: 100, runs, best,
    }), 80, theme, 0)
    expect(text(lineWith(curve(before, null), "None kept"))).toBe("  None kept #1  ▅▅")
    const after = curve([...before, run({ run: 2, metric: 120 }), run({ run: 3, metric: 110 })], 120)
    expect(text(lineWith(after, "Best kept"))).toBe("  Best kept #1–3  ▁▁██")
  })

  it("bands confidence at 2.0 and 1.0 and names pending values explicitly", () => {
    const at = (confidence: number) => renderDashboardLines(view({ runs: history, confidence }), 100, theme)[0]!
    expect(colorOf(at(2.0), "conf:").equals(theme.success)).toBe(true)
    expect(colorOf(at(1.9), "conf:").equals(theme.warning)).toBe(true)
    expect(colorOf(at(0.9), "conf:").equals(theme.error)).toBe(true)
    const pendingBaseline = renderDashboardLines(view({ runs: [run({ run: 1, segment: 0 })], baseline: null }), 100, theme)
    expect(text(pendingBaseline[0]!)).toContain("(confidence pending)")
    expect(text(lineWith(pendingBaseline, "Baseline:"))).toBe("  Baseline: baseline pending")
  })

  it("summarizes a measured baseline and its noise floor before the first run, and colors rows against it", () => {
    const empty = renderDashboardLines(view({ baseline: 200, baselineMeasured: true, noiseFloor: 4 }), 80, theme).map(text)
    expect(empty).toEqual([
      "  Runs: 0  0 kept  (confidence pending)",
      "  Baseline: ★ time: 200ms",
      "  Noise floor: 4ms",
      "",
      "  No experiments yet.",
    ])

    const runs = [
      run({ run: 1, metric: 210, commit: "aaaaaaa", description: "worse kept", label: "regression" }),
      run({ run: 2, metric: 190, commit: "bbbbbbb", description: "better", label: "gain" }),
    ]
    const lines = renderDashboardLines(view({ runs, baseline: 200, baselineMeasured: true, noiseFloor: 4 }), 120, theme)
    expect(text(lineWith(lines, "Baseline:"))).toBe("  Baseline: ★ time: 200ms")
    expect(text(lineWith(lines, "Noise floor:"))).toBe("  Noise floor: 4ms")
    expect(text(lineWith(lines, "commit"))).not.toContain("proxy")
    expect(colorOf(lineWith(lines, "worse kept"), "210ms").equals(theme.error)).toBe(true)
    expect(colorOf(lineWith(lines, "better"), "190ms").equals(theme.success)).toBe(true)
  })

  it("labels each full run, shows the noise floor, and adds the proxy column and standing only when a proxy is in use", () => {
    const runs = [
      run({ run: 1, metric: 200, commit: "aaaaaaa", description: "baseline", proxyValue: 41 }),
      run({ run: 2, metric: 180, commit: "bbbbbbb", description: "faster loop", label: "gain", proxyValue: 37.5 }),
      run({ run: 3, metric: 199, status: "discard", commit: "", description: "tiny tweak", label: "within_noise", proxyValue: 36 }),
      run({ run: 4, metric: 240, status: "discard", commit: "", description: "slower", label: "regression", proxyValue: 30 }),
      run({ run: 5, metric: 0, status: "crash", commit: "", description: "exploded" }),
    ]
    const lines = renderDashboardLines(view({ runs, noiseFloor: 2.5, proxy: { inversions: 2, suspect: true } }), 120, theme)
    const noise = lineWith(lines, "Noise floor:")
    expect(text(noise)).toBe("  Noise floor: 2.50ms  Proxy: 2 inversions  ⚠ suspect")
    expect(colorOf(noise, "suspect").equals(theme.warning)).toBe(true)
    expect(colorOf(noise, "2 inversions").equals(theme.warning)).toBe(true)

    expect(text(lineWith(lines, "commit"))).toMatch(/★ time {5}proxy status {9}label {8}description$/)
    const gain = lineWith(lines, "faster loop")
    expect(text(gain)).toMatch(/180ms {6}37\.50 keep {11}gain {9}faster loop$/)
    expect(colorOf(gain, "gain").equals(theme.success)).toBe(true)
    expect(colorOf(lineWith(lines, "tiny tweak"), "within noise").equals(theme.textMuted)).toBe(true)
    expect(colorOf(lineWith(lines, "slower"), "regression").equals(theme.error)).toBe(true)
    expect(text(lineWith(lines, "exploded"))).toMatch(/— {5}crash {10}— {12}exploded$/)

    const trusted = renderDashboardLines(view({ runs, noiseFloor: 2.5, proxy: { inversions: 1, suspect: false } }), 120, theme)
    expect(text(lineWith(trusted, "Noise floor:"))).toBe("  Noise floor: 2.50ms  Proxy: 1 inversion")
  })

  it("drops secondary columns from the right when the width is narrow", () => {
    const secondaryMetrics = [{ name: "mem", unit: "MB" }, { name: "cpu", unit: "%" }, { name: "io", unit: "" }]
    const runs = history.map((r) => ({ ...r, metrics: { mem: 512, cpu: 40, io: 7 } }))
    const wide = renderDashboardLines(view({ runs, best: 180, secondaryMetrics }), 140, theme).map(text)
    const narrow = renderDashboardLines(view({ runs, best: 180, secondaryMetrics }), 72, theme).map(text)

    const wideHeader = wide.find((line) => line.includes("commit"))!
    const narrowHeader = narrow.find((line) => line.includes("commit"))!
    expect(wideHeader).toMatch(/commit .*★ time.*mem .*cpu .*io .*status .*description/)
    expect(narrowHeader).toContain("mem")
    expect(narrowHeader).toContain("cpu")
    expect(narrowHeader).not.toContain("io ")
    expect(narrowHeader.indexOf("status")).toBeGreaterThan(narrowHeader.indexOf("mem"))
    expect(wide.some((line) => line.includes("mem: 512MB"))).toBe(true)
  })

  it("windows to the newest rows and fits every line within the width", () => {
    const runs = Array.from({ length: 9 }, (_, i) => run({ run: i + 1, metric: 200 - i, commit: `c${i}`.padEnd(7, "0"), description: "a very long description that will be clipped ".repeat(3) }))
    for (const width of [48, 72, 120]) {
      const lines = renderDashboardLines(view({ runs }), width, theme, 3)
      expect(text(lineWith(lines, "earlier run"))).toBe("  … 6 earlier runs")
      expect(lines.filter((line) => /^ {2}\d/.test(text(line))).map(text).map((line) => line.trim().split(/\s+/)[0])).toEqual(["7", "8", "9"])
      for (const line of lines) expect(chunkDisplayWidth(line)).toBeLessThanOrEqual(width)
    }
    expect(renderDashboardLines(view({ runs }), 120, theme, 0).filter((line) => /^ {2}\d/.test(text(line)))).toHaveLength(9)
  })
})
