import { formatMoment } from "../../../../../../src/protocol/client/format.js"
import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import { TextRenderable, type BaseRenderable } from "@opentui/core"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { terminalTranscript, type ToolRun } from "../../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { captureToolRun, renderToolRun } from "./_tool-entry-render.js"

type MountedToolRun = Awaited<ReturnType<typeof renderToolRun>>
type SettledEntry = Extract<FrontendToolEntry, { readonly status: "completed" | "pending" | "streaming" | "interrupted" }>

const query = (index: number, extra: Partial<SettledEntry> = {}): SettledEntry => ({
  kind: "tool", id: `query-${index}`, name: "bash", action: "shell_exec", status: "completed", timestamp: 0,
  presentation: { name: "Bash", summary: "Query the session's facts", detail: `sqlite3 facts ${index}` }, content: `result ${index}`, ...extra,
})
const failedQuery = (index: number, errorMessage: string): FrontendToolEntry => ({ ...query(index), status: "error", errorMessage })

function toolRunOf(members: Parameters<typeof terminalTranscript>[0]): ToolRun {
  const block = terminalTranscript(members, false).timelineBlocks[0]
  if (block?.kind !== "toolRun") throw new Error("expected a tool run")
  return block
}

async function paint(result: MountedToolRun) {
  await result.renderOnce()
  return result.captureCharFrame()
}

/** Clicks a row, then moves the pointer off it, so the frame shows no hover. */
async function clickAway(result: MountedToolRun, y: number) {
  await result.mockMouse.click(8, y)
  await result.mockMouse.moveTo(79, result.renderer.height - 1)
  return paint(result)
}

function textNodes(node: BaseRenderable): TextRenderable[] {
  return node instanceof TextRenderable ? [node] : node.getChildren().flatMap(textNodes)
}

const trimmed = (frame: string) => frame.trimEnd().split("\n").map(line => line.trim())

// PI-INTERACTION-254
describe("a line of repeated calls", () => {
  it("counts repeated calls up in one row and opens to the single calls, which stay open as calls join", async () => {
    const calls = Array.from({ length: 52 }, (_, index) => query(index))
    const [run, publish] = createSignal(toolRunOf(calls.slice(0, 1)))
    const result = await renderToolRun(run, { height: 80 })
    const node = (label: string) => textNodes(result.renderer.root).find(text => text.plainText.includes(label))
    try {
      expect(trimmed(await paint(result))).toEqual([`• Ran a command ▾ ${formatMoment(0)}`, "└ Bash Query the session's facts ▸"])
      const single = node("Query the session's facts")
      expect(single).toBeInstanceOf(TextRenderable)
      for (const count of [2, 3, 50]) {
        publish(toolRunOf(calls.slice(0, count)))
        expect(trimmed(await paint(result))).toEqual([`• Ran ${count} commands ▾ ${formatMoment(0)}`, `└ Bash Query the session's facts ×${count} ▸`])
        expect(node(`×${count}`)).toBe(single)
      }
      const open = trimmed(await clickAway(result, 1))
      expect(open).toHaveLength(52)
      expect(open.slice(1, 4)).toEqual(["└ Bash Query the session's facts ×50 ▾", "├ Bash Query the session's facts ▸", "├ Bash Query the session's facts ▸"])
      expect(open.at(-1)).toBe("└ Bash Query the session's facts ▸")
      publish(toolRunOf([...calls.slice(0, 51), { ...query(51), status: "pending" }]))
      const grown = trimmed(await paint(result))
      expect(grown).toHaveLength(54)
      expect(grown[1]).toBe("┗ Bash Query the session's facts ×52 ▾")
      expect(node("×52")).toBe(single)
      const body = trimmed(await clickAway(result, 3))
      expect(body.slice(3, 8)).toEqual(["├ Bash Query the session's facts ▾", "│ sqlite3 facts 1", "│ result 1", "│", "├ Bash Query the session's facts ▸"])
      await clickAway(result, 3)
      expect(trimmed(await clickAway(result, 1))).toEqual([expect.stringContaining("52 commands ▾"), "┗ Bash Query the session's facts ×52 ▸"])
    } finally { result.renderer.destroy() }
  })

  it("keeps an opened call open when its line forms, and the line open when that call closes", async () => {
    const [run, publish] = createSignal(toolRunOf([query(0)]))
    const result = await renderToolRun(run)
    try {
      await result.renderOnce()
      expect(await clickAway(result, 1)).toContain("result 0")
      publish(toolRunOf([query(0), query(1), failedQuery(2, "Not found")]))
      expect(trimmed(await paint(result))).toEqual([
        `• Ran 3 commands (1 failed) ▾ ${formatMoment(0)}`,
        "└ Bash Query the session's facts ×3 (1 failed) ▾",
        "├ Bash Query the session's facts ▾", "│ sqlite3 facts 0", "│ result 0", "│",
        "├ Bash Query the session's facts ▸",
        "└ Bash Query the session's facts Not found ▸",
      ])
      expect(trimmed(await clickAway(result, 2)).slice(1, 4)).toEqual([
        "└ Bash Query the session's facts ×3 (1 failed) ▾", "├ Bash Query the session's facts ▸", "├ Bash Query the session's facts ▸",
      ])
    } finally { result.renderer.destroy() }
  })

  // PI-INTERACTION-062
  it("keeps the mounted row and output of an opened call when a line forms around it", async () => {
    const step = (index: number) => query(index, { presentation: { name: "Bash", detail: `Step ${index}` } })
    const [run, publish] = createSignal(toolRunOf([step(0), { ...step(1), status: "blocked", statusMessage: "Held" }, step(2)]))
    const result = await renderToolRun(run)
    const node = (label: string) => textNodes(result.renderer.root).find(text => text.plainText.includes(label))
    try {
      await result.renderOnce()
      expect(trimmed(await clickAway(result, 3)).slice(1, 5)).toEqual(["├ Bash Step 0 ▸", "├ Bash Step 1 Held ▸", "└ Bash Step 2 ▾", "result 2"])
      const mounted = [node("Step 1"), node("Step 2"), node("result 2")]
      publish(toolRunOf([step(0), step(1), step(2), step(3)]))
      expect(trimmed(await paint(result)).slice(1, 7)).toEqual(["└ Bash Step ×4 ▾", "├ Bash Step 0 ▸", "├ Bash Step 1 ▸", "├ Bash Step 2 ▾", "│ result 2", "│"])
      for (const [index, label] of ["Step 1", "Step 2", "result 2"].entries()) expect(node(label)).toBe(mounted[index])
      expect(mounted.map(text => text?.isDestroyed)).toEqual([false, false, false])
    } finally { result.renderer.destroy() }
  })

  // PI-INTERACTION-062
  it("keeps the mounted row and output of the first call when it is the opened one", async () => {
    const [run, publish] = createSignal(toolRunOf([query(0)]))
    const result = await renderToolRun(run)
    const node = (label: string) => textNodes(result.renderer.root).find(text => text.plainText.includes(label))
    try {
      await result.renderOnce()
      await clickAway(result, 1)
      const mounted = [node("Query the session's facts"), node("result 0")]
      const widths = mounted.map(text => text?.width)
      publish(toolRunOf([query(0), query(1)]))
      expect(trimmed(await paint(result)).slice(1, 3)).toEqual(["└ Bash Query the session's facts ×2 ▾", "├ Bash Query the session's facts ▾"])
      expect(mounted.map(text => text?.isDestroyed)).toEqual([false, false])
      expect(node("result 0")).toBe(mounted[1])
      // The call wraps as it did, so its height does not change around a reader (PI-INTERACTION-098).
      expect(mounted.map(text => text?.width)).toEqual(widths)
      expect(mounted[0]?.plainText).not.toContain("×2")
      // The heading keeps its row when the reader closes the line and opens it again.
      const heading = node("×2")
      expect(trimmed(await clickAway(result, 1))).toEqual([`• Ran 2 commands ▾ ${formatMoment(0)}`, "└ Bash Query the session's facts ×2 ▸"])
      expect(trimmed(await clickAway(result, 1))).toHaveLength(4)
      expect(node("×2")).toBe(heading)
    } finally { result.renderer.destroy() }
  })

  it("leaves room for the indent of a line beside a call, and none beside a message, which never joins one", async () => {
    const result = await renderToolRun(toolRunOf([query(0), {
      kind: "userMessage", id: "message", content: "Use main.ts", timestamp: 0, pending: false, injected: false,
      from: { sessionId: "sender", name: "Sender", relation: "sibling" },
    }]))
    const width = (label: string) => textNodes(result.renderer.root).find(text => text.plainText.includes(label))?.width
    try {
      await result.renderOnce()
      expect(await clickAway(result, 2)).toContain("Use main.ts")
      expect([width("Query the session's facts"), width("Message from Sender"), width("Use main.ts")]).toEqual([76, 78, 78])
    } finally { result.renderer.destroy() }
  })

  it("states scattered failures on the one row of the line, which opens to each call with its own outcome", async () => {
    const measure = (index: number, extra: Partial<SettledEntry> = {}) => query(index, { presentation: { name: "Bash", summary: "Measure one folder", detail: `du -sk ${index}` }, ...extra })
    const calls = Array.from({ length: 390 }, (_, index) => measure(index, index % 13 === 7 ? { exitCode: 1 } : index === 100 ? { exitCode: 124 } : {}))
    const result = await renderToolRun(toolRunOf(calls), { height: 400 })
    try {
      expect(trimmed(await paint(result))).toEqual([`• Ran 390 commands (31 failed) ▾ ${formatMoment(0)}`, "└ Bash Measure one folder ×390 (31 failed) ▸"])
      const spans = result.captureSpans().lines.map(line => line.spans.find(span => span.text.includes("(31 failed)"))?.fg)
      expect(spans[0]).toBeDefined()
      expect(spans[1]).toEqual(spans[0])
      const open = trimmed(await clickAway(result, 1))
      expect(open).toHaveLength(392)
      expect(open.slice(8, 11)).toEqual(["├ Bash Measure one folder ▸", "├ Bash Measure one folder (exit 1) ▸", "├ Bash Measure one folder ▸"])
      expect(open.filter(line => line.includes("(exit 124)"))).toHaveLength(1)
    } finally { result.renderer.destroy() }
  })

  it("keeps an opened line, an opened call and their mounted rows when a running call fails", async () => {
    const calls = (settling: FrontendToolEntry) => toolRunOf([query(0), query(1), settling, query(3)])
    const [run, publish] = createSignal(calls(query(2, { status: "pending" })))
    const result = await renderToolRun(run)
    const rows = () => textNodes(result.renderer.root).filter(text => /Bash|│/u.test(text.plainText))
    try {
      await result.renderOnce()
      await clickAway(result, 1)
      await clickAway(result, 3)
      const mounted = rows()
      publish(calls(failedQuery(2, "No such table")))
      const single = "Bash Query the session's facts"
      expect(trimmed(await paint(result))).toEqual([
        `• Ran 4 commands (1 failed) ▾ ${formatMoment(0)}`, `└ ${single} ×4 (1 failed) ▾`,
        `├ ${single} ▸`, `├ ${single} ▾`, "│ sqlite3 facts 1", "│ result 1", "│", `├ ${single} No such table ▸`, `└ ${single} ▸`,
      ])
      // The opened call has separate command and output texts so a rewrap cannot renumber its output.
      expect(mounted).toHaveLength(8)
      // Indices, because a matcher that fails on renderables prints the whole tree of each.
      expect(rows().map(text => mounted.indexOf(text))).toEqual(mounted.map((_, index) => index))
    } finally { result.renderer.destroy() }
  })

  it("states the failures of a line of reads, which names no reason until it opens", async () => {
    const read = (file: string): SettledEntry => query(0, { id: file, name: "read", action: "file_read", presentation: { name: "Read", detail: file } })
    const block = toolRunOf([read("a.ts"), { ...read("b.ts"), status: "error", errorMessage: "No such file" }, read("c.ts")])
    expect(trimmed(await captureToolRun(block))[1]).toBe("└ Read a.ts, b.ts, c.ts (1 failed) ▸")
    expect(trimmed(await captureToolRun(block, undefined, 30))[1]).toMatch(/^└ Read a.*… \(1 failed\) ▸$/)
  })

  it("keeps both parts of an opened line open when a call in the middle goes to the background", async () => {
    const calls = (settling: FrontendToolEntry) => toolRunOf([query(0), query(1), settling, query(3), query(4)])
    const [run, publish] = createSignal(calls(query(2, { status: "pending" })))
    const result = await renderToolRun(run)
    try {
      await result.renderOnce()
      await clickAway(result, 1)
      publish(calls(query(2, { background: true })))
      const single = "Bash Query the session's facts"
      expect(trimmed(await paint(result))).toEqual([
        `• Ran 5 commands ▾ ${formatMoment(0)}`,
        `├ ${single} ×2 ▾`, `│ ├ ${single} ▸`, `│ └ ${single} ▸`, "│",
        `├ ${single} ▸`,
        `└ ${single} ×2 ▾`, `├ ${single} ▸`, `└ ${single} ▸`,
      ])
    } finally { result.renderer.destroy() }
  })

  it("keeps the count, the failures and the shared ending when the row is narrow", async () => {
    const block = toolRunOf(["a", "b", "c"].map(id => query(0, {
      id, name: "llm", presentation: { name: "Model Call", detail: `report on every session ${id} (gpt-6.2-sol)` },
    })))
    expect(await captureToolRun(block)).toContain("└ Model Call report on every session ×3 (gpt-6.2-sol) ▸")
    const narrow = trimmed(await captureToolRun(block, undefined, 44))
    expect(narrow).toHaveLength(2)
    expect(narrow[1]).toMatch(/^└ Model Call r.*… ×3 \(gpt-6\.2-sol\) ▸$/)
    expect(trimmed(await captureToolRun(block, undefined, 30))[1]).toMatch(/×3 \(.*… ▸$/)
    const failing = { ...block, children: block.children.map((child, index) => index === 1 ? { ...child, exitCode: 1 } : child) }
    expect(await captureToolRun(failing)).toContain("└ Model Call report on every session ×3 (gpt-6.2-sol) (1 failed) ▸")
    expect(trimmed(await captureToolRun(failing, undefined, 56))[1]).toMatch(/^└ Model Call r.*… ×3 \(gpt-6\.2-sol\) \(1 failed\) ▸$/)
    expect(trimmed(await captureToolRun(failing, undefined, 40))[1]).toMatch(/×3 \(.*… \(1 failed\) ▸$/)
  })

  it("offers the running call's control on a closed line, and on its own row in an open one", async () => {
    const [run, publish] = createSignal(toolRunOf([query(0), query(1, { status: "pending" })]))
    const detached: string[] = []
    const result = await renderToolRun(run, { held: () => new Set(["query-1"]), onDetach: id => detached.push(id) })
    try {
      const line = trimmed(await paint(result))[1]
      expect(line).toMatch(/^┗ Bash Query the session's facts ×2 ▸\s+Detach$/)
      const control = result.captureCharFrame().split("\n")[1]!.indexOf("Detach")
      await result.mockMouse.click(control, 1)
      expect(detached).toEqual(["query-1"])
      const open = trimmed(await clickAway(result, 1))
      expect(open[1]).toBe("┗ Bash Query the session's facts ×2 ▾")
      expect(open.at(-1)).toMatch(/Detach$/)
      publish(toolRunOf([query(0), query(1, { status: "interrupted" })]))
      await clickAway(result, 1)
      expect(trimmed(await paint(result))[1]).toBe("└ Bash Query the session's facts ×2 Interrupted ▸")
    } finally { result.renderer.destroy() }
  })

  // A script's calls follow each other: each is held from its start to its result (PI-INTERACTION-139).
  it("keeps a running call's text and height as its control arrives and leaves", async () => {
    const step = (index: number, status: SettledEntry["status"]) => query(index, { id: `script#${index}`, status, presentation: { name: "Bash", summary: "Step run of the nightly build", detail: `step ${index}` } })
    const script = query(0, { id: "script", name: "code", status: "pending", presentation: { name: "Code", detail: "for (const step of steps)" } })
    const [run, publish] = createSignal(toolRunOf([script, step(1, "pending")]))
    const [held, hold] = createSignal<ReadonlySet<string>>(new Set())
    const result = await renderToolRun(run, { held, width: 44, height: 6 })
    /** The rows of the group with the cells of the control blank, and the height of the call's row. */
    const rows = async () => {
      const text = (await paint(result)).replaceAll("\u00a0", " ").split("\n").slice(1).map(row => row.replace("Detach", "").trimEnd())
      return { text, height: textNodes(result.renderer.root).find(node => node.plainText.includes("Step run"))?.height }
    }
    try {
      const single = await rows()
      expect(single.text[0]).toBe("  ┗ Bash Step run of the nightly build ▸")
      hold(new Set(["script#1"]))
      expect(await paint(result)).toContain("Detach")
      expect(await rows()).toEqual(single)

      publish(toolRunOf([script, step(1, "completed"), step(2, "pending")]))
      hold(new Set(["script#2"]))
      expect(await paint(result)).toContain("Detach")
      const line = await rows()
      expect(line.text[0]).toMatch(/^ {2}┗ Bash Step run of the .*… ×2 ▸$/)
      hold(new Set<string>())
      expect(await paint(result)).not.toContain("Detach")
      expect(await rows()).toEqual(line)

      // Between two calls no call runs, so the rail is light. The script has not ended, so the text stays cut and
      // the heading stays live (PI-INTERACTION-200).
      publish(toolRunOf([script, step(1, "completed"), step(2, "completed")]))
      expect(await rows()).toEqual({ ...line, text: line.text.map(row => row.replace("┗", "└")) })
      expect((await paint(result)).split("\n")[0]).toMatch(/^[^•]+ 2 commands ▾/)
      publish(toolRunOf([{ ...script, status: "completed" }, step(1, "completed"), step(2, "completed")]))
      expect(trimmed(await paint(result))).toEqual([`• Ran 2 commands ▾ ${formatMoment(0)}`, "└ Bash Step run of the nightly build ×2 ▸"])
    } finally { result.renderer.destroy() }
  })
})
