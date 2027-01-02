import { describe, expect, it, mock } from "bun:test"
import { TOOL_PREVIEW_LINE_LIMIT, type SystemBlock as SystemBlockType } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { mutationEvidenceFixture } from "../../../../fixtures/mutation-evidence-fixture.js"
import type { MutationEvidenceReader } from "../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import flywheelThemeJson from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { renderWindow, transcriptOf } from "../output-window/_output-window-transcript.js"

const theme = resolveTheme(flywheelThemeJson, "dark")

interface RenderSystemBlockOptions {
  height?: number
  width?: number
  onHydrateBody?: (blockId: string) => void
  evidenceReader?: MutationEvidenceReader
}

async function renderSystemBlock(block: SystemBlockType, opts?: RenderSystemBlockOptions) {
  const [{ testRender }, { createComponent }, { SystemBlock }, { ThemeProvider }, { MutationEvidenceProvider }, { BlockDisclosureProvider, createBlockDisclosureChannel }] = await Promise.all([
    import("../../../../helpers/tui-render.js"),
    import("solid-js/web"),
    import("../../../../../src/tui/transcript/output-blocks/system-block.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/mutation-evidence.js"),
    import("../../../../../src/tui/context/transcript/block-disclosure.js"),
  ])

  return testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(MutationEvidenceProvider, {
          reader: () => opts?.evidenceReader,
          get children() {
            return createComponent(BlockDisclosureProvider, {
              value: createBlockDisclosureChannel(),
              get children() {
                return createComponent(SystemBlock, { block, onHydrateBody: opts?.onHydrateBody })
              },
            })
          },
        })
      },
    }),
    { width: opts?.width ?? 80, height: opts?.height ?? 4 },
  )
}

/** Resting frame as its non-blank lines: the mouse parks below the block so the
 *  hover rail in the body gutter never enters the captured frame. */
async function restingFrameLines(result: Awaited<ReturnType<typeof renderSystemBlock>>, height: number): Promise<string[]> {
  await result.mockMouse.moveTo(79, height - 1)
  await result.renderOnce()
  return result.captureCharFrame()
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
}

function skillPatch(hunkLines: number): string {
  const lines = [
    "--- a/.flywheel/skills/provider-quirks/SKILL.md",
    "+++ b/.flywheel/skills/provider-quirks/SKILL.md",
    `@@ -1,${hunkLines} +1,${hunkLines} @@`,
  ]
  for (let index = 0; index < hunkLines; index += 1) lines.push(`+quirk ${index}`)
  return lines.join("\n")
}

function reviewNotice(over: Partial<SystemBlockType> = {}): SystemBlockType {
  return {
    kind: "system",
    id: "notice-1",
    message: "Updated skill: provider-quirks.",
    timestamp: Date.now(),
    ...over,
  }
}
async function retainedNotice(hunkLines: number) {
  const fixture = await mutationEvidenceFixture({ version: 1, files: [
    { path: ".flywheel/skills/provider-quirks/SKILL.md", change: "modified", unifiedDiff: skillPatch(hunkLines) },
  ], omissions: [] })
  return { block: reviewNotice({ mutationEvidence: fixture.evidence }), fixture }
}

describe("system block", () => {
  it("discloses reference-backed review paths in their original flat order", async () => {
    const fixture = await mutationEvidenceFixture([
      { path: "first/SKILL.md", patch: skillPatch(2), lines: 2 },
      { path: "second/SKILL.md", patch: skillPatch(2), lines: 2 },
    ])
    const result = await renderSystemBlock(reviewNotice({ mutationEvidence: fixture.evidence }), {
      height: 32, evidenceReader: fixture.reader,
    })
    try {
      await result.renderOnce()
      expect(fixture.calls).toHaveLength(0)
      expect(result.captureCharFrame()).not.toContain("first/SKILL.md")
      await result.mockMouse.click(2, 0)
      for (let frame = 0; frame < 4; frame++) { await result.renderOnce(); await fixture.settle() }
      const lines = await restingFrameLines(result, 32)
      expect(lines.filter(line => line.includes("SKILL.md"))).toEqual([
        "      first/SKILL.md",
        "      second/SKILL.md",
      ])
      expect(lines.filter(line => line.includes("quirk 0"))).toHaveLength(2)
      expect(lines.some(line => line.includes("reach") || line.includes("action:"))).toBe(false)
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("leaves one selectable blank row between a collapsed tool group and narration", async () => {
    const { result } = await renderWindow(transcriptOf([
      { kind: "tool", id: "read", name: "read", action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed", timestamp: 1 },
      { kind: "tool", id: "search", name: "search", action: "search", presentation: { name: "Search", detail: "sample" }, status: "completed", timestamp: 2 },
      { kind: "text", id: "reply", content: "Sample text", timestamp: 3 },
      { kind: "divider", id: "label", label: "New phase", timestamp: 4 },
    ]), 15)
    try {
      const lines = result.captureCharFrame().split("\n").map(line => line.slice(0, -1)) // Exclude the scrollbar.
      const heading = lines.findIndex(line => line.includes("1 read, 1 search ▸"))
      expect(heading).toBeGreaterThanOrEqual(0)
      expect(lines[heading + 1]?.trim()).toBe("")
      expect(lines[heading + 2]).toContain("Sample text")
      expect(lines[heading + 4]).toContain("New phase ─")
      await result.mockMouse.drag(2, heading + 1, 14, heading + 2)
      expect(result.renderer.getSelection()?.getSelectedText()).toContain("Sample")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a notice without mutations exactly as before, with no affordance", async () => {
    const result = await renderSystemBlock({ kind: "system", id: "sys-2", message: "Updated skill: `provider-quirks`.", timestamp: Date.now() })
    try {
      expect(await restingFrameLines(result, 4)).toEqual(["• Updated skill: provider-quirks."])
      await result.mockMouse.moveTo(2, 0)
      await result.renderOnce()
      const span = result.captureSpans().lines.flatMap(line => line.spans).find(candidate => candidate.text.includes("Updated skill:"))
      expect(span?.fg.equals(theme.secondary)).toBe(true)
      expect(span?.bg.equals(theme.backgroundElement)).toBe(false)
    } finally {
      result.renderer.destroy()
    }
  })

  it("separates literal provider words from a recorded request error", async () => {
    const message = "Model request failed. Try again. Provider detail: Invalid `name`\nUse letters"
    const result = await renderSystemBlock({ kind: "system", id: "failed", level: "error", message, timestamp: 0 })
    try {
      expect(await restingFrameLines(result, 4)).toEqual(["• Model request failed. Try again.", "  Invalid `name`", "  Use letters"])
      const spans = result.captureSpans().lines.flatMap(line => line.spans)
      expect(spans.find(span => span.text.includes("Try again"))?.fg.equals(theme.error)).toBe(true)
      expect(spans.find(span => span.text.includes("Invalid"))?.fg.equals(theme.textMuted)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders returned input verbatim with a muted header and readable words", async () => {
    const header = "Explorer finished before reading your message:"
    const words = "rename `foo` to `bar`"
    const message = `${header}\n\n${words}\n  keep  spacing`
    const result = await renderSystemBlock({ kind: "system", id: "returned-input:child:person:send", message, timestamp: 0 }, { height: 6 })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame().split("\n").slice(0, 4).map(line => line.slice(2).trimEnd()).join("\n")).toBe(message)
      const spans = result.captureSpans().lines.flatMap(line => line.spans)
      expect(spans.find(span => span.text.includes(header))?.fg.equals(theme.textMuted)).toBe(true)
      expect(spans.find(span => span.text.includes(words))?.fg.equals(theme.text)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a watch row as a muted label naming the command and its lines as readable text", async () => {
    const message = "ERROR one `x`\nERROR two"
    const result = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:42", message, timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "event", dropped: 2 } }, { height: 6 })
    try {
      expect(await restingFrameLines(result, 6)).toEqual(["• watch · tail -f app.log · 2 dropped", "  ERROR one `x`", "  ERROR two"])
      const spans = result.captureSpans().lines.flatMap(line => line.spans)
      expect(spans.find(span => span.text.includes("watch · tail"))?.fg.equals(theme.textMuted)).toBe(true)
      expect(spans.find(span => span.text.includes("ERROR two"))?.fg.equals(theme.text)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a watch's end row with how it ended in notice style, and a long event row with its first lines and a count of the rest", async () => {
    const end = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:end", message: "The watch reached its 300s deadline. It delivered 2 events.\npartial", timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "end" } }, { height: 6 })
    try {
      expect(await restingFrameLines(end, 6)).toEqual(["• watch ended · tail -f app.log", "  The watch reached its 300s deadline. It delivered 2 events.", "  partial"])
      const spans = end.captureSpans().lines.flatMap(line => line.spans)
      expect(spans.find(span => span.text.includes("deadline"))?.fg.equals(theme.textMuted)).toBe(true)
      expect(spans.find(span => span.text.includes("partial"))?.fg.equals(theme.text)).toBe(true)
    } finally {
      end.renderer.destroy()
    }
    const message = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n")
    const long = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:900", message, timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "event" } }, { height: 30 })
    try {
      const lines = await restingFrameLines(long, 30)
      expect(lines).toHaveLength(22)
      expect(lines[20]).toBe("  line 19")
      expect(lines[21]).toBe("  30 more lines ▸")
    } finally {
      long.renderer.destroy()
    }
  })

  // PI-AGENT-159: a watch with a summary is one closed line that counts its new lines and opens to them; its end
  // row says how it ended and opens to the unfinished line.
  it("renders a summarized watch event as one closed line that opens to its lines, and its end row with how it ended", async () => {
    const watch = { processId: "bash-bg-1", description: "gh pr checks 5576 --watch", summary: "Watch CI checks for PR 5576" }
    const event = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:42", message: "build pass\nlint pending\ntest fail", timestamp: 0, watch: { ...watch, kind: "event", dropped: 2 } }, { height: 8 })
    try {
      expect(await restingFrameLines(event, 8)).toEqual(["• Watch CI checks for PR 5576 · 3 new lines · 2 dropped ▸"])
      await event.mockMouse.click(2, 0)
      expect(await restingFrameLines(event, 8)).toEqual(["• Watch CI checks for PR 5576 · 3 new lines · 2 dropped ▾", "  build pass", "  lint pending", "  test fail"])
    } finally {
      event.renderer.destroy()
    }
    // In a narrow pane only the summary shortens: the label stays one line and keeps its count and chevron.
    const narrow = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:44", message: "build pass\nlint pending\ntest fail", timestamp: 0, watch: { ...watch, summary: "Monitor deployment pipeline status for staging environment rollout", kind: "event" } }, { height: 4, width: 45 })
    try {
      const [line, ...rest] = await restingFrameLines(narrow, 4)
      expect(rest).toEqual([])
      expect(line).toMatch(/^• Monitor depl.*\.\.\..* · 3 new lines ▸$/)
    } finally {
      narrow.renderer.destroy()
    }
    const single = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:50", message: "build pass", timestamp: 0, watch: { ...watch, kind: "event" } }, { height: 4 })
    try {
      expect(await restingFrameLines(single, 4)).toEqual(["• Watch CI checks for PR 5576 · 1 new line ▸"])
    } finally {
      single.renderer.destroy()
    }
    const end = await renderSystemBlock({ kind: "system", id: "watch:bash-bg-1:end", message: "The watched command exited with code 0 after 2m. It delivered 4 events.", timestamp: 0, watch: { ...watch, kind: "end" } }, { height: 4 })
    try {
      expect(await restingFrameLines(end, 4)).toEqual(["• Watch CI checks for PR 5576", "  The watched command exited with code 0 after 2m. It delivered 4 events."])
    } finally {
      end.renderer.destroy()
    }
  })

  it("loads a review diff only on disclosure through byte windows, without whole-body hydration", async () => {
    const hydrate = mock((_blockId: string) => {})
    const { block, fixture } = await retainedNotice(4)
    const result = await renderSystemBlock(block, { height: 32, evidenceReader: fixture.reader, onHydrateBody: hydrate })
    try {
      expect(await restingFrameLines(result, 32)).toEqual([
        "• Updated skill: provider-quirks. ▸",
      ])

      expect(hydrate).not.toHaveBeenCalled()
      expect(fixture.calls).toHaveLength(0)
      await result.mockMouse.moveTo(2, 0)
      await result.renderOnce()
      expect(result.captureSpans().lines[0]?.spans.find(span => span.text.includes("Updated skill:"))?.bg.equals(theme.backgroundElement)).toBe(true)
      await result.mockMouse.click(2, 0)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(await restingFrameLines(result, 32)).toEqual([
        "• Updated skill: provider-quirks. ▾",
        "      .flywheel/skills/provider-quirks/SKILL.md",
        "     1 +quirk 0",
        "     2 +quirk 1",
        "     3 +quirk 2",
        "     4 +quirk 3",
      ])

      expect(hydrate).not.toHaveBeenCalled()
      expect(fixture.calls.map(call => call.type)).toEqual(["mutationFiles", "mutationPatchWindow"])

      // The header takes only its text; the shown diff takes every cell,
      // including the space after its short last line.
      await result.mockMouse.click(60, 0)
      await result.renderOnce()
      const lastLine = result.captureCharFrame().split("\n").findIndex(line => line.includes("+quirk 3"))
      expect(await restingFrameLines(result, 32)).toHaveLength(6)
      await result.mockMouse.click(60, lastLine)
      expect(await restingFrameLines(result, 32)).toEqual([
        "• Updated skill: provider-quirks. ▸",
      ])
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  it("reveals the complete retained review mutation after disclosure", async () => {
    const { block, fixture } = await retainedNotice(TOOL_PREVIEW_LINE_LIMIT + 3)
    const result = await renderSystemBlock(block, { height: 64, evidenceReader: fixture.reader })
    try {
      expect(await restingFrameLines(result, 64)).toEqual([
        "• Updated skill: provider-quirks. ▸",
      ])

      await result.mockMouse.moveTo(2, 0)
      await result.renderOnce()
      await result.mockMouse.click(2, 0)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const expanded = await restingFrameLines(result, 64)
      expect(expanded.at(-1)).toBe("     23 +quirk 22")
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })
})
