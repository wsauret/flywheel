import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import { terminalTranscript } from "@tui/transcript/output-blocks/visible-output-blocks.js"
import { captureToolRun, renderToolRun } from "./tools/_tool-entry-render.js"
import type { ToolEntry } from "@infra/substrate/events/output-blocks"
import { getToolDisplay, resolveToolRowPresentation } from "@infra/substrate/output/tools/tool-display-registry.js"

const CWD = "/workspace"
const READ_ERROR = "No such file or directory"

interface ToolInput {
  readonly [key: string]: unknown
}

type FixtureStatus = Exclude<ToolEntry["status"], "blocked">

function entry(
  name: string,
  input: ToolInput,
  status: FixtureStatus = "completed",
  extra: { linkUri?: string } = {},
): ToolEntry {
  const base = {
    kind: "tool" as const,
    id: `${name}-${JSON.stringify(input)}`,
    name,
    presentation: resolveToolRowPresentation(name, input, CWD).presentation,
    action: getToolDisplay(name).action,
    timestamp: 0,
    ...extra,
  }
  if (status === "error") return { ...base, status, errorMessage: READ_ERROR }
  return { ...base, status }
}

const read = (path: string, status: FixtureStatus = "completed"): ToolEntry =>
  entry("read", { path: `${CWD}/${path}` }, status, { linkUri: `file://${CWD}/${path}` })
const loadSkill = (skillId: string): ToolEntry =>
  entry("skill", { action: "load", skill_id: skillId })
const readResource = (skillId: string, path: string): ToolEntry =>
  entry("skill", { action: "resource", skill_id: skillId, path })

function runOf(...entries: ToolEntry[]) {
  const run = terminalTranscript(entries, false).timelineBlocks[0]
  if (run?.kind !== "toolRun") throw new Error("expected a tool run")
  return run
}

describe("terminal read rows", () => {
  it("keeps the opened skill output as calls join and settle", async () => {
    const skill = { ...loadSkill("example"), content: `${"step\n".repeat(20)}last step` }
    const [run, setRun] = createSignal(runOf(skill))
    const result = await renderToolRun(run)
    try {
      await result.renderOnce()
      await result.mockMouse.click(8, 1)
      await result.renderOnce()
      await result.mockMouse.click(8, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last step")
      setRun(runOf(skill, loadSkill("another")))
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last step")
      expect(result.captureCharFrame()).toContain("Load Skill another")
      setRun({ ...run(), closed: true })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last step")
      expect(result.captureCharFrame()).toContain("Load Skill another")
      await result.mockMouse.click(8, 4)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("click to expand")
      expect(result.captureCharFrame()).not.toContain("last step")
      expect(result.captureCharFrame()).not.toMatch(/Show all|Show preview/)
    } finally { result.renderer.destroy() }
  })

  it("counts live reads separately and fetches only the reads opened", async () => {
    const first = { ...read("src/a.ts"), content: "first snapshot" }
    const second = read("src/b.ts", "error")
    const [run, setRun] = createSignal(runOf(first, { ...second, contentOmittedLines: 1 }))
    const fetched: string[] = []
    const result = await renderToolRun(run, { onHydrateBody: id => fetched.push(id) })
    const click = async (y: number) => {
      await result.mockMouse.click(8, y)
      await result.mockMouse.moveTo(79, 31)
      await result.renderOnce()
      return result.captureCharFrame()
    }
    try {
      await result.renderOnce()
      const expanded = result.captureCharFrame()
      expect(expanded).toContain("Used 2 tools (1 failed) ▾")
      expect(expanded).toContain("├ Read a.ts ▸")
      expect(expanded).toContain(`└ Read b.ts ${READ_ERROR} ▸`)
      expect(expanded).not.toMatch(/Show all|Show preview/)
      expect(await click(1)).toContain("first snapshot")
      expect(fetched).toEqual([])
      await click(4)
      expect(fetched).toEqual([`tool:${second.id}`])
      setRun(runOf(first, { ...second, content: "second snapshot" }))
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(/first snapshot[\s\S]*second snapshot/)
      expect(await click(1)).toContain("second snapshot")
    } finally {
      result.renderer.destroy()
    }
  })

  it.each(["search", "list", "custom_tool"])("reveals wrapped %s output beyond the first 20 displayed rows", async name => {
    const call = entry(name, { path: "src", pattern: "match" })
    const result = await renderToolRun(runOf({ ...call, content: `${"x".repeat(1700)}END` }), { tailCanGrow: false })
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      await result.mockMouse.click(4, 1)
      await result.renderOnce()
      const preview = result.captureCharFrame()
      expect(preview.split("\n").filter(line => line.includes("xxxx"))).toHaveLength(20)
      expect(preview).not.toContain("END")
      expect(preview).toContain("click to expand")
      await result.mockMouse.click(4, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("END")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("xxxx")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("xxxx")
      await result.mockMouse.click(4, 1)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("END")
      await result.mockMouse.click(4, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("click to expand")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps each file range and its error on its own row", async () => {
    const frame = await captureToolRun(runOf(read("deep/a.ts:1-20", "error"), read("deep/a.ts:21-40")))
    expect(frame).toContain(`├ Read a.ts:1-20 ${READ_ERROR}`)
    expect(frame).toContain("└ Read a.ts:21-40")
  })

  it("keeps full identifiers for grouped skill resources", async () => {
    const frame = await captureToolRun(runOf(
      readResource("alpha", "references/config.md"),
      readResource("beta", "templates/config.md"),
    ))
    expect(frame).toContain("├ Read Skill Resource alpha/references/config.md")
    expect(frame).toContain("└ Read Skill Resource beta/templates/config.md")
  })

  it("never merges a skill load into an adjacent resource read", async () => {
    const frame = await captureToolRun(runOf(
      loadSkill("implementation"),
      readResource("implementation", "references/guide.md"),
    ))
    expect(frame).toContain("├ Load Skill implementation")
    expect(frame).toContain("└ Read Skill Resource implementation/references/guide.md")
  })
})
