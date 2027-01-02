/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it } from "bun:test"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import type { AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { BlockRenderer } from "../../../../../../src/tui/transcript/output-blocks/block-renderer.js"
import { terminalTranscript } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../../src/tui/context/tick-pool-context.js"
import flywheelTheme from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

it("a subagent shows its goal and nothing of its work while it initializes, then its line on the same row", async () => {
  const initial: AgentGroupBlock = {
    kind: "agentGroup", containerKind: "subagent", id: "child-row", toolUseId: "child-call",
    label: "Explorer", description: "Read the files", status: "pending", children: [], totalToolCount: 0, timestamp: 1,
  }
  const [block, setBlock] = createSignal<AgentGroupBlock>(initial)
  const theme = resolveTheme(flywheelTheme, "dark")
  const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><BlockRenderer block={terminalTranscript([block()], false).timelineBlocks[0]!} childStatus={() => ({ waitingOn: "Waiting on parent" })} processControls={{
    status: () => undefined,
    onDetach() {}, onStop() {}, onStopChild() {},
  }} /></ThemeProvider></TickPoolProvider>, { width: 160, height: 8 })
  renders.push(render)
  const rows = () => render.captureCharFrame().split("\n").map((line) => line.trimEnd()).filter((line) => line !== "")
  const partials: readonly AgentGroupBlock[] = [
    initial,
    { ...initial, model: "gpt-6-astra high" },
    { ...initial, model: "gpt-6-astra high", children: [{ kind: "tool", id: "read", name: "read", action: "file_read", presentation: { name: "Read", detail: "preview.ts" }, status: "completed", timestamp: 1 }], totalToolCount: 1 },
  ]
  for (const partial of partials) {
    setBlock(partial)
    await render.renderOnce()
    expect(rows()).toEqual([`• Explorer · Read the files${partial.model ? ` · ${partial.model}` : ""} · 0s`, "  └ ○ Initializing..."])
    await render.mockMouse.moveTo(4, 0)
    await render.renderOnce()
    expect(rows()).toEqual([`• Explorer · Read the files${partial.model ? ` · ${partial.model}` : ""} · 0s`, "  └ ○ Initializing..."])
  }
  setBlock({ ...initial, description: "" })
  await render.renderOnce()
  expect(rows()[0]).toStartWith("• Explorer")
  const ready: AgentGroupBlock = { ...initial, status: "active", linkUri: "flywheel://session/child", activeStartedAt: Date.now() }
  await render.mockMouse.moveTo(4, 6)
  setBlock(ready)
  await render.renderOnce()
  expect(rows()).toEqual(["• Explorer · Read the files · 0s", "  └ ○ Waiting on parent"])
  const waits = render.captureSpans().lines.flatMap(({ spans }) => spans).find(({ text }) => text.includes("Waiting on parent"))
  expect(waits?.fg.equals(theme.textMuted)).toBe(true)
  for (const preserved of [
    { ...initial, status: "queued" as const },
    { ...initial, status: "interrupted" as const },
    { ...initial, status: "completed" as const },
    { ...ready, activeStartedAt: undefined, duration: 10 },
  ]) {
    setBlock(preserved)
    await render.renderOnce()
    expect(rows()[0]).not.toContain("Initializing")
    expect(rows()[0]).toContain("Read the files")
  }
})
