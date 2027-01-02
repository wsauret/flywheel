import { describe, expect, it, mock, spyOn } from "bun:test"
import { TextAttributes, TextRenderable, type CapturedFrame, type Renderable } from "@opentui/core"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createComponent } from "solid-js/web"
import * as toolDetailHighlight from "../../../../../../src/tui/adapters/tool-detail-highlight.js"
import type { ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { terminalTranscript } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { bashPresentation, CWD, renderBashRow } from "./_bash-row-render.js"
import { renderToolRun } from "./_tool-entry-render.js"

const theme = resolveTheme(flywheelThemeJson, "dark")

async function renderBashBlock(tool: ToolEntry = {
  kind: "tool",
  id: "bash-block",
  name: "bash", action: "shell_exec",
  presentation: bashPresentation("bun run test"),
  status: "completed",
  content: "line one\nline two",
  timestamp: Date.now(),
}) {
  const [{ BlockRenderer }, { ThemeProvider }, { plainScroll, ScrollPreserveProvider }, { BlockDisclosureProvider, createBlockDisclosureChannel }] = await Promise.all([
    import("../../../../../../src/tui/transcript/output-blocks/block-renderer.js"),
    import("../../../../../../src/tui/context/theme.js"),
    import("../../../../../../src/tui/context/transcript/scroll-preserve.js"),
    import("../../../../../../src/tui/context/transcript/block-disclosure.js"),
  ])

  return testRender(
    () => createComponent(BlockDisclosureProvider, {
      value: createBlockDisclosureChannel(),
      get children() {
        return createComponent(ScrollPreserveProvider, {
          value: plainScroll,
          get children() {
            return createComponent(ThemeProvider, {
              mode: "dark",
              get children() {
                return createComponent(BlockRenderer, { block: terminalTranscript([tool], false).timelineBlocks[0]! })
              },
            })
          },
        })
      },
    }),
    { width: 80, height: 8 },
  )
}

function spanContaining(frame: CapturedFrame, text: string) {
  for (const line of frame.lines) {
    const span = line.spans.find((s) => s.text.includes(text))
    if (span) return span
  }
  return undefined
}

function pendingBashRow(id = "bash-row"): ToolEntry {
  return {
    kind: "tool",
    id,
    name: "bash", action: "shell_exec",
    presentation: bashPresentation("bun run test"),
    status: "pending",
    timestamp: Date.now(),
  }
}

describe("bash output rows", () => {
  it("shows a compact reference-backed mutation detail without disclosing its output", async () => {
    const row: ToolEntry = {
      kind: "tool", id: "compact-memory", name: "memory", action: "ui_meta", presentation: { name: "Memory", detail: "" },
      status: "completed", timestamp: 1, content: "hidden output",
      mutationEvidence: {
        version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 20_000_000, entries: 5000 },
        applied: 5000, retainedFiles: 5000, omissions: 0, notApplied: 0,
        added: 0, modified: 5000, removed: 0, addedLines: 1, removedLines: 1, conflictMarkers: 0,
        samples: [{ kind: "applied", path: "notes.md" }],
      },
    }
    const result = await renderBashRow(row, { hideOutput: true, width: 100 })
    try {
      await result.renderOnce()
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Memory notes.md, and 4999 more files")
      expect(frame).not.toContain("hidden output")
      expect(spanContaining(result.captureSpans(), "notes.md")?.fg?.equals(theme.text)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a grouped memory row from its canonical presentation, not the display name", async () => {
    const result = await renderBashRow({
      kind: "tool",
      id: "memory-row",
      name: "memory", action: "ui_meta",
      presentation: resolveToolRowPresentation("memory", { action: "replace", title: "Refine Bun runtime fact" }, CWD).presentation,
      status: "completed",
      timestamp: Date.now(),
    });
    try {
      await result.renderOnce();
      const frame = result.captureCharFrame();
      expect(frame).toContain("Replace Memory Refine Bun runtime fact");
      expect(frame).not.toContain("Update memory");
      expect(frame).not.toContain("Replaced existing memory");
    } finally {
      result.renderer.destroy();
    }
  });

  it("word-wraps a wide invocation body with the hanging indent instead of clipping", async () => {
    const result = await renderBashRow({
      kind: "tool",
      id: "bash-wide-invocation",
      name: "bash", action: "shell_exec",
      presentation: bashPresentation("run"),
      status: "completed",
      invocationBody: { content: "alpha bravo charlie delta echo foxtrot golf hotel", filetype: "bash" },
      timestamp: Date.now(),
    }, { width: 30 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()

      // Every word survives the narrow width: the line wraps, it does not clip.
      for (const word of ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]) {
        expect(frame).toContain(word)
      }
      // Continuation rows hang under the body start: the prefix "└ Bash run " is
      // 11 wide, so soft-wrapped lines indent 11 columns and never sit at the
      // rail column.
      expect(frame).toMatch(/\n {11}delta echo/)
      expect(frame).toMatch(/\n {11}golf hotel/)
    } finally {
      result.renderer.destroy()
    }
  })

  it("collapses command output by default and expands it dimmed on click", async () => {
    const result = await renderBashRow()
    try {
      await result.renderOnce()
      const collapsed = result.captureCharFrame()

      expect(collapsed).toContain("└ Bash bun run test ▸")
      expect(collapsed).not.toContain("line one")
      expect(collapsed).not.toContain("line two")

      await result.mockMouse.click(1, 0)
      // Hover state after a click is mock-timing dependent; park the mouse off
      // the row so the assertions see the resting render.
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()

      const expanded = result.captureCharFrame()
      expect(expanded).toContain("└ Bash bun run test ▾")
      expect(expanded).toMatch(/\n {2}line one/)
      expect(expanded).toMatch(/\n {2}line two/)

      // Hovering the block materializes the accent rail into the blank indent
      // column in front of the output lines.
      await result.mockMouse.moveTo(1, 1)
      await result.renderOnce()
      const hovered = result.captureCharFrame()
      expect(spanContaining(result.captureSpans(), "┣")?.fg.equals(theme.primary)).toBe(true)
      expect(hovered).toMatch(/\n┃ line one/)
      expect(hovered).toMatch(/\n┃ line two/)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()

      const spans = result.captureSpans()
      expect(spanContaining(spans, "line one")?.fg.equals(theme.textMuted)).toBe(true)
      expect(spanContaining(spans, "line two")?.fg.equals(theme.textMuted)).toBe(true)

      // Neither trailing header space nor a short body closes the row.
      await result.mockMouse.click(40, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("line one")
      await result.mockMouse.click(40, 1)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("line one")
      await result.mockMouse.click(5, 1)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("line one")
      await result.mockMouse.click(1, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("└ Bash bun run test ▸")
      expect(result.captureCharFrame()).not.toContain("line one")
    } finally {
      result.renderer.destroy()
    }
  })

  it("toggles pending live execution output on the compact row", async () => {
    const tool = { ...pendingBashRow(), content: "previous output" }
    const result = await renderBashRow(tool, {
      streamingToolText: { [tool.id]: { content: "live line one\nlive line two" } },
    })
    try {
      await result.renderOnce()
      const collapsed = result.captureCharFrame()

      expect(collapsed).toMatch(/^┗ Bash bun run test ▸/)
      expect(collapsed).not.toContain("live line one")
      expect(collapsed).not.toContain("live line two")

      await result.mockMouse.moveTo(3, 0)
      await result.renderOnce()
      const corner = spanContaining(result.captureSpans(), "┗")!
      expect(corner.fg.equals(theme.success)).toBe(true)
      expect(corner.attributes & (TextAttributes.BLINK | TextAttributes.BOLD)).toBe(TextAttributes.BOLD)

      await result.mockMouse.click(1, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      const expanded = result.captureCharFrame()
      expect(expanded).toMatch(/^┗ Bash bun run test ▾/)
      expect(expanded).toMatch(/\n {2}live line one/)
      expect(expanded).toMatch(/\n {2}live line two/)
      expect(expanded).not.toContain("1  live line one")
      expect(expanded).not.toContain("previous output")
      expect(spanContaining(result.captureSpans(), "live line one")?.fg.equals(theme.textMuted)).toBe(true)

      await result.mockMouse.moveTo(3, 1)
      await result.renderOnce()
      const hovered = result.captureSpans()
      expect(spanContaining(hovered, "┣")?.fg.equals(theme.success)).toBe(true)
      expect(spanContaining(hovered, "┃")?.fg.equals(theme.primary)).toBe(true)

      await result.mockMouse.click(1, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      const collapsedAgain = result.captureCharFrame()
      expect(collapsedAgain).toMatch(/^┗ Bash bun run test ▸/)
      expect(collapsedAgain).not.toContain("live line one")
      expect(collapsedAgain).not.toContain("live line two")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders the last 100 lines of pending live execution output on the compact row", async () => {
    const lines = Array.from({ length: 105 }, (_, i) => `exec-${String(i + 1).padStart(3, "0")}`)
    const tool = pendingBashRow("bash-tail")
    const result = await renderBashRow(tool, {
      height: 128,
      streamingToolText: { [tool.id]: { content: lines.join("\n") } },
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(1, 0)
      await result.renderOnce()
      const expanded = result.captureCharFrame()

      expect(expanded).not.toContain("more lines (click to expand)")
      expect(expanded).not.toContain("exec-005")
      expect(expanded).toContain("exec-006")
      expect(expanded).toContain("exec-105")
    } finally {
      result.renderer.destroy()
    }
  })

  it("previews settled output and reveals every retained line on demand", async () => {
    const lines = Array.from({ length: 1001 }, (_, i) => `grouped-exec-${String(i + 1).padStart(4, "0")}`)
    const result = await renderBashRow({
      kind: "tool",
      id: "bash-grouped-tail",
      name: "bash", action: "shell_exec",
      presentation: bashPresentation("seq 1 1001"),
      status: "completed",
      content: lines.join("\n"),
      timestamp: Date.now(),
    }, { height: 1010 })
    try {
      await result.renderOnce()
      await result.mockMouse.click(1, 0)
      await result.renderOnce()
      const preview = result.captureCharFrame()
      expect(preview).toContain("grouped-exec-0001")
      expect(preview).toContain("grouped-exec-0020")
      expect(preview).not.toContain("grouped-exec-0021")
      expect(preview).toContain("click to expand")
      await result.mockMouse.drag(2, 1, 15, 1)
      await result.renderOnce()
      expect(result.renderer.getSelection()?.getSelectedText() ?? "").toContain("grouped")
      expect(result.captureCharFrame()).toContain("click to expand")
      result.renderer.clearSelection()
      await result.mockMouse.click(4, 21)
      await result.renderOnce()
      const expanded = result.captureCharFrame()
      expect(expanded).toContain("grouped-exec-0001")
      expect(expanded).toContain("grouped-exec-1001")
      expect(expanded).not.toContain("more lines")
      expect(expanded).not.toContain("click to expand")
      expect(expanded).toContain("click to collapse")
      await result.mockMouse.click(40, 1)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("click to expand")
      expect(result.captureCharFrame()).not.toContain("grouped-exec-0021")
      await result.mockMouse.click(1, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("grouped-exec-0001")
    } finally {
      result.renderer.destroy()
    }
  })

  // PI-INTERACTION-198: a closed row shows the summary in plain words where the command was, and opening it shows
  // the command, highlighted, above its output.
  it("shows a summarized command as its summary and opens to the command above its output", async () => {
    const presentation = resolveToolRowPresentation("bash", { summary: "Run the unit tests", command: "bun run test &&\n  bun run lint" }, CWD).presentation
    const result = await renderBashRow({ kind: "tool", id: "bash-summary", name: "bash", action: "shell_exec", presentation, status: "completed", content: "line one", timestamp: Date.now() })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("└ Bash Run the unit tests ▸")
      expect(result.captureCharFrame()).not.toContain("bun run test")
      expect(spanContaining(result.captureSpans(), "Run the unit tests")?.fg.equals(theme.text)).toBe(true)
      await result.mockMouse.click(1, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      // The command keeps its line breaks and indentation.
      expect(result.captureCharFrame().split("\n").slice(0, 4).map((line) => line.trimEnd())).toEqual(["└ Bash Run the unit tests ▾", "  bun run test &&", "    bun run lint", "  line one"])
      expect(spanContaining(result.captureSpans(), "line one")?.fg.equals(theme.textMuted)).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })

  // A work count: the hidden command formats when the row opens, never on an update of its live output.
  it("formats a summarized command only when the row opens, never per update of its live output", async () => {
    const { createStore } = await import("solid-js/store")
    const [streaming, setStreaming] = createStore<{ [id: string]: { content: string } }>({})
    const presentation = resolveToolRowPresentation("bash", { summary: "Run the tool", command: "python3 tool.py --verbose" }, CWD).presentation
    const result = await renderBashRow({ kind: "tool", id: "bash-live-summary", name: "bash", action: "shell_exec", presentation, status: "pending", timestamp: Date.now() }, {
      streamingToolText: streaming,
      height: 40,
    })
    const highlight = spyOn(toolDetailHighlight, "highlightToolDetail")
    const updateOutput = async () => {
      highlight.mockClear()
      for (let line = 1; line <= 20; line += 1) setStreaming("bash-live-summary", "content", previous => `${previous}\nline ${line}`)
      await result.renderOnce()
      return highlight.mock.calls.length
    }
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(/^┗ Bash Run the tool ▸/)
      setStreaming("bash-live-summary", { content: "line 0" })
      expect(await updateOutput()).toBe(0)
      await result.mockMouse.click(1, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("python3 tool.py --verbose")
      expect(await updateOutput()).toBe(0)
    } finally {
      highlight.mockRestore()
      result.renderer.destroy()
    }
  })

  it.each([undefined, true])("keeps grouped live output until settlement with background=%s", async (background) => {
    const tool: ToolEntry = {
      kind: "tool",
      id: "bash-background-output",
      name: "bash", action: "shell_exec",
      presentation: bashPresentation("bun run dev"),
      status: "completed",
      ...(background === undefined ? {} : { background }),
      content: "Running in background...\nLog: /scratch/bash.log",
      timestamp: Date.now(),
    }
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const [active, setActive] = createSignal<ReadonlySet<string>>(new Set([tool.id]))
    const [current, setCurrent] = createSignal(tool)
    const [streaming, setStreaming] = createStore({ [tool.id]: { content: "tick 1\ntick 2" } })
    const result = await renderBashRow(current, {
      streamingToolText: streaming,
      managed: active,
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(2, 0)
      await result.renderOnce()
      const activeFrame = result.captureCharFrame()
      expect(activeFrame).toContain("tick 1")
      expect(activeFrame).toContain("tick 2")
      expect(activeFrame).not.toContain("Running in background")
      expect(activeFrame).not.toContain("/scratch/bash.log")

      setActive(new Set<string>())
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("tick 2")
      expect(result.captureCharFrame()).not.toContain("Running in background")
      batch(() => {
        setCurrent({ ...tool, content: "finished command output" })
        setStreaming(reconcile({}))
      })
      await result.renderOnce()
      const settledFrame = result.captureCharFrame()
      expect(settledFrame).toContain("finished command output")
      expect(settledFrame).not.toContain("Running in background")
      expect(settledFrame).not.toContain("tick 1")
      expect(settledFrame).not.toContain("tick 2")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps completed background Bash live output and stops it without toggling the grouped row", async () => {
    const tool: ToolEntry = {
      kind: "tool",
      id: "bash-background",
      name: "bash", action: "shell_exec",
      presentation: bashPresentation("bun run dev"),
      status: "completed",
      background: true,
      timestamp: Date.now(),
    }
    const stop = mock((_toolUseId: string) => {})
    const [active, setActive] = (await import("solid-js")).createSignal<ReadonlySet<string>>(new Set([tool.id]))
    const result = await renderBashRow(tool, {
      streamingToolText: { [tool.id]: { content: "server ready" } },
      managed: active,
      onStop: stop,
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("bun run dev")
      expect(result.captureCharFrame()).toContain("Stop")
      expect(result.captureCharFrame()).not.toContain("server ready")
      const descendants: unknown[] = [result.renderer.root]
      let textRenderableCount = 0
      for (const node of descendants) {
        if (node instanceof TextRenderable) textRenderableCount += 1
        if (node && typeof node === "object" && "getChildren" in node && typeof node.getChildren === "function") descendants.push(...node.getChildren())
      }
      expect(textRenderableCount).toBe(1)

      const stopColumn = result.captureCharFrame().split("\n")[0]!.indexOf("Stop")
      expect(stopColumn).toBeGreaterThan(0)
      await result.mockMouse.click(stopColumn, 0)
      await result.renderOnce()
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledWith(tool.id)
      expect(result.captureCharFrame()).not.toContain("server ready")

      await result.mockMouse.click(2, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("server ready")
      expect(stop).toHaveBeenCalledTimes(1)
      setActive(new Set<string>())
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Stop")
    } finally {
      result.renderer.destroy()
    }
  })

  it("detaches a held grouped Bash row without disclosing output", async () => {
    const tool = pendingBashRow("bash-grouped-held")
    const detach = mock((_toolUseId: string) => {})
    const result = await renderBashRow(tool, {
      width: 24,
      streamingToolText: { [tool.id]: { content: "server ready" } },
      held: () => new Set([tool.id]),
      onDetach: detach,
    })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Detach")
      expect(frame).not.toMatch(/Stop|server ready/)
      const lines = frame.split("\n")
      const controlRow = lines.findIndex((line) => line.includes("Detach"))
      const controlColumn = lines[controlRow]?.indexOf("Detach") ?? -1
      expect(controlRow).toBeGreaterThanOrEqual(0)
      expect(controlColumn).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(controlColumn + 1, controlRow)
      expect(detach).toHaveBeenCalledTimes(1)
      expect(detach).toHaveBeenCalledWith(tool.id)
      // A press can leave a frame in flight, and no capture can read during a frame.
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("server ready")
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows a held grouped command as waiting for CPU in the info color until it is released", async () => {
    const tool = pendingBashRow("bash-grouped-cpu")
    const [processorHeld, setProcessorHeld] = (await import("solid-js")).createSignal<ReadonlySet<string>>(new Set([tool.id]))
    const result = await renderBashRow(tool, {
      held: () => new Set([tool.id]),
      processorHeld,
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(/bun run test Waiting for CPU {2} Detach /)
      const note = spanContaining(result.captureSpans(), "Waiting for CPU")
      expect(note?.fg.equals(theme.info)).toBe(true)
      expect(note?.fg.equals(theme.textMuted)).toBe(false)
      expect(spanContaining(result.captureSpans(), "bun")?.fg.equals(theme.textMuted)).toBe(false)

      setProcessorHeld(new Set<string>())
      await result.renderOnce()
      const released = result.captureCharFrame()
      expect(released).not.toContain("Waiting for CPU")
      expect(released).toContain("Detach")
      expect(released).not.toMatch(/[▸▾]/)
    } finally {
      result.renderer.destroy()
    }
  })

  it("allows the blank line above a clickable row to start selection", async () => {
    const result = await renderBashBlock()
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 1)
      await result.renderOnce()
      await result.renderOnce()
      const commandRow = result.captureCharFrame().split("\n").findIndex(line => line.includes("bun run test"))
      expect(commandRow).toBeGreaterThan(0)
      await result.mockMouse.drag(6, commandRow, 20, commandRow)
      expect(result.renderer.getSelection()?.getSelectedText() ?? "").toBe("")

      await result.mockMouse.drag(0, commandRow - 1, 24, commandRow)
      const selected = result.renderer.getSelection()?.getSelectedText() ?? ""
      expect(selected).toContain("bun run test")
    } finally {
      result.renderer.destroy()
    }
  })

  it("strikes through interrupted commands without rendering them as errors", async () => {
    const result = await renderBashRow({
      kind: "tool",
      id: "bash-interrupted",
      name: "bash", action: "shell_exec",
      presentation: bashPresentation("bun run test"),
      status: "interrupted",
      timestamp: Date.now(),
    })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("└ Bash bun run test Interrupted")
      expect(frame).not.toContain("└ •")
      expect(frame).not.toContain("aborted")

      const spans = result.captureSpans()
      const commandStruck = ["bun", "run test"].some((text) => (((spanContaining(spans, text)?.attributes ?? 0) & TextAttributes.STRIKETHROUGH) === TextAttributes.STRIKETHROUGH))
      expect(commandStruck).toBe(true)
      const interrupted = spanContaining(spans, "Interrupted")
      expect(interrupted?.fg.equals(theme.error)).toBe(true)
      expect(((interrupted?.attributes ?? 0) & TextAttributes.STRIKETHROUGH)).toBe(0)
    } finally {
      result.renderer.destroy()
    }
  })

  it("hydrates an expanded row when a repave strips its output to a wire-omitted count", async () => {
    const { createSignal } = await import("solid-js")
    const [tool, setTool] = createSignal<ToolEntry>(pendingBashRow("bash-repave"))
    const hydrate = mock((_blockId: string) => {})
    const result = await renderBashRow(tool, {
      streamingToolText: { "bash-repave": { content: "live line" } },
      onHydrateBody: hydrate,
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(1, 0)
      await result.mockMouse.moveTo(79, 7)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("live line")
      expect(hydrate).not.toHaveBeenCalled()

      // The durable view replaces the live block with a wire-truncated form:
      // the expanded row must fetch its body without another click.
      setTool({ ...tool(), status: "completed", contentOmittedLines: 3 })
      await result.renderOnce()
      expect(hydrate).toHaveBeenCalledTimes(1)
      expect(hydrate).toHaveBeenCalledWith("tool:bash-repave")
    } finally {
      result.renderer.destroy()
    }
  })

  // The transcript store keeps the last live text in `content` beside the omission until the body is read.
  it("keeps the opened live lines in the same text and scroll place through settlement until the result replaces them", async () => {
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const running = pendingBashRow("bash-settles")
    const live = Array.from({ length: 80 }, (_, line) => `live ${line}`).join("\n")
    const [tool, setTool] = createSignal<ToolEntry>(running)
    const [streaming, setStreaming] = createStore<{ [id: string]: { content: string } }>({ [running.id]: { content: live } })
    const hydrate = mock((_blockId: string) => {})
    const result = await renderToolRun(() => ({ kind: "toolRun", id: "run", status: "active", children: [tool()], timestamp: 1, closed: false }), { streamingToolText: streaming, onHydrateBody: hydrate, height: 20, scroll: true })
    const text = () => {
      const nodes: Renderable[] = [result.renderer.root]
      for (const node of nodes) nodes.push(...node.getChildren())
      return nodes.find((node) => node instanceof TextRenderable && node.plainText.includes("live 79"))
    }
    const lines = () => result.captureCharFrame().split("\n")
    try {
      await result.renderOnce()
      await result.mockMouse.click(8, lines().findIndex((line) => line.includes("bun run test")))
      await result.mockMouse.moveTo(79, 19)
      await result.renderOnce()
      result.scrollTo(40)
      await result.renderOnce()
      const before = lines()
      const node = text()
      expect(before.filter((line) => line.includes("live "))).toHaveLength(20)
      const settled: ToolEntry = { ...running, status: "completed", content: live, contentOmittedLines: 90 }
      batch(() => { setStreaming(reconcile({})); setTool(settled) })
      await result.renderOnce()
      expect(lines()).toEqual(before)
      expect(result.scrollTop()).toBe(40)
      expect(text()).toBe(node!)
      expect(hydrate).toHaveBeenCalledWith(`tool:${running.id}`)
      // A failed read answers nothing, so the row stays.
      await result.renderOnce()
      expect(lines()).toEqual(before)
      expect(result.scrollTop()).toBe(40)
      const { contentOmittedLines: _omitted, ...answered } = settled
      setTool({ ...answered, content: "the whole result" })
      await result.renderOnce()
      expect(lines().join("\n")).toContain("the whole result")
      expect(lines().join("\n")).not.toContain("live ")
    } finally { result.renderer.destroy() }
  })

  it("does not hydrate a collapsed wire-omitted row until it is expanded", async () => {
    const hydrate = mock((_blockId: string) => {})
    const result = await renderBashRow({
      ...pendingBashRow("bash-omitted"),
      status: "completed",
      contentOmittedLines: 3,
    }, { onHydrateBody: hydrate })
    try {
      await result.renderOnce()
      expect(hydrate).not.toHaveBeenCalled()

      await result.mockMouse.click(1, 0)
      await result.renderOnce()
      expect(hydrate).toHaveBeenCalledTimes(1)
      expect(hydrate).toHaveBeenCalledWith("tool:bash-omitted")
    } finally {
      result.renderer.destroy()
    }
  })
})
