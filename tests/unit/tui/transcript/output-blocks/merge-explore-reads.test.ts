import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import { terminalTranscript } from "@tui/transcript/output-blocks/visible-output-blocks.js"
import { captureToolRun, renderToolRun } from "./tools/_tool-entry-render.js"
import type { ToolEntry } from "@infra/substrate/events/output-blocks"
import { getToolDisplay, resolveToolRowPresentation } from "@infra/substrate/output/tools/tool-display-registry.js"
import { toolRunRow } from "@tui/transcript/output-blocks/tool-entry-helpers.js"
import { foldReadRuns } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"

const CWD = "/workspace"
const READ_ERROR = "No such file or directory"

/** Every fixture goes through the shared resolver, so a merge test can never
 *  assert on a presentation the production path would not produce. */
interface ToolInput {
  readonly [key: string]: unknown
}

/** Merge fixtures never need a blocked row, whose status carries its own message. */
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
const list = (path: string): ToolEntry => entry("list", { path: `${CWD}/${path}` })
const search = (pattern: string): ToolEntry => entry("search", { pattern })
const loadSkill = (skillId: string, status: FixtureStatus = "completed"): ToolEntry =>
  entry("skill", { action: "load", skill_id: skillId }, status)
const readResource = (skillId: string, path: string): ToolEntry =>
  entry("skill", { action: "resource", skill_id: skillId, path })

const rows = (entries: readonly ToolEntry[]): string[] =>
  entries.map((row) => `${row.presentation.name}|${row.presentation.detail}`)

const mergeExploreReadRuns = (entries: ToolEntry[]) => foldReadRuns(entries).map(toolRunRow)

function runOf(...entries: ToolEntry[]) {
  const run = terminalTranscript(entries, false).timelineBlocks[0]
  if (run?.kind !== "toolRun") throw new Error("expected a tool run")
  return run
}

describe("terminal read rows", () => {
  it("keeps the preview and restores the opened skill output when merged calls separate again", async () => {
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
      expect(result.captureCharFrame()).toContain("Load Skill example, another")
      setRun({ ...run(), closed: true })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last step")
      expect(result.captureCharFrame()).toContain("Load Skill another")
      await result.mockMouse.click(8, 0)
      await result.renderOnce()
      await result.mockMouse.click(8, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last step")
      await result.mockMouse.click(8, 4)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("click to expand")
      expect(result.captureCharFrame()).not.toContain("last step")
      expect(result.captureCharFrame()).not.toMatch(/Show all|Show preview/)
    } finally { result.renderer.destroy() }
  })

  it("counts calls in a live preview and fetches only the individual reads opened after expansion", async () => {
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
      expect(result.captureCharFrame()).toContain("└ Read a.ts, b.ts")
      expect(result.captureCharFrame()).not.toMatch(/Show all|Show preview/)
      const expanded = await click(1)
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
      expect(result.captureCharFrame()).toContain("END")
      await result.mockMouse.click(4, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("click to expand")
    } finally {
      result.renderer.destroy()
    }
  })

  it("merges a run of consecutive reads while preserving every basename and range", () => {
    const out = mergeExploreReadRuns([
      read("src/tui/components/composer.tsx:261-380"),
      read("src/tui/components/composer.tsx:381-410"),
      read("src/a.ts"),
    ])

    expect(out).toHaveLength(1)
    expect(out[0]?.name).toBe("read")
    expect(rows(out)).toEqual(["Read|composer.tsx:261-380, composer.tsx:381-410, a.ts"])
    expect(out[0]?.detailSegments?.map((segment) => segment.text).join("")).toBe("composer.tsx:261-380, composer.tsx:381-410, a.ts")
  })

  it("leaves a lone read untouched so it keeps its path and range", () => {
    const out = mergeExploreReadRuns([read("deep/a.ts:1-20")])

    expect(out).toHaveLength(1)
    expect(rows(out)).toEqual(["Read|deep/a.ts:1-20"])
  })

  it("does not merge across list/search boundaries and preserves order", () => {
    const out = mergeExploreReadRuns([
      read("a.ts"),
      read("b.ts"),
      list("src"),
      read("c.ts"),
      search("x"),
    ])

    expect(rows(out)).toEqual([
      "Read|a.ts, b.ts",
      "List|src",
      "Read|c.ts",
      'Search|"x"',
    ])
  })

  it("keeps source reads and skill loads in separate comma-separated rows", () => {
    const out = mergeExploreReadRuns([
      loadSkill("implementation"),
      loadSkill("typescript-bun"),
      read("a.ts"),
      read("b.ts"),
      loadSkill("flywheel-uat"),
    ])

    expect(rows(out)).toEqual([
      "Load Skill|implementation, typescript-bun",
      "Read|a.ts, b.ts",
      "Load Skill|flywheel-uat",
    ])
  })

  it("keeps full identifiers for grouped skill resources", async () => {
    const frame = await captureToolRun(runOf(
      readResource("alpha", "references/config.md"),
      readResource("beta", "templates/config.md"),
    ))
    expect(frame).toContain("└ Read Skill Resource alpha/references/config.md, beta/templates/config.md")
  })

  it("never merges a skill load into an adjacent resource read", async () => {
    const frame = await captureToolRun(runOf(
      loadSkill("implementation"),
      readResource("implementation", "references/guide.md"),
    ))
    expect(frame).toContain("├ Load Skill implementation")
    expect(frame).toContain("└ Read Skill Resource implementation/references/guide.md")
  })

  it("merges consecutive load rows across every non-error outcome and keeps one name", () => {
    const out = mergeExploreReadRuns([
      loadSkill("alpha", "pending"),
      loadSkill("beta", "completed"),
      loadSkill("gamma", "interrupted"),
    ])

    expect(rows(out)).toEqual(["Load Skill|alpha, beta, gamma"])
    // A member still running keeps the run live, the shared read-run rule.
    expect(out[0]?.status).toBe("streaming")
    expect(out[0]?.rawCount).toBe(3)
  })

  it("folds an errored read into the run with a concise failure tag", () => {
    const out = mergeExploreReadRuns([
      read("a.ts"),
      read("b.ts", "error"),
      read("c.ts"),
    ])

    expect(out).toHaveLength(1)
    expect(rows(out)).toEqual([`Read|a.ts, b.ts ${READ_ERROR}, c.ts`])
    expect(out[0]?.status).toBe("error")
    expect(out[0]?.status === "error" ? out[0].errorMessage : undefined).toBe(READ_ERROR)
    expect(out[0]?.rawCount).toBe(3)
    expect(out[0]?.detailSegments).toEqual([
      { text: "a.ts" },
      { text: ", " },
      { text: "b.ts" },
      { text: " " },
      { text: READ_ERROR, tone: "error" },
      { text: ", " },
      { text: "c.ts" },
    ])
  })

  it("folds a trailing in-flight read into the run instead of rendering it separately", () => {
    // Reproduces the flicker: a streaming read used to stay its own row until it
    // completed, then collapse into the run a frame later. It must fold immediately.
    const out = mergeExploreReadRuns([
      read("a.ts"),
      read("b.ts"),
      read("c.ts", "streaming"),
    ])

    expect(out).toHaveLength(1)
    expect(rows(out)).toEqual(["Read|a.ts, b.ts, c.ts"])
    expect(out[0]?.status).toBe("streaming")
  })

  it("folds an eager read before its filename arrives", () => {
    const out = mergeExploreReadRuns([
      read("a.ts"),
      read("b.ts"),
      entry("read", {}, "streaming"),
    ])

    expect(out).toHaveLength(1)
    expect(rows(out)).toEqual(["Read|a.ts, b.ts, "])
  })

  it("renders a lone errored read concisely instead of its raw error", () => {
    const out = mergeExploreReadRuns([read("deep/a.ts:1-20", "error")])

    expect(out).toHaveLength(1)
    expect(rows(out)).toEqual([`Read|a.ts:1-20 ${READ_ERROR}`])
    expect(out[0]?.status).toBe("error")
    expect(out[0]?.detailSegments).toEqual([
      { text: "a.ts:1-20" },
      { text: " " },
      { text: READ_ERROR, tone: "error" },
    ])
  })
})
