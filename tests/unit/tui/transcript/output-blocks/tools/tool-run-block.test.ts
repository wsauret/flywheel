import { describe, expect, it } from "bun:test"
import { spinnerPattern } from "../../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import { renderToolEntry, renderToolRun as mountToolRun, captureToolRun as renderToolRun } from "./_tool-entry-render.js"
import { Schema } from "effect"
import { TextAttributes, TextRenderable, type BaseRenderable, type CapturedFrame } from "@opentui/core"
import type { ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { FrontendOutputBlockSchema } from "../../../../../../src/protocol/transcript/transcript-protocol-schemas.js"
import { getToolDisplay, resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { nestedExecutePresentation } from "../../../../../../src/infra/substrate/output/projector/execute-presentation.js"
import { terminalTranscript, toolRunDisclosureKey, type ToolRun, type ToolRunStatus } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { toolRowBody } from "../../../../../../src/tui/transcript/output-blocks/tools/tool-row-body.js"
import { reviewNoticeId } from "../../../../../../src/protocol/transcript/review-notice.js"
import { mutationEvidenceFixture } from "../../../../../fixtures/mutation-evidence-fixture.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"

const CWD = "/workspace"
const theme = resolveTheme(flywheelThemeJson, "dark")

/** Rows are built the way the projectors build them: raw machine name plus the
 *  resolver's canonical presentation, so no expectation can drift from
 *  production rendering. */
interface ToolInput {
  readonly [key: string]: unknown
}

const isBlock = Schema.is(FrontendOutputBlockSchema)

/** A row with `extra` laid over it. The overrides can mix status variants,
 *  so the row is checked against the block schema it must satisfy. */
function row(
  name: string,
  input: ToolInput,
  status: ToolEntry["status"] = "completed",
  extra: Partial<ToolEntry> = {},
): ToolEntry {
  const entry = {
    kind: "tool",
    id: `${name}-${JSON.stringify(input)}`,
    name,
    presentation: resolveToolRowPresentation(name, input, CWD).presentation,
    action: getToolDisplay(name).action,
    timestamp: 0,
    status,
    ...extra,
  }
  if (!isBlock(entry) || entry.kind !== "tool") throw new Error(`fixture row ${entry.id} is not a valid tool entry`)
  return entry
}

const read = (path: string, status: ToolEntry["status"] = "completed"): ToolEntry =>
  row("read", { path: `${CWD}/${path}` }, status, { linkUri: `file://${CWD}/${path}` })
const search = (pattern: string, path: string): ToolEntry => row("search", { pattern, path })
const exec = (command: string, extra: Partial<ToolEntry> = {}): ToolEntry => row("bash", { command }, "completed", extra)
const execute = (name: string, input: ToolInput, content: string): ToolEntry => {
  const presentation = nestedExecutePresentation(name, input)
  return row(name, input, "completed", { ...(presentation === undefined ? {} : { presentation }), runCategoryOverride: "execute", content })
}
const loadSkill = (skillId: string, status: ToolEntry["status"] = "completed", extra: Partial<ToolEntry> = {}): ToolEntry =>
  row("skill", { action: "load", skill_id: skillId }, status, extra)

function toolRun(children: ToolEntry[], status: ToolRunStatus): ToolRun {
  return { kind: "toolRun", id: "tools:run:0:0", status, children, timestamp: 0, closed: false }
}

function toolRunOf(blocks: Parameters<typeof terminalTranscript>[0]): ToolRun {
  const block = terminalTranscript(blocks, false).timelineBlocks[0]
  if (block?.kind !== "toolRun") throw new Error("expected a tool run")
  return block
}

function spanContaining(frame: CapturedFrame, text: string) {
  return frame.lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))
}

type MountedToolRun = Awaited<ReturnType<typeof mountToolRun>>

async function paint(result: MountedToolRun) {
  await result.renderOnce()
  return result.captureCharFrame()
}

async function clickRow(result: MountedToolRun, y: number) {
  await result.mockMouse.click(8, y)
  return paint(result)
}

function textNodes(node: BaseRenderable): TextRenderable[] {
  return node instanceof TextRenderable ? [node] : node.getChildren().flatMap(textNodes)
}

describe("ToolRunBlock", () => {
  it("keeps a live Watch open across a group boundary, respects collapse and updates one disclosed row", async () => {
    const call = row("bash", { command: "tail log", summary: "Follow log", watch: true }, "completed", { id: "call" })
    const [ended, setEnded] = createSignal(false)
    const [count, setCount] = createSignal(1)
    const [closed, setClosed] = createSignal(false)
    const run = () => ({
      ...toolRunOf([{
        ...call,
        watchCommand: { processId: "process-call", lineCount: count(), ...(ended() ? { outcome: "Stopped", dropped: 2 } : {}) },
        ...(ended() ? { content: "second\nthird\n" } : {}),
      }]),
      closed: closed(),
    })
    const result = await mountToolRun(run, {
      managed: () => new Set(ended() ? [] : ["call"]),
      get streamingToolText() { return ended() ? undefined : { call: { content: count() === 1 ? "first\n" : "first\nsecond\n" } } },
    })
    try {
      await result.renderOnce()
      await result.mockMouse.click(8, 0)
      setClosed(true)
      expect(await paint(result)).not.toContain("Watch")
      const reopened = await clickRow(result, 0)
      expect(reopened).toContain("Watch Follow log · 1 line ▸")
      expect(reopened).toContain("stop")
      expect(spanContaining(result.captureSpans(), "┗")?.fg.equals(theme.success)).toBe(true)
      const header = result.renderer.root.findDescendantById("watch-row:call")
      expect(header?.y).toBe(1)
      await result.mockMouse.click(8, 1)
      await result.mockMouse.moveTo(79, 31)
      setCount(2)
      const frame = await paint(result)
      expect(frame).toContain("Watch Follow log · 2 lines ▾")
      expect(frame).toMatch(/tail log\s+first\s+second/)
      expect(header?.height).toBe(1)
      setCount(3)
      setEnded(true)
      const done = await paint(result)
      expect(result.renderer.root.findDescendantById("watch-row:call")).toBe(header)
      expect(done).toContain("Watch Follow log · 3 lines · 2 dropped · Stopped")
      expect(done).not.toContain("stop")
      expect(done).not.toContain("●")
      expect(spanContaining(result.captureSpans(), "└")?.fg.equals(theme.textMuted)).toBe(true)
      expect(done).toMatch(/1 line omitted\s+second\s+third/)
    } finally { result.renderer.destroy() }
  })

  it("shows a live watch in a closed group by default and on a standalone mutating call", async () => {
    const watch = { ...exec("tail log", { id: "call" }), watchCommand: { processId: "process-call", lineCount: 1 } }
    const opts = { managed: () => new Set(["call"]), streamingToolText: { call: { content: "new output" } } }
    for (const [marker, mount] of [
      ["┗", () => mountToolRun({ ...toolRunOf([watch]), closed: true }, opts)],
      ["●", () => renderToolEntry({ ...watch, declaresMutation: true }, opts)],
    ] as const) {
      const result = await mount()
      try {
        expect(await paint(result)).toContain(`${marker} Watch tail log · 1 line ▸`)
        const status = spanContaining(result.captureSpans(), marker)!
        expect(status.fg.equals(theme.success)).toBe(true)
        expect(status.attributes & (TextAttributes.BLINK | TextAttributes.BOLD)).toBe(marker === "●" ? TextAttributes.BLINK : TextAttributes.BOLD)
        const header = result.renderer.root.findDescendantById("watch-row:call")
        if (!header) throw new Error("Missing watch header")
        expect(await clickRow(result, header.y)).toContain("new output")
      } finally { result.renderer.destroy() }
    }
  })

  it("renders received message disclosures inside a run with shell rows on both sides", async () => {
    const transcript = terminalTranscript([
      exec("echo before"),
      { kind: "userMessage", id: "message", content: "Use main.ts", timestamp: 2, pending: false, injected: false,
        from: { sessionId: "sender", name: "Sender", relation: "sibling", personWords: "Keep tests green" } },
      exec("echo after"),
    ], false)
    expect(transcript.timelineBlocks).toHaveLength(1)
    const block = transcript.timelineBlocks[0]
    if (block?.kind !== "toolRun") throw new Error("expected a tool run")
    const closed = await renderToolRun(block)
    expect(closed).toContain("Ran 2 commands, used 1 tool")
    expect(closed).toContain("Message from Sender")
    expect(closed).not.toContain("Use main.ts")
    const messageY = closed.split("\n").findIndex(line => line.includes("Message from Sender"))
    const open = await renderToolRun(block, messageY)
    const lines = open.trimEnd().split("\n").map(line => line.trim())
    expect(lines[messageY - 1]).toBe("├ Bash echo before")
    expect(lines[messageY]).toContain("├ Message from Sender")
    expect(lines[messageY + 1]).toMatch(/^│ +Use main.ts/)
    expect(open).toContain("Keep tests green")
    expect(lines.slice(-2)).toEqual(["│", "└ Bash echo after"])
  })
  for (const change of ["added", "modified"] as const) {
    it(`counts a skill change and opens the ${change} file in place`, async () => {
      const created = change === "added"
      const path = ".flywheel/skills/example/SKILL.md"
      const unifiedDiff = created ? "@@ -0,0 +1 @@\n+New guidance" : "@@ -1 +1 @@\n-Old guidance\n+New guidance"
      const fixture = await mutationEvidenceFixture({ version: 1, files: [{ path, change, unifiedDiff }], omissions: [] })
      try {
        const id = created ? reviewNoticeId("new") : "saved"
        const message = created ? "Created skill: `example`." : "Updated skill: example."
        const review = { kind: "system" as const, id, message, timestamp: 1, mutationEvidence: fixture.evidence }
        const run = toolRunOf(created ? [review] : [exec("before"), review, exec("after", { timestamp: 2 })])
        const index = created ? 0 : 1
        const label = created ? "└ Create Skill example" : "├ Update Skill example"
        const heading = created ? "• Used 1 tool ▾" : "• Ran 2 commands, used 1 tool ▾"
        expect(toolRowBody(run.children[index]!, {}).key).toBe(`system:${id}#notice-diff`)
        const closed = await renderToolRun(run, undefined, 100, undefined, spans => {
          expect(spanContaining(spans, "Skill")?.fg.equals(theme.chatCodeType)).toBe(true)
        })
        const rows = created ? [heading, `${label} ▸`] : [heading, "├ Bash before", `${label} ▸`, "└ Bash after"]
        expect(closed.trimEnd().split("\n").map(line => line.trim())).toEqual(rows)
        const open = await renderToolRun(run, index + 1, 100, undefined, undefined, {}, fixture)
        expect(open).toContain(heading)
        expect(open).toContain(`${label} ▾`)
        expect(open).toContain(path)
        expect(open).toMatch(created ? /[^+]New guidance/ : /-Old guidance[\s\S]*\+New guidance[\s\S]*Bash after/)
      } finally { fixture.reader.dispose() }
    })
  }
  it("counts only watch updates until a call joins the run and opens each update independently", async () => {
    const event = { kind: "system", id: "watch:p:1", message: "one", timestamp: 1,
      watch: { processId: "p", description: "tail -f app.log", summary: "Follow the app log", kind: "event" } } as const
    const review = { kind: "system", id: reviewNoticeId("r"), message: "The learning review found nothing to save from this chat.", timestamp: 2 } as const
    const next = { ...event, id: "watch:p:2", message: "two", timestamp: 3 }
    const ended = { ...event, id: "watch:p:end", message: "The watch ended.", timestamp: 4, watch: { ...event.watch, kind: "end" } } as const
    expect(await renderToolRun(toolRunOf([event, review]))).toContain("1 watch update ▾")
    const updates = [event, next, ended]
    const opened = await renderToolRun(toolRunOf(updates), 2)
    expect(opened.trimEnd().split("\n").map(line => line.trim())).toEqual([
      "• 3 watch updates ▾",
      "├ Watch Follow the app log · 1 new line ▸",
      "├ Watch Follow the app log · 1 new line ▾",
      "│ two",
      "│",
      "└ Watch Follow the app log · ended ▸",
    ])
    expect(await renderToolRun(toolRunOf(updates), 3)).toContain("The watch ended.")
    expect(await renderToolRun(toolRunOf([...updates, exec("echo after", { timestamp: 5 })]))).toContain("• Ran a command ▾")
  })
  it("shows a watch notice as an uncounted row that opens to its lines and counts the benchmark as a tool", async () => {
    const transcript = terminalTranscript([
      exec("echo before", { timestamp: 0 }),
      { kind: "system", id: "watch:bash-bg-1:42", message: "ERROR one\nERROR two", timestamp: 500,
        watch: { processId: "bash-bg-1", description: "tail -f app.log", summary: "Follow the app log", kind: "event" } },
      row("benchmark", { action: "run", persona: "implementer", variants: [{ model: "m1" }] }, "completed", { timestamp: 1000, content: "seat m1 passed" }),
    ], false)
    expect(transcript.timelineBlocks.map((block) => block.kind)).toEqual(["toolRun"])
    const block = transcript.timelineBlocks[0]
    if (block?.kind !== "toolRun") throw new Error("expected a tool run")
    let spans: CapturedFrame | undefined
    const closed = await renderToolRun(block, undefined, 100, undefined, (captured) => { spans = captured })
    // A notice's detail is prose, so it never takes a command's colours.
    expect(spanContaining(spans!, "Follow the app log")?.fg.equals(theme.text)).toBe(true)
    expect(closed.split("\n").slice(0, 4).map((line) => line.trim())).toEqual([
      "• Ran a command, used 1 tool ▾",
      "├ Bash echo before",
      "├ Watch Follow the app log · 2 new lines ▸",
      "└ Benchmark implementer: m1 ▸",
    ])
    expect(closed).not.toContain("ERROR one")
    const watchOpen = (await renderToolRun(block, 2)).split("\n").map((line) => line.trim())
    expect(watchOpen.slice(0, 7)).toEqual([
      "• Ran a command, used 1 tool ▾",
      "├ Bash echo before",
      "├ Watch Follow the app log · 2 new lines ▾",
      "│ ERROR one",
      "│ ERROR two",
      "│",
      "└ Benchmark implementer: m1 ▸",
    ])
    const benchmarkOpen = await renderToolRun(block, 3)
    expect(benchmarkOpen).toContain("seat m1 passed")
  })

  it("keeps the direction on wait-only sends and hydrates omitted sent text on expansion", async () => {
    const wait = row("message_session", { to: "parent", wait: true })
    const closedWait = await renderToolRun(toolRun([wait], "completed"))
    expect(closedWait).toContain("Message to")
    const sent = { ...wait, id: "sent", invocationBodyOmittedBytes: 25 }
    const block = toolRun([sent], "completed")
    const closed = await renderToolRun(block)
    expect(closed).toContain("▸")
    const messageY = closed.split("\n").findIndex(line => line.includes("Message to"))
    const requests: string[] = []
    await renderToolRun(block, messageY, 100, id => requests.push(id))
    expect(requests).toEqual(["tool:sent"])
    const delivered = row("message_session", { to: "parent" }, "completed", {
      invocationBody: { content: "Sent text", filetype: "text", presentation: "disclosure" }, content: "Delivered",
    })
    const open = await renderToolRun(toolRun([delivered], "completed"), messageY)
    expect(open).toContain("Sent text")
    expect(open).not.toContain("Delivered")
  })
  it("names every tool in a run, a Bash row with a summary included", async () => {
    const summarized = row("bash", { summary: "Find the release commit", command: "git log --oneline" })
    const block = toolRun([summarized, row("run_experiment", {}), row("ios_simulator", { workflow: "simulator", action: "list" })], "completed")
    const frame = await renderToolRun(block)
    expect(frame).toContain("├ Bash Find the release commit")
    expect(frame).toContain("Run Experiment")
    expect(frame).toContain("iOS Simulator simulator list")
  })
  it("names an override row by its relative path and discloses the diff it returned", async () => {
    const diff = row("definition_overrides", { action: "diff", path: `${CWD}/.flywheel/personas/reviewer.md` }, "completed", { content: "- old line\n+ new line" })
    const block = toolRun([exec("echo hi"), diff], "completed")
    const closed = await renderToolRun(block)
    expect(closed).toContain("Definition Overrides diff .flywheel/personas/reviewer.md ▸")
    const open = await renderToolRun(block, closed.split("\n").findIndex(line => line.includes("Definition Overrides")))
    expect(open).toContain("+ new line")
  })
  it("marks an unfinished run active", async () => {
    let spans: CapturedFrame | undefined
    const failed = row("read", { path: "missing" }, "error", { errorMessage: "Missing file" })
    const run = toolRun([failed, exec("bun run build", { status: "pending" }), read("notes.md")], "active")
    const frame = await renderToolRun(run, undefined, 100, undefined, captured => { spans = captured })
    expect(frame).toMatch(new RegExp(`^${spinnerPattern.source}`))
    expect(spanContaining(spans!, frame[0]!)?.fg.equals(theme.success)).toBe(true)
    expect(spanContaining(spans!, "Missing file")?.fg.equals(theme.textMuted)).toBe(true)
    expect(frame).toContain("┣ Bash bun run build")
    expect(spanContaining(spans!, "Ran a command")?.fg.equals(theme.text)).toBe(true)
    expect(spanContaining(spans!, "(1 failed)")?.fg.equals(theme.textMuted)).toBe(true)
    const branch = spanContaining(spans!, "┣")!
    expect(branch.fg.equals(theme.success)).toBe(true)
    expect(branch.attributes & (TextAttributes.BLINK | TextAttributes.BOLD)).toBe(TextAttributes.BOLD)
    for (const label of ["Ran a command", "Bash"]) {
      expect(spanContaining(spans!, label)!.attributes & (TextAttributes.DIM | TextAttributes.BOLD)).toBe(0)
    }
  })

  for (const mode of ["untouched", "reopened", "output"]) it(`shows every live call and settles a group with ${mode} disclosure`, async () => {
    const first = exec("watch tests", { id: "watch", watchCommand: { processId: "p", lineCount: 0 } })
    let labelReads = 0
    const children = [first, exec("echo one"), ...["a.ts", "b.ts"].map(path => ({
      ...read(path), get linkUri() { labelReads++; return `file://${CWD}/${path}` },
    })), exec("echo two"), exec("echo three", { content: "third result" })]
    const [processorHeld, setProcessorHeld] = createSignal(new Set<string>())
    const [managed, setManaged] = createSignal(new Set(["watch"]))
    const stopped: string[] = []
    const result = await mountToolRun({ ...toolRun(children, "completed"), closed: true }, {
      managed, processorHeld, onStop: id => stopped.push(id),
    })
    const click = async (x: number, y: number) => {
      await result.mockMouse.click(x, y)
      await result.renderOnce()
    }
    try {
      await result.renderOnce()
      const lines = () => result.captureCharFrame().trimEnd().split("\n").map(line => line.trim())
      expect(lines()[0]).toContain("Ran 4 commands, used 2 tools ▾")
      expect(lines()[1]).toContain("Watch watch tests")
      expect(lines().slice(2)).toEqual(["├ Bash echo one", "├ Read a.ts, b.ts ▸", "├ Bash echo two", "└ Bash echo three ▸"])
      if (mode === "output") await click(8, 5)
      if (mode === "reopened") {
        await click(8, 0)
        await click(8, 0)
      }
      labelReads = 0
      setProcessorHeld(new Set(["watch"]))
      expect(await paint(result)).toContain("Waiting for CPU")
      expect(labelReads).toBe(0)
      const stop = result.captureCharFrame().split("\n")[1]!.indexOf("stop")
      expect(stop).toBeGreaterThan(0)
      await click(stop, 1)
      expect(stopped).toEqual(["watch"])
      await click(65, 2)
      setManaged(new Set<string>())
      await result.renderOnce()
      if (mode === "untouched") {
        expect(lines()).toEqual(["• Ran 4 commands, used 2 tools ▸"])
        await click(8, 0)
      }
      const settled = lines()
      expect(settled[0]).toBe("• Ran 4 commands, used 2 tools ▾")
      expect(settled[1]).toContain("Watch watch tests")
      expect(settled.join(" ")).not.toMatch(/stop|Show all|Show preview/)
      expect(settled).toHaveLength(mode === "output" ? 7 : 6)
      if (mode === "output") expect(settled.at(-1)).toBe("third result")
      const count = spanContaining(result.captureSpans(), "Ran 4 commands")
      expect(count?.fg.equals(theme.textMuted)).toBe(true)
      expect(count!.attributes & (TextAttributes.DIM | TextAttributes.BOLD | TextAttributes.BLINK)).toBe(0)
      await click(65, 2)
      expect(lines()).toEqual(settled)
      await click(8, 0)
      expect(lines()).toEqual(["• Ran 4 commands, used 2 tools ▸"])
      await click(8, 0)
      expect(lines()).toEqual(mode === "output" ? [...settled.slice(0, 5), "└ Bash echo three ▸"] : settled)
    } finally { result.renderer.destroy() }
  })

  it("keeps a settled command under its count and mutes the disclosed exit code", async () => {
    const failed = exec("false", { exitCode: 1, content: "failure output", declaresMutation: true })
    const result = await mountToolRun(toolRun([failed], "completed"), { tailCanGrow: false })
    try {
      expect((await paint(result)).trim()).toBe("• Ran a command (1 failed) ▸")
      expect(spanContaining(result.captureSpans(), "(1 failed)")?.fg.equals(theme.textMuted)).toBe(true)
      const reopened = await clickRow(result, 0)
      expect(reopened).toContain("└ Bash false (exit 1) ▸")
      expect(reopened).not.toContain("failure output")
      expect(spanContaining(result.captureSpans(), "exit 1")?.fg.equals(theme.textMuted)).toBe(true)
      expect(await clickRow(result, 1)).toContain("failure output")
    } finally { result.renderer.destroy() }
  })

  it("heads a run of reads, searches, and commands with one count of its calls", async () => {
    const frame = await renderToolRun(toolRunOf([
      row("read", { path: `${CWD}/src/a.ts` }, "completed", { linkUri: `file://${CWD}/src/a.ts`, timestamp: 0 }),
      row("search", { pattern: "a", path: "src" }, "completed", { timestamp: 500 }),
      exec("bun run build", { timestamp: 1000 }),
    ]))
    // One-line rows of every kind stay compact, with no spacer line between them.
    expect(frame.split("\n").slice(0, 5).map((line) => line.trim())).toEqual([
      "• Ran a command, used 2 tools ▾", "├ Read a.ts", "├ Search \"a\" in src", "└ Bash bun run build", "",
    ])
  })

  for (const [header, entry] of [
    ["Bash echo two", exec("echo two", { content: "two out" })],
    ["Computer use apps", row("computer", { action: "apps" }, "completed", { content: "two out" })],
  ] as const) {
    it(`keeps the ${header} header in place and adds one spacer below its disclosed output`, async () => {
      const block = toolRun([exec("echo one"), entry, exec("echo three")], "completed")
      const closed = (await renderToolRun(block)).split("\n")
      expect(closed[2]?.trim()).toBe(`├ ${header} ▸`)
      const frame = await renderToolRun(block, 2)
      expect(frame.split("\n").slice(0, 7).map((line) => line.trim())).toEqual([
        "• Ran 3 commands ▾", "├ Bash echo one", `├ ${header} ▾`, "│ two out", "│", "└ Bash echo three", "",
      ])
    })
  }

  it("puts one spacer line between two adjacent rows with disclosed output", async () => {
    const first = exec("echo one", { content: "one out" })
    const second = exec("echo two", { content: "two out" })
    const block = toolRun([first, second], "completed")
    const frame = await renderToolRun(block, undefined, 100, undefined, undefined, { [toolRowBody(first, {}).key]: true, [toolRowBody(second, {}).key]: true })
    expect(frame.split("\n").slice(0, 7).map((line) => line.trim())).toEqual([
      "• Ran 2 commands ▾",
      "├ Bash echo one ▾",
      "│ one out",
      "│",
      "└ Bash echo two ▾",
      "two out",
      "",
    ])
  })

  it("collapses to its heading from the stored state or a click on the heading", async () => {
    const block = toolRun([exec("echo one"), read("src/a.ts")], "completed")
    const closed = ["• Ran a command, used 1 tool ▸"]
    const shown = (frame: string) => frame.split("\n").map((line) => line.trim()).filter((line) => line !== "")
    expect(shown(await renderToolRun(block, undefined, 100, undefined, undefined, { [toolRunDisclosureKey(block)]: false }))).toEqual(closed)
    expect(shown(await renderToolRun(block, 0))).toEqual(closed)
  })

  it("shows a failed skill load with its name and a muted error", async () => {
    const run = toolRun([loadSkill("missing-skill", "error", { errorMessage: "Skill not found" })], "completed")
    const frame = await renderToolRun(run, undefined, 100, undefined, spans => {
      expect(spanContaining(spans, "Skill not found")?.fg.equals(theme.textMuted)).toBe(true)
    })
    expect(frame).toContain("└ Load Skill missing-skill Skill not found")
    expect(frame).not.toContain("Failed to load")
  })

  it("groups consecutive skill loads and shows each error beside the right skill when opened", async () => {
    const run = toolRun([
      loadSkill("implementation"),
      loadSkill("typescript-bun"),
      loadSkill("missing-skill", "error", { errorMessage: "Skill not found" }),
    ], "completed")
    const frame = await renderToolRun(run, 1)
    expect(frame.trimEnd().split("\n").map(line => line.trim())).toEqual([
      "• Used 3 tools (1 failed) ▾",
      "└ Load Skill implementation, typescript-bun, missing-skill ▾",
      "implementation", "typescript-bun", "missing-skill Skill not found",
    ])
  })

  it("groups a pending recall and keeps its result open when the next preview is abandoned", async () => {
    const skills = [loadSkill("implementation"), loadSkill("typescript-bun")]
    const first = row("recall", { from: 10 }, "streaming")
    const [recalls, publish] = createSignal([first])
    const [managed, setManaged] = createSignal(new Set<string>())
    const result = await mountToolRun(() => toolRunOf([...skills, ...recalls()]), { managed })
    const node = (label: string) => textNodes(result.renderer.root).find(text => text.plainText.includes(label))
    try {
      expect(await paint(result)).toContain("┗ Recall from 10")
      const heading = node("Used 3 tools")
      const pending = row("recall", { from: 10 }, "pending")
      // Status and transcript updates arrive independently with unchanged process membership.
      setManaged(new Set<string>())
      publish([pending])
      expect(await paint(result)).toContain("┗ Recall from 10")
      setManaged(new Set<string>())
      const preview = row("recall", {}, "streaming")
      publish([pending, preview])
      expect(await paint(result)).toContain("┗ Recall from 10, recent history ▸")
      const group = node("Recall from 10, recent history")
      expect(group).toBeInstanceOf(TextRenderable)
      await result.mockMouse.click(8, 2)
      await result.mockMouse.moveTo(79, 31)
      const settled = row("recall", { from: 10 }, "completed", { content: "Earlier history" })
      publish([settled, row("recall", { from: 20 }, "streaming", { id: preview.id })])
      expect(await paint(result)).toMatch(/┗ Recall from 10, from 20 ▾\s+from 10\s+Earlier history\s+from 20/)
      expect(node("Recall from 10, from 20")).toBe(group)
      // An interrupted argument preview has no durable call and is removed.
      publish([settled])
      expect(await paint(result)).toMatch(/└ Recall from 10 ▾\s+Earlier history/)
      expect(heading).toBeInstanceOf(TextRenderable)
      expect(node("Used 3 tools")).toBe(heading)
      expect(await clickRow(result, 2)).not.toContain("Earlier history")
    } finally { result.renderer.destroy() }
  })

  it("keeps a reopened run visible as its activity settles without timing its heading", async () => {
    const first = exec("echo first")
    const pending = exec("bun run test:perf", { timestamp: 1000, status: "pending" })
    const second = exec("bun run test:perf", { timestamp: 1000, background: true, endedAt: 46_600 })
    const reply = { kind: "text", id: "reply", content: "Started.", timestamp: 1865 } as const
    const [run, setRun] = createSignal(toolRunOf([first]))
    const [managed, setManaged] = createSignal(new Set<string>())
    const result = await mountToolRun(run, { managed })
    const frame = async () => (await paint(result)).trim()
    try {
      expect(await frame()).toContain("└ Bash echo first")
      setRun(toolRunOf([first, pending]))
      const active = (await frame()).split("\n")[2]!
      expect(active).toContain("┗ Bash bun run test:perf")
      expect((await clickRow(result, 0)).trim()).toMatch(new RegExp(`^${spinnerPattern.source} Ran 2 commands ▸$`))
      expect(await clickRow(result, 0)).toContain("┗ Bash bun run test:perf")
      setRun(toolRunOf([first, pending, reply]))
      expect(await frame()).toMatch(new RegExp(`^${spinnerPattern.source} Ran 2 commands ▾`))
      setManaged(new Set([second.id]))
      setRun(toolRunOf([first, second, reply]))
      expect(await frame()).toContain("stop")
      setManaged(new Set<string>())
      expect(await frame()).toStartWith("• Ran 2 commands ▾")
      const settled = (await frame()).split("\n")[2]!
      expect(settled).toContain("└ Bash bun run test:perf")
      expect(settled.indexOf("Bash")).toBe(active.indexOf("Bash"))
      expect((await clickRow(result, 0)).trim()).toBe("• Ran 2 commands ▸")
      expect(await clickRow(result, 0)).toContain("└ Bash bun run test:perf")
      setRun(toolRunOf([first, { ...second }, reply]))
      expect(await frame()).toContain("└ Bash bun run test:perf")
      const next = exec("echo next", { id: "next", status: "pending" })
      setRun(toolRunOf([next]))
      expect(await frame()).toContain("Bash echo next")
      expect(await clickRow(result, 0)).not.toContain("Bash echo next")
      setRun(toolRunOf([next, reply]))
      expect(await frame()).toMatch(new RegExp(`^${spinnerPattern.source} Ran a command ▸$`))
    } finally { result.renderer.destroy() }
  })

  it("summarizes external script inputs on one line and keeps the native Read label", async () => {
    const frame = await renderToolRun(toolRun([
      execute("linear.get_issue", { id: "ENG-1", description: "one\n two", include: true }, "issue result"),
      execute("read", { path: "a.ts" }, "file result"),
    ], "completed"))
    expect(frame).toContain("Ran a command, used 1 tool")
    expect(frame).toContain("├ linear.get_issue [id=ENG-1, description=one two, include=true] ▸")
    expect(frame).toContain("└ Read a.ts ▸")
    expect(frame).not.toContain("…")
    expect(frame).not.toContain("issue result")
    expect(frame).not.toContain("file result")
  })

  it("preserves the output disclosure and its result when input is capped", async () => {
    const entry = execute("linear.save_issue", { description: `${"issue body\nwith more text ".repeat(8)}END` }, "saved issue result")
    const detail = entry.presentation.detail
    expect(detail).toEndWith("END]")
    const collapsed = await renderToolRun(toolRun([entry], "completed"), undefined, 40)
    const lines = collapsed.trimEnd().split("\n")
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain("linear.save_issue")
    expect(lines[2]).toContain("… ▸")
    expect(collapsed).not.toContain("END")
    expect(entry.presentation.detail).toBe(detail)
    const expanded = await renderToolRun(toolRun([entry], "completed"), 1)
    expect(expanded).toContain("saved issue result")
    expect(expanded).toContain("… ▾")
    const failed = row("linear.save_issue", {}, "error", {
      presentation: entry.presentation, runCategoryOverride: "execute", errorMessage: "Save failed",
      content: "Field missing",
    })
    const error = await renderToolRun(toolRun([failed], "completed"), 1)
    expect(error).toMatch(/Save failed[\s\S]+Field missing/)
    expect(error).not.toMatch(/Input|Output/)
  })

  it("renders a compact Papercut child and reveals its exact observation", async () => {
    const observation = `Observed\n${"spacing ".repeat(12)}failure`
    const invocationBody = getToolDisplay("papercut_log").invocationBody?.({ observation })
    expect(invocationBody).toEqual({ content: observation, filetype: "text", presentation: "disclosure" })
    const papercut = row("papercut_log", { observation }, "completed", {
      runCategoryOverride: "execute", invocationBody,
    })
    expect(papercut.presentation.detail.length).toBeLessThanOrEqual(96)
    expect(papercut.presentation.detail).not.toContain("\n")
    const run = toolRun([papercut], "completed")
    const collapsed = await renderToolRun(run, undefined, 140)
    expect(collapsed).toContain("Used 1 tool")
    expect(collapsed).toContain("└ Papercut Observed spacing")
    expect(collapsed).toContain("… ▸")
    expect(collapsed).not.toContain("failure")

    const expanded = await renderToolRun(run, 1, 140)
    expect(expanded.match(/Observed/g)).toHaveLength(2)
    expect(expanded).toContain(`${"spacing ".repeat(12)}failure`)
  })

  it("gives every command in an exec run one logical row, railing a soft-wrapped continuation", async () => {
    // The presentation boundary folds a command to one logical line, so only
    // width wraps a row, and a wrap under a middle command keeps the rail.
    const frame = await renderToolRun(toolRun([
      exec("echo one"),
      exec("echo start\necho end"),
      exec(`echo ${"middle-argument ".repeat(8)}wrapped`),
      exec("echo last"),
    ], "completed"))

    expect(frame).toContain("├ Bash echo one")
    expect(frame).toContain("├ Bash echo start echo end")
    expect(frame).not.toContain("│ echo end")
    expect(frame).toContain("├ Bash echo middle-argument")
    expect(frame).toMatch(/│ +middle-argument middle-argument middle-argument wrapped/)
    expect(frame).toContain("└ Bash echo last")
  })

  it("keeps the continuation rail when trailing output spaces wrap", async () => {
    const frame = await renderToolRun(toolRun([
      exec("printf output", { content: `${"x".repeat(90)}            \nafter` }),
      exec("echo next"),
    ], "completed"), 1)
    const lines = frame.split("\n")
    const afterLine = lines.findIndex((line) => line.includes("│ after"))

    expect(afterLine).toBeGreaterThan(-1)
    expect(lines[afterLine - 1]).toMatch(/^\s*│\s*$/)
  })

  it("keeps a paused run's count and adds its failed and interrupted calls", async () => {
    let spans: CapturedFrame | undefined
    const frame = await renderToolRun(toolRun([exec("false", { exitCode: 1 }), read("src/a.ts", "interrupted")], "paused"), undefined, 100, undefined, (captured) => { spans = captured })

    expect(frame).toContain("Ran a command, used 1 tool (1 failed, 1 interrupted)")
    expect(frame).not.toContain("·")
    expect(spanContaining(spans!, "(1 failed, 1 interrupted)")?.fg.equals(theme.textMuted)).toBe(true)
  })

  it("shows the interruption of a script whose calls show without a phantom command or a script body", async () => {
    const script = row("code", { input: "return 1" }, "interrupted", { showsCalls: true, invocationBody: { content: "return 1", filetype: "javascript" } })
    expect((await renderToolRun(toolRunOf([script]))).trim()).toBe("• Interrupted")
    const frame = await renderToolRun(toolRunOf([script, read("a.ts"), search("value", "src")]))
    expect(frame).toContain("Used 2 tools Interrupted")
    expect(frame).not.toContain("return 1")
    expect(frame).toContain('└ Search "value" in src')
  })
})
