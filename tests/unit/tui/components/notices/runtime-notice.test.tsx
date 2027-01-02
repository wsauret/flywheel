import { describe, expect, it, jest } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { createComponent } from "solid-js/web"
import type { RuntimeClient, RuntimeHealth, RuntimeQuery } from "../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeFaultCopy } from "../../../../../src/protocol/client/runtime/copy/runtime-fault-copy.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { tuiFaultNotice } from "../../../../../src/tui/modules.js"
import type { ToastInput } from "../../../../../src/tui/context/toast.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import type { RGBA } from "@opentui/core"

const theme = resolveTheme(flywheelTheme, "dark")

interface RenderedSpan { readonly text: string; readonly fg: { equals(other: RGBA): boolean } }

/** Renders the shell's runtime notice for one health, as the shell places it
 *  above the composer, and returns its styled spans. */
async function renderNotice(health: Exclude<RuntimeHealth, { kind: "healthy" }>, copyReport = false): Promise<{ frame: string; spans: readonly RenderedSpan[]; copied: readonly string[]; queries: readonly RuntimeQuery[]; toasts: readonly ToastInput[] }> {
  const [{ RuntimeNotice }, { ThemeProvider }] = await Promise.all([
    import("../../../../../src/tui/components/notices/runtime-notice.js"),
    import("../../../../../src/tui/context/theme.js"),
  ])
  const copied: string[] = []
  const queries: RuntimeQuery[] = []
  const toasts: ToastInput[] = []
  const client: Pick<RuntimeClient, "query"> = { query: runtimeQuery({ "bugReport.failed": async (query) => { queries.push(query); return "account-assembled report" } }) }
  const notice = tuiFaultNotice(runtimeFaultCopy(health, "installed"), health, {
    client, clipboard: { copy: async (text) => { copied.push(text); return "requested" } }, showToast: (toast) => { toasts.push(toast) },
  })
  const result = await testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() { return createComponent(RuntimeNotice, { notice, placement: "composer" }) },
    }),
    { width: 200, height: 8 },
  )
  try {
    await result.renderOnce()
    if (copyReport) {
      const lines = result.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("Copy report"))
      expect(y).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(lines[y]!.indexOf("Copy report") + 1, y)
      await Bun.sleep(0)
      // A press can leave a frame in flight, and no capture can read during a frame.
      await result.renderOnce()
    }
    return { frame: result.captureCharFrame(), spans: result.captureSpans().lines.flatMap((line) => line.spans), copied, queries, toasts }
  } finally {
    result.renderer.destroy()
  }
}

describe("RuntimeNotice", () => {
  it("renders a process Flywheel is restarting in the warning color, with no reset to run", async () => {
    const { frame, spans } = await renderNotice({ kind: "restarting", since: 1, cause: "stopped by signal SIGKILL" })
    expect(frame).toContain("Flywheel's process for this project stopped again. Last cause: stopped by signal SIGKILL.")
    expect(frame).not.toContain("flywheel kill")
    expect(spans.find((span) => span.text.includes("stopped again"))?.fg.equals(theme.warning)).toBe(true)
  })

  it("shows an older project's state version and the folder to move", async () => {
    const { frame, spans } = await renderNotice({ kind: "faulted", since: 1, refusal: { kind: "state-from-older-release", stateEpoch: 1 } })
    expect(frame).toContain("Move the `.flywheel` folder of the project aside, then open the project again.")
    expect(spans.find((span) => span.text.includes("state version 1"))?.fg.equals(theme.error)).toBe(true)
  })

  it("renders a lost runtime in the error color with the lane's reset", async () => {
    const { frame, spans } = await renderNotice({ kind: "faulted", since: 1 })
    expect(frame).toContain("Flywheel's background service stopped answering.")
    expect(frame).toContain("Flywheel keeps trying to reach it. If this notice stays, run `flywheel kill`, then start Flywheel again.")
    expect(spans.find((span) => span.text.includes("stopped answering"))?.fg.equals(theme.error)).toBe(true)
  })

  it("shows the automatic report receipt without a Copy action", async () => {
    const { frame } = await renderNotice({ kind: "crash_loop", cause: "failed", report: { kind: "sent", reportId: "FW-1234" } })
    expect(frame).toContain("Report sent automatically (FW-1234). To stop automatic reports, turn off Automatic crash reports in Settings.")
    expect(frame).not.toContain("Copy report")
  })

  it.each(["crash_loop", "recovery_failed"] as const)("offers Copy of the account report after a %s report fails", async (kind) => {
    const { frame, spans, copied, queries, toasts } = await renderNotice({ kind, cause: "failed", report: { kind: "failed" } }, true)
    if (kind === "recovery_failed") expect(spans.find((span) => span.text.includes("could not restore"))?.fg.equals(theme.error)).toBe(true)
    expect(frame).toContain("Could not send bug report.")
    expect(frame).not.toContain("Report sent")
    expect(copied).toEqual(["account-assembled report"])
    expect(toasts).toEqual([{ message: "Asked the terminal to copy the report", variant: "info" }])
    expect(queries).toEqual([{ type: "bugReport.failed", source: kind === "crash_loop" ? "service" : "executor" }])
  })

  it.each([
    ["not-release", "No bug report was sent because this build is not an official Flywheel release."],
    ["not-allowed", "No bug report was sent because automatic crash reports are off. To send them, turn on Automatic crash reports in Settings."],
    ["do-not-track", "No bug report was sent because DO_NOT_TRACK is set."],
  ] as const)("says why a %s fault sent no report and still offers Copy", async (kind, status) => {
    const { frame, copied } = await renderNotice({ kind: "crash_loop", cause: "failed", report: { kind } }, true)
    expect(frame).toContain(status)
    expect(frame).not.toContain("Could not send")
    expect(copied).toEqual(["account-assembled report"])
  })

  it.each([false, true])("moves the age of another system's hold on while the refusal stays the same, and offers no act while that one is known to run (%s)", async (running) => {
    const [{ RuntimeNotice }, { ThemeProvider }, { TickPoolProvider }, { createFaultNotice }, { createConfirmEnded }] = await Promise.all([
      import("../../../../../src/tui/components/notices/runtime-notice.js"),
      import("../../../../../src/tui/context/theme.js"),
      import("../../../../../src/tui/context/tick-pool-context.js"),
      import("../../../../../src/tui/hooks/state/runtime/create-fault-notice.js"),
      import("../../../../../src/tui/hooks/state/runtime/create-confirm-ended.js"),
    ])
    const start = Date.now()
    const health: RuntimeHealth = { kind: "faulted", since: 1, cause: "refused", refusal: { kind: "open-on-another-system", since: start - 12.5 * 60_000, running } }
    const Notice = () => {
      const attach = { kind: "local" as const, lane: "installed" as const, restart: () => Promise.reject(new Error("unused")), confirmEnded: async () => {} }
      const notice = createFaultNotice({
        attach,
        health: () => health,
        action: createConfirmEnded({ attach, health: () => health, showToast: () => {} }),
        compose: (copy, faulted) => tuiFaultNotice(copy, faulted, { client: { query: runtimeQuery({}) }, clipboard: { copy: async () => "requested" }, showToast: () => {} }),
      })
      return createComponent(RuntimeNotice, { get notice() { return notice() ?? expect.unreachable("a fault has a notice") }, placement: "composer" })
    }
    jest.useFakeTimers({ now: start })
    try {
      const result = await testRender(() => createComponent(ThemeProvider, {
        mode: "dark",
        get children() { return createComponent(TickPoolProvider, { get children() { return createComponent(Notice, {}) } }) },
      }), { width: 200, height: 8 })
      try {
        await result.renderOnce()
        expect(result.captureCharFrame()).toContain("It opened the project 12 minutes ago.")
        jest.advanceTimersByTime(5 * 60_000)
        await result.renderOnce()
        const frame = result.captureCharFrame()
        expect(frame).toContain("It opened the project 17 minutes ago. Close it there, then open the project again.")
        expect(frame.includes("It has ended. Open the project")).toBe(!running)
        expect(frame.includes("If it still runs")).toBe(!running)
      } finally {
        result.renderer.destroy()
      }
    } finally {
      jest.useRealTimers()
    }
  })
})
