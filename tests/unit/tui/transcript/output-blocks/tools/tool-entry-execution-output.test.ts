import { describe, expect, it, mock } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { spinnerPattern } from "../../../../../helpers/tui-render.js"
import type { ToolEntry as ToolEntryType } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { personShellRow } from "../../../../../../src/infra/substrate/output/projector/structured-output-state.js"
import { OutputProjector } from "../../../../../../src/infra/substrate/output/projector/output-projector.js"
import { terminalTranscript } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { captureToolRun, renderToolEntry } from "./_tool-entry-render.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"

const theme = resolveTheme(flywheelThemeJson, "dark")

function pendingBashEntry(id = "bash-1"): ToolEntryType {
  return {
    kind: "tool",
    id,
    name: "bash", action: "shell_exec",
    presentation: { name: "Bash", detail: "bun run test" },
    status: "pending",
    timestamp: 1,
  }
}

describe("tool entry execution output", () => {
  it("shows the person's live output and exact Stop target, then the exit and retained preview in the same standalone row", async () => {
    const { createSignal, batch } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const tool = personShellRow("person-shell:run", "git status --short", { timestamp: Date.now() }, "Bash", "/work/store")
    const [block, settle] = createSignal<ToolEntryType>(tool)
    const [managed, setManaged] = createSignal(new Set(["other"]))
    const [streamingToolText, stream] = createStore<{ [id: string]: { content: string } }>({})
    const onStop = mock((_id: string) => {})
    const result = await renderToolEntry(block, { width: 40, managed, onStop, streamingToolText })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame().replaceAll("\u00a0", " ")).toContain("Status unknown")
      expect(result.captureCharFrame()).not.toMatch(/Ended|Running|Stop/)
      setManaged(new Set([tool.id, "other"]))
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("You · Bash git status --short")
      expect(result.captureCharFrame()).toContain("Running")
      expect(result.captureCharFrame()).toContain("/work/store")
      expect(result.captureCharFrame()).not.toContain("▾")
      stream(tool.id, { content: `${"earlier\n".repeat(30)}latest` })
      await result.flush()
      const lines = result.captureCharFrame().split("\n")
      expect(lines.join("\n")).toContain("latest")
      expect(lines.join("\n")).toContain("click to expand")
      const row = lines.findIndex(line => line.includes("Stop"))
      expect(row).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(lines[row]!.indexOf("Stop"), row)
      expect(onStop).toHaveBeenCalledWith(tool.id)
      batch(() => {
        setManaged(new Set(["other"]))
        stream(reconcile({}))
        settle({ ...tool, endedAt: Date.now(), personShell: { shell: "Bash", outcome: "completed" }, exitCode: 0, content: "final line" })
      })
      await result.flush()
      const frame = result.captureCharFrame()
      expect(frame.replaceAll("\u00a0", " ")).toContain("Exit 0")
      expect(result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("Exit"))?.fg.equals(theme.success)).toBe(true)
      expect(frame).not.toContain("Stop")
      expect(frame).not.toContain("latest")
      expect(frame).toContain("final line")
      await result.mockMouse.click(5, 0)
      await result.flush()
      expect(result.captureCharFrame()).not.toContain("final line")
    } finally { result.renderer.destroy() }
  })

  it("keeps a person's latest lines in view through settlement and reads the omitted lines only on expansion", async () => {
    const { createSignal, batch } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const tool = personShellRow("person-shell:tail", "make", { timestamp: 1 }, "Bash", "/work")
    const [block, setBlock] = createSignal<ToolEntryType>(tool)
    const [managed, setManaged] = createSignal<ReadonlySet<string>>(new Set([tool.id]))
    const content = `${Array.from({ length: 26 }, (_, i) => `output line ${i}`).join("\n")}\n${"wrapping words ".repeat(24)}\nFINAL SUMMARY\n`
    const [streamingToolText, stream] = createStore<{ [id: string]: { content: string } }>({ [tool.id]: { content } })
    const onHydrateBody = mock((_id: string) => {})
    const result = await renderToolEntry(block, { width: 40, height: 45, managed, streamingToolText, onHydrateBody })
    try {
      await result.flush()
      const running = result.captureCharFrame()
      expect(running).toContain("FINAL SUMMARY")
      expect(running).toContain("wrapping words wrapping words")
      const settled = { ...tool, endedAt: 2, personShell: { shell: "Bash" as const, outcome: "completed" as const }, exitCode: 0 }
      batch(() => {
        setManaged(new Set<string>())
        stream(reconcile({}))
        setBlock({ ...settled, content })
      })
      await result.flush()
      const outputOf = (frame: string) => frame.slice(frame.indexOf("output line")).trimEnd()
      expect(outputOf(result.captureCharFrame())).toBe(outputOf(running))
      // A range or a settlement over the byte limit carries only the tail and counts the lines before it.
      setBlock({ ...settled, content: "FINAL SUMMARY", contentOmittedLines: 27 })
      await result.flush()
      const frame = result.captureCharFrame()
      expect(frame).toContain("FINAL SUMMARY")
      expect(onHydrateBody).not.toHaveBeenCalled()
      const lines = frame.split("\n")
      const toggle = lines.findIndex(line => line.includes("click to expand"))
      await result.mockMouse.click(lines[toggle]!.indexOf("click"), toggle)
      await result.flush()
      expect(onHydrateBody.mock.calls).toEqual([[`tool:${tool.id}`]])
    } finally { result.renderer.destroy() }
  })

  it("shows the handoff summary beside a settled read and opens its report separately", async () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" })
    const input = { summary: "Checked src/lib/engine.ts and tests.", path: "report.md" }
    projector.apply({ type: "tool-use", toolUseId: "read", name: "read", input: { path: input.path }, timestamp: 1 })
    projector.apply({ type: "tool-result", toolUseId: "read", outcome: "ok", timestamp: 2 })
    projector.apply({ type: "tool-use", toolUseId: "report", name: "handoff", input, timestamp: 3 })
    projector.apply({ type: "tool-result", toolUseId: "report", outcome: "ok", timestamp: 4 })
    const { timelineBlocks } = terminalTranscript(projector.getBlocks(), false)
    const [group, handoff] = timelineBlocks
    if (group?.kind !== "toolRun" || handoff?.kind !== "tool") throw new Error("expected a group followed by a standalone handoff")
    expect((await captureToolRun(group)).trim()).toBe("• Read report.md")
    const result = await renderToolEntry(handoff)
    try {
      await result.renderOnce()
      expect(result.captureCharFrame().trim()).toBe(`• Handoff ${input.summary} ▸`)
      const headline = result.captureSpans().lines[0]?.spans.find(span => span.text.includes(input.summary))
      expect(headline?.fg.equals(theme.text)).toBe(true)
      expect(headline!.attributes & TextAttributes.BLINK).toBe(0)
      await result.mockMouse.click(8, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain(`"summary": "${input.summary}"`)
    } finally { result.renderer.destroy() }
  })

  it("keeps the opened live lines of a standalone call through settlement until its result is read", async () => {
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const running = pendingBashEntry("standalone")
    const live = Array.from({ length: 40 }, (_, line) => `live ${line}`).join("\n")
    const [block, setBlock] = createSignal<ToolEntryType>(running)
    const [streamingToolText, stream] = createStore<{ [id: string]: { content: string } }>({ [running.id]: { content: live } })
    const result = await renderToolEntry(block, { height: 60, streamingToolText })
    const body = () => result.captureCharFrame().split("\n").slice(1)
    try {
      await result.renderOnce()
      await result.mockMouse.click(8, 0)
      await result.mockMouse.moveTo(79, 59)
      await result.renderOnce()
      const before = body()
      expect(before.filter((line) => line.includes("live "))).toHaveLength(40)
      batch(() => { stream(reconcile({})); setBlock({ ...running, status: "completed", content: live, contentOmittedLines: 50 }) })
      await result.renderOnce()
      await result.renderOnce()
      expect(body()).toEqual(before)
      setBlock({ ...running, status: "completed", content: "the whole result" })
      await result.renderOnce()
      expect(body().join("\n")).toContain("the whole result")
      expect(body().join("\n")).not.toContain("live ")
    } finally { result.renderer.destroy() }
  })

  it("lets a reader close an omitted standalone result before the fetch completes", async () => {
    const { createSignal } = await import("solid-js")
    const [block, setBlock] = createSignal<ToolEntryType>({
      ...pendingBashEntry(), name: "custom", presentation: { name: "Custom", detail: "" },
      status: "completed", contentOmittedLines: 21,
    })
    const result = await renderToolEntry(block)
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      const { contentOmittedLines: _omitted, ...hydrated } = block()
      setBlock({ ...hydrated, content: `${"result\n".repeat(20)}last line` })
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("result")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("last line")
      expect(result.captureCharFrame()).toContain("click to expand")
      await result.mockMouse.click(8, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("last line")
    } finally {
      result.renderer.destroy()
    }
  })

  it("toggles only the last 100 live lines from the pending command header", async () => {
    const block = pendingBashEntry("bash-standalone-tail")
    const lines = Array.from({ length: 101 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}`)
    const result = await renderToolEntry(block, {
      height: 104,
      streamingToolText: { [block.id]: { content: lines.join("\n") } },
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      await result.mockMouse.moveTo(79, 103)
      await result.renderOnce()
      const expanded = result.captureCharFrame().trimEnd().split("\n")
      expect(expanded[0]).toContain("▾")
      expect(expanded.slice(1).map(line => line.trimEnd())).toEqual(["", ...lines.slice(1).map(line => `    ${line}`)])

      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      const collapsed = result.captureCharFrame()
      expect(collapsed).toContain("▸")
      expect(collapsed).not.toContain("line-")
    } finally {
      result.renderer.destroy()
    }
  })

  it("offers disclosure only when output arrives and settles the expanded body in place", async () => {
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const pending = pendingBashEntry("bash-settle")
    const [block, setBlock] = createSignal<ToolEntryType>(pending)
    const [streaming, setStreaming] = createStore<{ [id: string]: { content: string } }>({})
    const result = await renderToolEntry(() => block(), {
      streamingToolText: streaming,
    })

    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toMatch(/[▸▾]/)
      setStreaming(pending.id, { content: "line one\nline two" })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▸")
      await result.mockMouse.click(4, 0)
      await result.mockMouse.moveTo(79, 31)
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(/\n {4}line one/)

      // Completion swaps the live execution tail for the block's final
      // content. The body stays disclosed and the same renderable is
      // overwritten in place: the very next frame shows the settled,
      // line-numbered content with no empty intermediate body.
      batch(() => {
        setBlock({ ...pending, status: "completed", content: "line one\nline two\nline three" })
        setStreaming(reconcile({}))
      })
      await result.renderOnce()
      const settled = result.captureCharFrame()
      expect(settled).toContain("1  line one")
      expect(settled).toContain("3  line three")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps streaming-status records on the input streaming path", async () => {
    const block: ToolEntryType = {
      kind: "tool",
      id: "bash-streaming",
      name: "bash", action: "shell_exec",
      presentation: { name: "Bash", detail: "bun run test" },
      status: "streaming",
      timestamp: 1,
    }
    const result = await renderToolEntry(block, {
      streamingToolText: { [block.id]: { content: "input line" } },
    })

    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()

      expect(frame).toContain("1  input line")
      expect(frame).not.toContain("▸")
      expect(frame).not.toContain("▾")
      await result.mockMouse.click(8, 2)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("1  input line")
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([undefined, false, true])("keeps the latest tail across restoration and settlement with background=%s", async (background) => {
    const block: ToolEntryType = {
      ...pendingBashEntry("bash-background-output"),
      status: "completed",
      ...(background === undefined ? {} : { background }),
      content: "Running in background...\nLog: /scratch/bash.log",
    }
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const [active, setActive] = createSignal<ReadonlySet<string>>(new Set([block.id]))
    const [current, setCurrent] = createSignal(block)
    const [streaming, setStreaming] = createStore({ [block.id]: { content: "tick 1\ntick 2" } })
    const result = await renderToolEntry(current, {
      streamingToolText: streaming,
      managed: active,
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("tick 1")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      const activeFrame = result.captureCharFrame()
      expect(activeFrame).toContain("tick 1")
      expect(activeFrame).toContain("tick 2")
      expect(activeFrame).not.toContain("Running in background")
      expect(activeFrame).not.toContain("/scratch/bash.log")

      batch(() => {
        setCurrent({
          ...pendingBashEntry(block.id),
          status: "completed",
          content: "restored old output",
        })
        setStreaming(block.id, "content", "tick 2\ntick 3")
      })
      await result.renderOnce()
      const restoredFrame = result.captureCharFrame()
      expect(restoredFrame).toContain("tick 3")
      expect(restoredFrame).not.toContain("tick 1")
      expect(restoredFrame).not.toContain("restored old output")

      setActive(new Set<string>())
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("tick 3")
      expect(result.captureCharFrame()).not.toContain("Running in background")

      batch(() => {
        setCurrent({ ...block, content: "tick 1\ntick 2\nfinished" })
        setStreaming(reconcile({}))
      })
      await result.renderOnce()
      const settledFrame = result.captureCharFrame()
      expect(settledFrame).toContain("tick 1")
      expect(settledFrame).toContain("tick 2")
      expect(settledFrame).toContain("finished")
      expect(settledFrame).toContain("3  finished")
      expect(settledFrame).not.toContain("Running in background")
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows and targets stop on an active standalone background Bash entry without toggling it", async () => {
    const block: ToolEntryType = { ...pendingBashEntry("bash-background"), status: "completed", background: true }
    const stop = mock((_toolUseId: string) => {})
    const result = await renderToolEntry(block, {
      streamingToolText: { [block.id]: { content: "server ready" } },
      managed: () => new Set([block.id]),
      onStop: stop,
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Stop")
      expect(result.captureCharFrame()).not.toContain("server ready")

      await result.mockMouse.click(25, 0)
      await result.renderOnce()
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledWith(block.id)
      expect(result.captureCharFrame()).not.toContain("server ready")

      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("server ready")
    } finally {
      result.renderer.destroy()
    }
  })

  it("detaches a held standalone Bash entry before disclosure and gives detach precedence over stop", async () => {
    const block = pendingBashEntry("bash-held")
    const { createSignal } = await import("solid-js")
    const [held, setHeld] = createSignal<ReadonlySet<string>>(new Set([block.id]))
    const [managed, setManaged] = createSignal<ReadonlySet<string>>(new Set([block.id]))
    const detach = mock((_toolUseId: string) => {})
    const stop = mock((_toolUseId: string) => {})
    const result = await renderToolEntry(block, {
      width: 18,
      streamingToolText: { [block.id]: { content: "server ready" } },
      held,
      managed,
      onDetach: detach,
      onStop: stop,
    })
    try {
      await result.renderOnce()
      let lines = result.captureCharFrame().split("\n")
      const detachRow = lines.findIndex(line => line.includes("Detach"))
      expect(detachRow).toBeGreaterThan(0)
      expect(lines.join("\n")).not.toContain("Stop")
      const detachColumn = lines[detachRow]!.indexOf("Detach")
      await result.mockMouse.click(detachColumn + 1, detachRow)
      expect(detach).toHaveBeenCalledTimes(1)
      expect(detach).toHaveBeenCalledWith(block.id)
      expect(stop).not.toHaveBeenCalled()
      // A press can leave a frame in flight, and no capture can read during a frame.
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("server ready")

      setHeld(new Set<string>())
      await result.renderOnce()
      lines = result.captureCharFrame().split("\n")
      expect(lines.join("\n")).toContain("Stop")
      expect(lines.join("\n")).not.toContain("Detach")
      setManaged(new Set<string>())
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Stop")
      expect(result.captureCharFrame()).not.toContain("Detach")
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows a held background command as waiting for CPU and keeps its spinner and stop", async () => {
    const block: ToolEntryType = { ...pendingBashEntry("bash-cpu"), status: "completed", background: true }
    const [processorHeld, setProcessorHeld] = (await import("solid-js")).createSignal<ReadonlySet<string>>(new Set([block.id]))
    const result = await renderToolEntry(block, {
      managed: () => new Set([block.id]),
      processorHeld,
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toMatch(new RegExp(`${spinnerPattern.source} Bash bun run test Waiting for CPU {2}\u00a0Stop\u00a0`))
      const note = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("Waiting for CPU"))
      expect(note?.fg.equals(theme.info)).toBe(true)
      expect(note?.fg.equals(theme.textMuted)).toBe(false)

      setProcessorHeld(new Set<string>())
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Waiting for CPU")
      expect(result.captureCharFrame()).toMatch(new RegExp(`${spinnerPattern.source} Bash bun run test {2}\u00a0Stop\u00a0`))
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows a spinner and targeted stop control for an active benchmark", async () => {
    const block: ToolEntryType = {
      kind: "tool",
      id: "benchmark-1",
      name: "benchmark", action: "benchmark_run",
      presentation: { name: "Resume Benchmark", detail: "implementer-run" },
      status: "completed",
      timestamp: 1,
    }
    const stop = mock((_toolUseId: string) => {})
    const [active, setActive] = (await import("solid-js")).createSignal<ReadonlySet<string>>(new Set([block.id]))
    const result = await renderToolEntry(block, { managed: active, onStop: stop })
    try {
      await result.renderOnce()
      const activeFrame = result.captureCharFrame()
      expect(activeFrame).toMatch(new RegExp(`${spinnerPattern.source} Resume Benchmark implementer-run  \u00a0Stop\u00a0`))

      const stopColumn = activeFrame.split("\n")[0]?.indexOf("Stop") ?? -1
      expect(stopColumn).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(stopColumn + 1, 0)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledWith(block.id)

      setActive(new Set<string>())
      await result.renderOnce()
      const settledFrame = result.captureCharFrame()
      expect(settledFrame).toContain("• Resume Benchmark implementer-run")
      expect(settledFrame).not.toContain("Stop")
      expect(settledFrame).not.toMatch(spinnerPattern)
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps stop visible and targeted when an active benchmark header exceeds the terminal width", async () => {
    const block: ToolEntryType = {
      kind: "tool",
      id: "benchmark-long",
      name: "benchmark", action: "benchmark_run",
      presentation: { name: "Resume Benchmark", detail: "implementer-2026-08-08T04-50-28-280Z" },
      status: "completed",
      timestamp: 1,
    }
    const stop = mock((_toolUseId: string) => {})
    const result = await renderToolEntry(block, {
      width: 40,
      managed: () => new Set([block.id]),
      onStop: stop,
    })
    try {
      await result.renderOnce()
      const lines = result.captureCharFrame().split("\n")
      const stopRow = lines.findIndex(line => line.includes("Stop"))
      expect(stopRow).toBeGreaterThan(0)
      expect(lines.map(line => line.trim()).join("")).toContain("implementer-2026-08-08T04-50-28-280Z")
      const stopColumn = lines[stopRow]!.indexOf("Stop")
      expect(stopColumn).toBeGreaterThanOrEqual(0)
      expect(stopColumn + "Stop".length).toBeLessThanOrEqual(40)

      await result.mockMouse.click(stopColumn + 1, stopRow)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledWith(block.id)
    } finally {
      result.renderer.destroy()
    }
  })

  it("shows stop when the active header has exactly the stop control's available width", async () => {
    const block: ToolEntryType = {
      kind: "tool",
      id: "benchmark-minimum",
      name: "benchmark", action: "benchmark_run",
      presentation: { name: "Resume Benchmark", detail: "long-result-id" },
      status: "completed",
      timestamp: 1,
    }
    const result = await renderToolEntry(block, {
      width: 10,
      managed: () => new Set([block.id]),
      onStop: () => {},
    })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Stop")
    } finally {
      result.renderer.destroy()
    }
  })

  it("hangs a standalone card's full wrapped detail under its first segment", async () => {
    const result = await renderToolEntry({
      kind: "tool", id: "long-detail", name: "web", action: "search", status: "completed", timestamp: 0,
      presentation: { name: "Tool", detail: "first segment ".repeat(6) + "visible-tail" },
    }, { width: 60 })
    try {
      await result.renderOnce()
      const lines = result.captureCharFrame().split("\n")
      expect(lines.findIndex(line => line.includes("visible-tail"))).toBeGreaterThan(0)
      const header = lines.find(line => line.includes("Tool first segment"))!
      const detailColumn = header.indexOf("first segment")
      const continuationLines = lines.filter(line => !line.includes("Tool") && /first|segment|visible-tail/.test(line))
      expect(continuationLines.length).toBeGreaterThan(0)
      for (const line of continuationLines) expect(line.search(/\S/)).toBe(detailColumn)
    } finally {
      result.renderer.destroy()
    }
  })

  it("hydrates an expanded body when a repave strips its content to a wire-omitted count", async () => {
    const { createSignal } = await import("solid-js")
    const [block, setBlock] = createSignal<ToolEntryType>(pendingBashEntry("bash-repave"))
    const hydrate = mock((_blockId: string) => {})
    const result = await renderToolEntry(block, {
      streamingToolText: { "bash-repave": { content: "live line" } },
      onHydrateBody: hydrate,
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      await result.mockMouse.moveTo(79, 31)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("live line")
      expect(hydrate).not.toHaveBeenCalled()

      // The durable view replaces the live block with a wire-truncated form:
      // the open body must fetch its content without another click.
      setBlock({ ...block(), status: "completed", contentOmittedLines: 3 })
      await result.renderOnce()
      expect(hydrate).toHaveBeenCalledTimes(1)
      expect(hydrate).toHaveBeenCalledWith("tool:bash-repave")
    } finally {
      result.renderer.destroy()
    }
  })

  it("starts a sent message collapsed and opens only its text, including omitted invocation hydration", async () => {
    const { batch, createSignal } = await import("solid-js")
    const { createStore, reconcile } = await import("solid-js/store")
    const [block, setBlock] = createSignal<ToolEntryType>({
      kind: "tool", id: "message", name: "message_session", action: "ui_meta", status: "streaming", timestamp: 1,
      presentation: { name: "Message to", detail: "Session · Release" },
    })
    const [streaming, setStreaming] = createStore({ [block().id]: { content: "Use the old parser" } })
    const hydrate = mock((_id: string) => {})
    const result = await renderToolEntry(block, { onHydrateBody: hydrate, streamingToolText: streaming })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Message to Session · Release")
      expect(result.captureCharFrame()).not.toContain("Use the old parser")
      expect(result.captureCharFrame()).not.toContain("Delivered")
      batch(() => {
        setBlock({ ...block(), status: "completed",
          invocationBody: { content: "Use the old parser", filetype: "text", presentation: "disclosure" }, content: "Delivered" })
        setStreaming(reconcile({}))
      })
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Use the old parser")
      expect(result.captureCharFrame()).not.toContain("Delivered")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Use the old parser")
      expect(result.captureCharFrame()).not.toContain("Delivered")
      setBlock({ ...block(), content: undefined, contentOmittedLines: 1 })
      await result.renderOnce()
      expect(hydrate).not.toHaveBeenCalled()
      setBlock({ kind: "tool", id: "message", name: "message_session", action: "ui_meta", status: "completed", timestamp: 1,
        presentation: { name: "Message to", detail: "Session · Release" }, invocationBodyOmittedBytes: 80 })
      await result.renderOnce()
      expect(hydrate).toHaveBeenCalledWith("tool:message")
      setBlock({ ...block(), invocationBodyOmittedBytes: undefined,
        invocationBody: { content: "Hydrated message", filetype: "text", presentation: "disclosure" } })
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Hydrated message")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Hydrated message")
      setBlock({ kind: "tool", id: "message", name: "message_session", action: "ui_meta", status: "completed", timestamp: 1,
        presentation: { name: "Message to", detail: "Session · Release" }, content: "Not waiting on Release: it cannot answer now." })
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Not waiting")
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Not waiting on Release")
    } finally { result.renderer.destroy() }
  })

  it.each(["error", "blocked"] as const)("keeps a message's %s outcome behind its arrow even when the call only waited", async (status) => {
    const block: ToolEntryType = {
      kind: "tool", id: "message-outcome", name: "message_session", action: "ui_meta", timestamp: 1, presentation: { name: "Message to", detail: "Session · Release" },
      ...(status === "error" ? { status, errorMessage: "Recipient finished" } : { status, statusMessage: "Message held" }),
    }
    const outcome = status === "error" ? "Recipient finished" : "Message held"
    const result = await renderToolEntry(block)
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain(outcome)
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain(outcome)
    } finally { result.renderer.destroy() }
  })
})
