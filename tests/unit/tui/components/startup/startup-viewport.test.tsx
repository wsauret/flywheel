/** @jsxImportSource @opentui/solid */

import { expect, it, mock } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import { createComponent } from "solid-js/web"
import type { RuntimeStartupStatus } from "../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeFaultCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-fault-copy.js"
import type { TuiFaultNotice } from "../../../../../src/tui/tui-module.js"
import { StartupViewport } from "../../../../../src/tui/components/startup/startup-viewport.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { BOLD } from "../../../../../src/tui/terminal/text-attributes.js"
import { startupPhase } from "../../../../../src/protocol/runtime/startup-steps.js"

it("shows each startup step on one bar and keeps it visible until a pending chat can open", async () => {
  const [status, setStatus] = createSignal<RuntimeStartupStatus | null>({
    kind: "phase", ...startupPhase({ step: "stored-facts", pass: { label: "memory facts", step: 2, total: 24 } }),
  })
  const [foregroundKind, setForegroundKind] = createSignal<"pending" | "session" | undefined>("pending")
  const [fault, setFault] = createSignal<TuiFaultNotice | null>(null)
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() {
      return createComponent(StartupViewport, {
        project: "alpha",
        get foregroundKind() { return foregroundKind() },
        get status() { return status() },
        get fault() { return fault() },
      })
    },
  }), { width: 80, height: 12 })
  try {
    await result.renderOnce()
    const startup = result.captureCharFrame()
    expect(startup).toContain("Starting alpha")
    // A pass of the upgrade names itself in the label; the bar counts steps
    // of the whole start and stays at the upgrade step.
    expect(startup).toContain("Upgrading stored facts, pass 2 of 24: memory facts...")
    expect(startup).toContain("██████████████░░░░░░░░░░ 8/14")
    expect(startup).not.toContain("Opening chat")
    const theme = resolveTheme(flywheelTheme, "dark")
    const spans = () => result.captureSpans().lines.flatMap((line) => line.spans)
    const title = spans().find((span) => span.text === "Starting alpha")
    expect(title?.fg.equals(theme.primary)).toBe(true)
    expect((title?.attributes ?? 0) & BOLD).toBe(BOLD)
    expect(spans().find((span) => span.text === "Upgrading stored facts, pass 2 of 24: memory facts...")?.fg.equals(theme.textMuted)).toBe(true)

    // The state Worker's claim of interrupted sessions is an ordinary step
    // further along the same bar.
    setStatus({ kind: "phase", ...startupPhase({ step: "interrupted-sessions" }) })
    await result.renderOnce()
    expect(result.captureCharFrame()).toContain("Checking interrupted sessions...")
    expect(result.captureCharFrame()).toContain("███████████████████░░░░░ 11/14")
    expect(spans().find((span) => span.text === "Checking interrupted sessions...")?.fg.equals(theme.textMuted)).toBe(true)
    expect(spans().find((span) => span.text === "███████████████████░░░░░")?.fg.equals(theme.primary)).toBe(true)
    expect(spans().find((span) => span.text === "11/14")?.fg.equals(theme.textMuted)).toBe(true)

    setFault({ tone: "fault", title: "Startup failed", remedy: "Restart Flywheel", detail: "Runtime stopped" })
    await result.renderOnce()
    expect(result.captureCharFrame()).toContain("Startup failed")
    expect(result.captureCharFrame()).not.toContain("Checking interrupted sessions")
    expect(result.captureCharFrame()).not.toContain("Opening chat")

    setFault(null)
    setStatus(null)
    await result.renderOnce()
    expect(result.captureCharFrame()).toContain("Opening session...")
    expect(result.captureCharFrame()).not.toContain("Starting alpha")

    setForegroundKind("session")
    setStatus({ kind: "phase", ...startupPhase({ step: "account-service" }) })
    await result.renderOnce()
    expect(result.captureCharFrame().trim()).toBe("")

  } finally {
    result.renderer.destroy()
  }
})

it("offers the act that ends a fault with its risk and its key, on a screen of 80 columns", async () => {
  const run = mock(() => {})
  const [busy, setBusy] = createSignal(false)
  const fault: TuiFaultNotice = {
    ...runtimeFaultCopy({ kind: "faulted", since: 1, cause: "refused", refusal: { kind: "open-on-another-system", since: Date.now() - 12.5 * 60_000, running: false } }, "installed"),
    action: { label: "It has ended. Open the project", risk: "If it still runs, both can destroy the sessions of this project.", busy, run },
  }
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() { return createComponent(StartupViewport, { project: "alpha", foregroundKind: undefined, status: null, fault }) },
  }), { width: 80, height: 20 })
  try {
    await result.renderOnce()
    const lines = result.captureCharFrame().split("\n")
    const text = lines.map((line) => line.trim()).join(" ").replace(/\s+/g, " ")
    expect(text).toContain("Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open.")
    expect(text).toContain("It opened the project 12 minutes ago. Close it there, then open the project again.")
    expect(text).toContain("If it still runs, both can destroy the sessions of this project.")
    expect(text).toContain("It has ended. Open the project ctrl+r")
    const theme = resolveTheme(flywheelTheme, "dark")
    const span = (part: string) => result.captureSpans().lines.flatMap((line) => line.spans).find((candidate) => candidate.text.includes(part))
    expect(span("If it still runs")?.fg.equals(theme.warning)).toBe(true)
    const y = lines.findIndex((line) => line.includes("It has ended"))
    const x = lines[y]!.indexOf("It has ended")
    await result.mockMouse.click(x + 1, y)
    expect(run).toHaveBeenCalledTimes(1)
    setBusy(true)
    await result.renderOnce()
    await result.mockMouse.click(x + 1, y)
    expect(run).toHaveBeenCalledTimes(1)
  } finally {
    result.renderer.destroy()
  }
})
