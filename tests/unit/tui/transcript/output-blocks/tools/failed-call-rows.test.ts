import { formatMoment } from "../../../../../../src/protocol/client/format.js"
import { expect, it } from "bun:test"
import type { CapturedFrame } from "@opentui/core"
import { captureToolRun, renderToolRun } from "./_tool-entry-render.js"
import { getToolDisplay, resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createBlockDisclosureChannel } from "../../../../../../src/tui/context/transcript/block-disclosure.js"
import { toolRowBody } from "../../../../../../src/tui/transcript/output-blocks/tools/tool-row-body.js"
import { terminalTranscript, toolRunDisclosureKey } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"

const CWD = "/workspace"
const theme = resolveTheme(flywheelThemeJson, "dark")

function call(name: string, input: { readonly [key: string]: string }) {
  return {
    kind: "tool" as const, id: `${name}-${JSON.stringify(input)}`, name, timestamp: 0,
    presentation: resolveToolRowPresentation(name, input, CWD).presentation, action: getToolDisplay(name).action,
  }
}
const exec = (command: string): FrontendToolEntry => ({ ...call("bash", { command }), status: "completed" })

function runOf(blocks: readonly FrontendOutputBlock[]) {
  const [run, ...rest] = terminalTranscript(blocks, false).timelineBlocks
  if (run?.kind !== "toolRun" || rest.length > 0) throw new Error("expected one tool run")
  return run
}

const lines = (frame: string) => frame.trimEnd().split("\n").map(line => line.trim())
const colorOf = (frame: CapturedFrame, text: string) => frame.lines.flatMap(line => line.spans).find(span => span.text.includes(text))?.fg

// PI-INTERACTION-224
it("keeps a refused launch on one line at any width and opens it to the whole reason", async () => {
  const message = "The workflow file scratch/workflows/port-tasks.workflow.yaml is unavailable:\nthe file is not valid (1 problem)."
  const launch: FrontendOutputBlock = {
    kind: "agentGroup", containerKind: "workflow", id: "launch", toolUseId: "launch", label: "Port seven tasks", description: "", children: [], totalToolCount: 0, timestamp: 1,
    status: "error", failure: { title: "Workflow not started", message, guidance: "The agent chooses the next step.", detail: "Phase two has no brief." },
  }
  const run = runOf([exec("echo before"), launch, exec("echo after")])
  for (const width of [30, 60]) {
    const closed = lines(await captureToolRun(run, undefined, width, undefined, spans => {
      expect(colorOf(spans, "Workflow")?.equals(theme.chatCodeType)).toBe(true)
      expect(colorOf(spans, "Port seven")?.equals(theme.text)).toBe(true)
    }))
    expect(closed).toHaveLength(4)
    expect(closed[2]).toMatch(/^├ Workflow Port seven.*… ▸$/)
    const open = lines(await captureToolRun(run, 2, width))
    expect(open[2]).toBe(closed[2]!.replace("▸", "▾"))
    expect(open.at(-1)).toBe("└ Bash echo after")
    // The width can break the long path inside a word, so only the characters compare.
    expect(open.slice(3, -1).join("").replace(/[│\s]/g, "")).toBe(`${message}Phase two has no brief.`.replace(/\s/g, ""))
  }
  expect(lines(await captureToolRun(run, undefined, 170))[2]).toBe(`├ Workflow Port seven tasks ${message.replace("\n", " ")} ▸`)
})

// PI-INTERACTION-147, PI-INTERACTION-224
it("names only the file on the row of a failed edit or write, with or without a file link", async () => {
  const failed = { status: "error" as const, errorMessage: "Not found" }
  const frame = await captureToolRun(runOf([
    { ...call("edit", { path: `${CWD}/src/tasks.ts` }), ...failed, fileChangeKind: "replace", linkUri: `file://${CWD}/src/tasks.ts` },
    { ...call("edit", { input: "*** Update File: src/one.ts" }), ...failed, fileChangeKind: "patch" },
    { ...call("write", { path: `${CWD}/src/loader.ts` }), ...failed, fileChangeKind: "create", linkUri: `file://${CWD}/src/loader.ts` },
  ]))
  expect(lines(frame)).toEqual([`• Used 3 tools (3 failed) ▾ ${formatMoment(0)}`, "├ Edit tasks.ts Not found", "├ Edit one.ts Not found", "└ Write loader.ts Not found"])
})

it("shows a failed skill load with its name and a muted error", async () => {
  const run = runOf([{ ...call("skill", { action: "load", skill_id: "missing-skill" }), status: "error", errorMessage: "Skill not found" }])
  const frame = await captureToolRun(run, undefined, 100, undefined, spans => {
    expect(colorOf(spans, "Skill not found")?.equals(theme.textMuted)).toBe(true)
  })
  expect(frame).toContain("└ Load Skill missing-skill Skill not found")
  expect(frame).not.toContain("Failed to load")
})

it("keeps a paused run's count and adds its failed and interrupted calls", async () => {
  const run = runOf([
    { ...exec("false"), exitCode: 1 },
    { ...call("read", { path: `${CWD}/src/a.ts` }), status: "interrupted", linkUri: `file://${CWD}/src/a.ts` },
  ])
  const frame = await captureToolRun(run, undefined, 100, undefined, spans => {
    expect(colorOf(spans, "(1 failed, 1 interrupted)")?.equals(theme.textMuted)).toBe(true)
  })
  expect(frame).toContain("1 command, 1 read (1 failed, 1 interrupted)")
  expect(frame).not.toContain("·")
})

// PI-INTERACTION-149
it("gives an interrupted script that made no call its own row", async () => {
  const script: FrontendToolEntry = { ...call("code", { input: "return 1" }), status: "interrupted" }
  expect(lines(await captureToolRun(runOf([script])))).toEqual([`• Ran a command (1 interrupted) ▾ ${formatMoment(0)}`, "└ Code return 1 Interrupted"])
})

// PI-INTERACTION-149
it("opens a failed script to its code above its error, each with its own preview", async () => {
  const source = Array.from({ length: 40 }, (_, index) => `const line${index} = ${index}`).join("\n")
  const failed: FrontendToolEntry = {
    ...call("code", { input: source }), status: "error", errorMessage: "Boom", madeCalls: true,
    content: "Error: boom\n    at <program>:3:1", invocationBody: { content: source, filetype: "javascript", presentation: "disclosure" },
  }
  const run = runOf([failed, { ...exec("ls"), runCategoryOverride: "execute" }])
  const shown = async (...opened: readonly string[]) => {
    const disclosure = createBlockDisclosureChannel()
    disclosure.setDisclosure(toolRunDisclosureKey(run), false)
    for (const key of opened) disclosure.setDisclosure(key, true)
    const result = await renderToolRun(run, { width: 100, height: 60, disclosure })
    try {
      await result.renderOnce()
      await result.renderOnce()
      return lines(result.captureCharFrame())
    } finally { result.renderer.destroy() }
  }
  expect(await shown()).toEqual(["• Ran 2 commands (1 failed) ▸"])
  const group = toolRunDisclosureKey(run)
  expect(await shown(group)).toEqual([`• Ran 2 commands (1 failed) ▾ ${formatMoment(0)}`, "├ Code const line0 = 0 Boom ▸", "└ Bash ls"])
  const open = await shown(group, toolRowBody(failed, {}).key)
  expect(open[2]).toBe("│ const line0 = 0")
  expect(open.findIndex((line) => line.includes("Error: boom"))).toBeGreaterThan(open.findLastIndex((line) => line.includes("const line")))
  expect(open.join("\n")).not.toContain("line39")
  expect(open.join("\n")).toContain("more content")
})
