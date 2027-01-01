import { expect, it } from "bun:test"
import { batch, createSignal } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { bashPresentation } from "./_bash-row-render.js"
import { renderToolEntry, renderToolRun } from "./_tool-entry-render.js"

const running: ToolEntry = {
  kind: "tool", id: "closed-call", name: "bash", action: "shell_exec",
  presentation: bashPresentation("bun run test"), status: "pending", timestamp: 1,
}
const lines = (name: string, count: number) => Array.from({ length: count }, (_, line) => `${name} ${line}`).join("\n")

it.each(["grouped row", "standalone call"] as const)("opens a %s that was closed when it settled on the first lines of its result, not on the kept tail", async (surface) => {
  const [tool, setTool] = createSignal<ToolEntry>(running)
  const [streamingToolText, setStreaming] = createStore<{ [id: string]: { content: string } }>({ [running.id]: { content: "live tail" } })
  const result = surface === "grouped row"
    ? await renderToolRun(() => ({ kind: "toolRun", id: "run", status: "active", children: [tool()], timestamp: 1, closed: false }), { streamingToolText, onHydrateBody: () => {}, height: 60 })
    : await renderToolEntry(tool, { streamingToolText, height: 60 })
  const count = (text: string) => result.captureCharFrame().split("\n").filter((line) => line.includes(text)).length
  try {
    await result.renderOnce()
    batch(() => { setStreaming(reconcile({})); setTool({ ...running, status: "completed", content: lines("tail", 40), contentOmittedLines: 80 }) })
    await result.renderOnce()
    await result.mockMouse.click(8, result.captureCharFrame().split("\n").findIndex((line) => line.includes("bun run test")))
    await result.renderOnce()
    expect(count("tail ")).toBeLessThanOrEqual(20)
    setTool({ ...running, status: "completed", content: lines("result", 80) })
    await result.renderOnce()
    expect(count("result ")).toBe(20)
    expect(result.captureCharFrame()).toContain("result 0")
  } finally { result.renderer.destroy() }
})
