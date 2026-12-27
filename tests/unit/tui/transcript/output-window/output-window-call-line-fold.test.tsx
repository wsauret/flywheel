import { Renderable } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { describe, expect, it, spyOn } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { wheelProfileFor } from "../../../../../src/tui/transcript/output-window/output-window-wheel.js"
import { makeView, renderScheduledFrame, renderWindow, textBlock, transcriptOf } from "./_output-window-transcript.js"

type Call = Extract<FrontendToolEntry, { readonly status: "completed" | "pending" | "streaming" | "interrupted" }>
const call = (name: string, extra: Partial<Call> = {}): FrontendToolEntry => ({
  kind: "tool", id: name, name: "bash", action: "shell_exec", status: "completed", timestamp: 1,
  presentation: { name: "Bash", summary: `${name} action`, detail: `echo ${name}` }, content: `${name} output`, ...extra,
})
/** The script whose calls the group shows. It has no row while it runs, and it keeps the group open. */
const script = call("script", { name: "code", status: "streaming", presentation: { name: "Code", detail: "await tools.bash()" } })
const output = Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n")

const waiting = (entry: FrontendToolEntry): FrontendToolEntry => ({ ...entry, status: "blocked", statusMessage: "Waits" })
/** Calls that wait, which keep their own rows, so they end a line and add rows below it. */
const waitingCalls = (count: number) => Array.from({ length: count }, (_, index) => waiting(call(`Waiting ${index}`)))

/** A chat that ends in a running script's calls, in a view of 16 rows. */
async function mount(calls: readonly FrontendToolEntry[]) {
  const blocks: FrontendOutputBlock[] = [...Array.from({ length: 12 }, (_, row) => textBlock(`b${row}`, `row ${row}`)), script, ...calls]
  const live = () => transcriptOf([...blocks]).visibleRange()
  const { view, set } = makeView(live())
  const clock = new ManualClock()
  const { result, scrollbox, setCommand } = await renderWindow(view, 16, 70, "chat", false, clock, wheelProfileFor("darwin", {}))
  /** The rows of the pane after the frames that the last change asked for, without the scrollbar and the way back to the tail.
   *  The running marker moves with real time, so it reads as the resting one. */
  const paint = async (limit = 4) => {
    for (let frames = 0; frames < limit && (frames === 0 || result.renderer.getSchedulerState().hasScheduledRender); frames++) await renderScheduledFrame(result, clock)
    return result.captureCharFrame().split("\n").map(line => line.replace(/\s*(?:Latest|\d+ new messages?) ↓.*$|\s*[█▄▀]\s*$/u, "").replace(/^ [⠀-⣿]/u, " •").trimEnd())
  }
  return {
    result, paint, scrollbox, setCommand,
    /** Opens or closes the row that shows `label`. */
    async click(label: string) {
      const row = (await paint()).findIndex(line => line.includes(label))
      expect(row).toBeGreaterThanOrEqual(0)
      await result.mockMouse.click(10, row)
      return paint()
    },
    async wheel(rows: number) {
      for (let row = 0; row < Math.abs(rows); row++) await result.mockMouse.scroll(2, 2, rows < 0 ? "up" : "down")
      return paint()
    },
    /** More calls arrive, or a call that shows already changes. No frame paints. */
    change(...changed: readonly FrontendToolEntry[]) {
      for (const next of changed) {
        const at = blocks.findIndex(block => block.kind === "tool" && block.id === next.id)
        blocks.splice(at < 0 ? blocks.length : at, 1, next)
      }
      set(live())
    },
    /** The first frame that paints after more calls arrive. */
    async arrive(...more: readonly FrontendToolEntry[]) {
      this.change(...more)
      return paint(1)
    },
    /** Moves the view one row at a time, up unless `step` is 1, until a row that shows `label` is at its top. */
    async wheelToTop(label: string, step: -1 | 1 = -1) {
      let frame = await paint()
      for (let moved = 0; moved < 60; moved++) {
        if (frame[0]?.includes(label)) break
        frame = await this.wheel(step)
      }
      expect(frame[0]).toContain(label)
      return frame
    },
  }
}

/** The pane row of each call's own row, which is not the heading of its line. */
const rowsOf = (frame: readonly string[], names: readonly string[]) =>
  names.map(name => frame.findIndex(line => new RegExp(`Bash ${name} action`, "u").test(line)))
/** A row without its rails, which a line indents by one step. */
const text = (line: string) => line.replace(/^[\s│├└┣┗]*/u, "")

// PI-INTERACTION-098, PI-INTERACTION-254
describe("calls that fold into a line while a person reads", () => {
  it("lands a call that a closed cycle hides on its own line", async () => {
    const last = call("Publish", { id: "publish-again" })
    const window = await mount([call("Test 1"), call("Publish"), call("Test 2"), waiting(last), ...waitingCalls(20)])
    try {
      await window.wheelToTop("Test 2 action")
      const folded = await window.arrive(last)
      expect(folded.slice(0, 2).map(text)).toEqual(["Bash Test … action ×2 ▸", "Bash Publish action ×2 ▸"])
    } finally { window.result.renderer.destroy() }
  })

  it("holds the reader in the second opened line as another call joins the first", async () => {
    const window = await mount([call("First"), call("Second", { content: output }), call("First", { id: "third" }), call("Second", { id: "fourth" })])
    try {
      await window.click("First action ×2")
      await window.wheel(4)
      await window.click("Second action ×2")
      await window.wheel(2)
      await window.click("Second action ▸")
      const before = await window.wheelToTop("line 4", 1)
      const after = await window.arrive(call("First", { id: "fifth", status: "pending" }))
      expect(after.slice(0, 14)).toEqual(before.slice(0, 14))
      expect(await window.paint()).toEqual(after)
      const above = (await window.wheel(-14)).map(text)
      expect(above).toContain("Bash First action ×3 ▾")
      expect(above).toContain("Bash Second action ×2 ▾")
    } finally { window.result.renderer.destroy() }
  })

  it("keeps the calls in view where they are when a line forms around an opened call", async () => {
    const window = await mount([call("Step 1"), waiting(call("Step 2")), call("Step 3", { content: output })])
    try {
      // The opened call ends the view, and its output is below the view.
      const before = await window.click("Step 3 action")
      expect(rowsOf(before, ["Step 1", "Step 2", "Step 3"])).toEqual([13, 14, 15])
      const folded = await window.arrive(call("Step 2", { status: "streaming" }))
      expect(text(folded[12] ?? "")).toBe("Bash Step … action ×3 ▾")
      expect(rowsOf(folded, ["Step 1", "Step 2", "Step 3"])).toEqual([13, 14, 15])
      expect(await window.paint()).toEqual(folded)
    } finally { window.result.renderer.destroy() }
  })

  it("keeps the reader's row when the calls above it fold around an opened call", async () => {
    const window = await mount([call("Step 1"), waiting(call("Step 2")), call("Step 3", { content: output })])
    try {
      await window.click("Step 3 action")
      const before = await window.wheel(14)
      expect(text(before[0] ?? "")).toBe("Bash Step 2 action Waits ▸")
      const folded = await window.arrive(call("Step 2", { status: "streaming" }))
      expect(folded.slice(0, 14).map(text)).toEqual(["Bash Step 2 action ▸", ...before.slice(1, 14).map(text)])
      expect((await window.wheel(-2)).map(text)).toContain("Bash Step … action ×3 ▾")
    } finally { window.result.renderer.destroy() }
  })

  it("opens a closed line downward under its heading, which stays where the reader clicked it", async () => {
    const window = await mount([call("Step 1"), call("Step 2"), call("Step 3"), ...waitingCalls(4)])
    try {
      await window.paint()
      const before = await window.wheel(-2)
      const heading = before.findIndex(line => line.includes("Step … action ×3 ▸"))
      expect(heading).toBeGreaterThan(0)
      const opened = await window.click("Step … action ×3")
      expect(text(opened[heading] ?? "")).toBe("Bash Step … action ×3 ▾")
      expect(opened.slice(0, heading)).toEqual(before.slice(0, heading))
    } finally { window.result.renderer.destroy() }
  })

  it("keeps an opened call's output where it is when a second call that reads the same joins it", async () => {
    const window = await mount([call("Same", { content: output })])
    try {
      await window.click("Same action")
      const before = await window.wheel(18)
      expect(before[0]).toMatch(/line \d+$/u)
      const folded = await window.arrive(call("Same", { id: "again", status: "streaming" }))
      expect(folded.slice(0, 14).map(text)).toEqual(before.slice(0, 14).map(text))
      expect((await window.wheel(-6)).map(text)).toContain("Bash Same action ×2 ▾")
    } finally { window.result.renderer.destroy() }
  })

  // The lengths around the width of a call's output, so some of them would wrap anew at two columns less.
  it.each([59, 60, 61, 62, 63])("keeps the reader's output row when a line forms below an output line of %i characters", async length => {
    const again = call("Same", { id: "again" })
    const window = await mount([call("Same", { content: `${"x".repeat(length)}\n${output}` }), waiting(again), ...waitingCalls(20)])
    try {
      await window.wheelToTop("row 11")
      await window.click("Same action")
      const before = await window.wheelToTop("line 4", 1)
      const folded = await window.arrive(again)
      expect(folded.slice(0, 14).map(text)).toEqual(before.slice(0, 14).map(text))
      expect(await window.paint()).toEqual(folded)
      expect((await window.wheel(-10)).map(text)).toContain("Bash Same action ×2 ▾")
    } finally { window.result.renderer.destroy() }
  })

  // The heading of the line names the tool, so the long name needs one row less, above the reader's row.
  it.each(["notes.md", `${"n".repeat(55)}.md`])("keeps the reader's output row when a second read joins the opened read of %s", async file => {
    const read = (name: string, extra: Partial<Call> = {}) =>
      call(name, { name: "read", action: "file_read", presentation: { name: "Read", detail: name }, content: output, ...extra })
    const window = await mount([read(file)])
    try {
      await window.click("Read n")
      const before = await window.wheelToTop("line 4", 1)
      const folded = await window.arrive(read("other.md", { status: "streaming", content: "" }))
      expect(folded.slice(0, 14).map(text)).toEqual(before.slice(0, 14).map(text))
      expect(await window.paint()).toEqual(folded)
      expect((await window.wheel(-6)).slice(0, 6).map(text)).toEqual([expect.stringMatching(/^Read n.*▾$/u), file, "line 0", "line 1", "line 2", "line 3"])
    } finally { window.result.renderer.destroy() }
  })

  it.each([
    ["goes to the background and dissolves the opened line", call("Step 2", { background: true }), "Step 1 action ▾"],
    ["fails in the opened line", { ...call("Step 2"), status: "error", errorMessage: "No such file" }, "Step … action ×3 (1 failed) ▾"],
  ] satisfies [string, FrontendToolEntry, string][])("keeps the reader's row in the first call's output when a call %s", async (_, settled, heading) => {
    const window = await mount([call("Step 1", { content: output }), call("Step 2", { status: "streaming" }), call("Step 3")])
    try {
      await window.click("Step … action ×3")
      await window.wheel(4)
      await window.click("Step 1 action ▸")
      const before = await window.wheelToTop("line 4", 1)
      const after = await window.arrive(settled)
      expect(after.slice(0, 14).map(text)).toEqual(before.slice(0, 14).map(text))
      expect(await window.paint()).toEqual(after)
      const above = (await window.wheel(-7)).map(text)
      expect(above).toContain(`Bash ${heading}`)
      expect(above.join("\n").includes("×3")).toBe(heading.includes("×3"))
    } finally { window.result.renderer.destroy() }
  })

  it.each(["top", "page-up", "block"] as const)("goes where the reader's %s command says when a line forms in the same frame", async type => {
    const land = async (fold: boolean) => {
      const window = await mount([call("Step 1"), waiting(call("Step 2")), call("Step 3", { content: output })])
      try {
        await window.click("Step 3 action")
        if (fold) window.change(call("Step 2", { status: "streaming" }))
        window.setCommand(type === "block" ? { id: 1, type, entryId: "b3" } : { id: 1, type })
        // A block command reads its page first.
        for (let turn = 0; turn < 5; turn++) await Promise.resolve()
        return [await window.paint(1), await window.paint()].map(frame => frame.slice(0, 8))
      } finally { window.result.renderer.destroy() }
    }
    expect(await land(true)).toEqual(await land(false))
  })

  it.each(["Step 2", "Step 3"])("shows the heading of a closed line at the top when the line takes the reader's top row, %s", async name => {
    const second = call("Step 2")
    const window = await mount([call("Step 1"), waiting(second), call("Step 3"), ...waitingCalls(20)])
    try {
      await window.wheelToTop(`${name} action`)
      const folded = await window.arrive(second)
      expect(folded.slice(0, 2).map(text)).toEqual(["Bash Step … action ×3 ▸", "Bash Waiting 0 action Waits ▸"])
      expect(await window.paint()).toEqual(folded)
      // The heading is the reader's row now.
      expect((await window.wheel(-1)).slice(1, 3).map(text)).toEqual(folded.slice(0, 2).map(text))
    } finally { window.result.renderer.destroy() }
  })

  it.each(["row 11", "Waiting 0"])("leaves the reader's top row, %s, where it is when a closed line forms elsewhere", async name => {
    const second = call("Step 2")
    const window = await mount([call("Step 1"), waiting(second), call("Step 3"), ...waitingCalls(20)])
    try {
      const before = await window.wheelToTop(name)
      expect(text((await window.arrive(second))[0] ?? "")).toBe(text(before[0] ?? ""))
    } finally { window.result.renderer.destroy() }
  })

  it("reads as many layouts to hold the calls after two hundred earlier calls as after fifty", async () => {
    const reads = async (earlier: number) => {
      const window = await mount([...waitingCalls(earlier), call("Step 1"), waiting(call("Step 2")), call("Step 3", { content: output })])
      try {
        const before = await window.click("Step 3 action")
        window.change(call("Step 2", { status: "streaming" }))
        using layout = spyOn(Renderable.prototype, "getLayout")
        const folded = await window.paint(1)
        const count = layout.mock.calls.length
        expect(rowsOf(folded, ["Step 1", "Step 2", "Step 3"])).toEqual(rowsOf(before, ["Step 1", "Step 2", "Step 3"]))
        return count
      } finally { window.result.renderer.destroy() }
    }
    expect(await reads(200)).toBe(await reads(50))
  })
})
