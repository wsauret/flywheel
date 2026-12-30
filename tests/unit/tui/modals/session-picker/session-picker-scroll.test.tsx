/** @jsxImportSource @opentui/solid */

/** Clock ticks and catalog refreshes must never re-pin a
 *  user-owned wheel-scroll position back to the cursor; only a cursor move,
 *  a filter edit, or a viewport resize may sync the scroll. */

import { ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { describe, expect, it, spyOn } from "bun:test"
import { batch, createRoot, createSignal } from "solid-js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { useSessionModal } from "../../../../../src/tui/hooks/overlays/modals/session/use-session-modal.js"
import type { PickerRow, PickerSessionRow, SessionPickerResult } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"

const project = feedProject("project", [])

function sessionRow(index: number): PickerSessionRow {
  const id = `s${String(index).padStart(2, "0")}`
  return {
    kind: "session",
    id,
    chat: feedChat(id, { title: `session-${String(index).padStart(2, "0")}` }),
    project,
    group: "Recent",
    lastActiveAt: 0,
  }
}

function resultOf(rows: readonly PickerRow[]): SessionPickerResult {
  return { rows, totalMatches: rows.length, capped: false, effectiveHighlightQuery: "", searchingMessages: false }
}

const HEIGHT = 14

async function renderPicker(initial?: readonly PickerRow[], initialCursor = 0, navigation?: () => number, initialHeight = HEIGHT, rowWidth = 60) {
  const [{ SessionPickerList }, { ThemeProvider, useTheme }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-picker-list.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  const rows = initial === undefined ? Array.from({ length: 40 }, (_, index) => sessionRow(index)) : []
  const [result, setResult] = createSignal(resultOf(initial ?? rows))
  const [cursor, setCursor] = createSignal(initialCursor)
  const [filterQuery] = createSignal("")
  const [width, setWidth] = createSignal(rowWidth)
  const [now, setNow] = createSignal(Date.parse("2026-01-01T00:10:00.000Z"))
  const [height, setHeight] = createSignal(initialHeight)

  function Picker() {
    const { theme } = useTheme()
    return <SessionPickerList
      result={result()}
      cursor={cursor()}
      navigationRevision={navigation ? navigation() : cursor()}
      actions={[]}
      theme={theme}
      height={height()}
      rowWidth={width()}
      now={now()}
      filterQuery={filterQuery()}
      inputPresentation={{ value: filterQuery(), cursor: filterQuery().length, selection: null, preferredVisualColumn: null }}
      inputPlaceholder="Search"
      renaming={false}
      renamePresentation={() => ({ value: "", cursor: 0, selection: null, preferredVisualColumn: null })}
      onRowClick={() => {}}
      onClose={() => {}}
    />
  }

  const rendered = await testRender(
    () => <ThemeProvider mode="dark"><TickPoolProvider><Picker /></TickPoolProvider></ThemeProvider>,
    { width: 70, height: HEIGHT },
  )
  await rendered.flush()
  return { rendered, rows, setResult, setCursor, setHeight, setWidth, setNow }
}

describe("session picker scroll ownership", () => {
  // Reading the selected chat moves it from Needs you to Recent. The
  // patch moves no selection, so the selected row keeps its screen line.
  it("keeps the selected row in view when a read patch moves it to Recent", async () => {
    const dated = Array.from({ length: 40 }, (_, index) => sessionRow(index))
    const stopped: PickerSessionRow = { ...sessionRow(77), group: "Needs you" }
    const before: PickerRow[] = [{ kind: "header", id: "needs-you", label: "Needs you" }, stopped, { kind: "header", id: "recent", label: "Recent" }, ...dated]
    const { rendered, setResult, setCursor } = await renderPicker(before, 1, () => 0)
    try {
      expect(rendered.captureCharFrame()).toContain(">   session-77")
      const after: PickerRow[] = [{ kind: "header", id: "recent", label: "Recent" }, ...dated.slice(0, 30), { ...stopped, group: "Recent" }, ...dated.slice(30)]
      // The selection follows its chat in the same update, as the keyed
      // selection of the hook does.
      batch(() => {
        setResult(resultOf(after))
        setCursor(31)
      })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain(">   session-77")
    } finally {
      rendered.renderer.destroy()
    }
  })

  // A chat in Working asks a question while the person has another chat
  // selected. The list is at its top, so the new Needs you group above the
  // selection shows, and the selection stays on its chat.
  it("keeps a list at its top in view when a chat moves into Needs you above the selection", async () => {
    const working = Array.from({ length: 3 }, (_, index) => ({ ...sessionRow(index), group: "Working" as const }))
    const recent = Array.from({ length: 37 }, (_, index) => sessionRow(index + 3))
    const recentRows: PickerRow[] = [{ kind: "header", id: "spacer:Recent", label: "" }, { kind: "header", id: "header:Recent", label: "Recent" }, ...recent]
    const before: PickerRow[] = [{ kind: "header", id: "header:Working", label: "Working" }, ...working, ...recentRows]
    const { rendered, setResult, setCursor } = await renderPicker(before, 2, () => 0)
    try {
      expect(rendered.captureCharFrame()).toContain(">   session-01")
      const asking: PickerSessionRow = { ...working[2]!, group: "Needs you" }
      const after: PickerRow[] = [
        { kind: "header", id: "header:Needs you", label: "Needs you" }, asking,
        { kind: "header", id: "spacer:Working", label: "" }, { kind: "header", id: "header:Working", label: "Working" }, working[0]!, working[1]!,
        ...recentRows,
      ]
      batch(() => {
        setResult(resultOf(after))
        setCursor(5)
      })
      await rendered.flush()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Needs you")
      expect(frame).toContain("session-02")
      expect(frame).toContain(">   session-01")
    } finally {
      rendered.renderer.destroy()
    }
  })

  // The footer takes 4 lines at this list width, so a height of 9 leaves a
  // viewport of 2 lines: the Recent header and its first row, not the spacer.
  it("reveals a group header with its row only while the row stays in view", async () => {
    const rows: PickerRow[] = [
      { kind: "header", id: "header:Needs you", label: "Needs you" }, { ...sessionRow(77), group: "Needs you" },
      { kind: "header", id: "spacer:Recent", label: "" }, { kind: "header", id: "header:Recent", label: "Recent" },
      ...Array.from({ length: 10 }, (_, index) => sessionRow(index)),
    ]
    const { rendered } = await renderPicker(rows, 4, () => 0, 9)
    try {
      await rendered.flush()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Recent")
      expect(frame).toContain(">   session-00")
    } finally {
      rendered.renderer.destroy()
    }
  })

  // A narrower terminal or the rename fields shrink the viewport with no
  // cursor move; the selected row on the last visible line stays in view.
  it("keeps the selected row in view when the viewport shrinks under it", async () => {
    const { rendered, setHeight } = await renderPicker(undefined, 7, () => 0, HEIGHT, 64)
    try {
      expect(rendered.captureCharFrame()).toContain(">   session-07")
      expect(rendered.captureCharFrame()).toContain("session-00")
      setHeight(11)
      await rendered.flush()
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain(">   session-07")
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("holds a wheel-scrolled position across data refreshes, and follows the cursor", async () => {
    const { rendered, rows, setResult, setCursor } = await renderPicker()
    try {
      expect(rendered.captureCharFrame()).toContain("session-00")

      // Wheel down without moving the cursor: the user now owns the position.
      for (let i = 0; i < 15; i += 1) {
        await rendered.mockMouse.scroll(10, 8, "down")
        await rendered.flush()
      }
      const scrolled = rendered.captureCharFrame()
      expect(scrolled).not.toContain("session-00")

      // A catalog refresh rebuilds every row object.
      setResult(resultOf(rows.map((row) => ({ ...row, chat: { ...row.chat } }))))
      await rendered.flush()
      expect(rendered.captureCharFrame()).toBe(scrolled)
      setResult(resultOf([sessionRow(99), { kind: "header", id: "new-group", label: "Recent" }, ...rows]))
      await rendered.flush()
      expect(rendered.captureCharFrame()).toBe(scrolled)

      // A real cursor move still pulls the viewport back to the cursor.
      setCursor(0)
      setCursor(1)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("session-01")
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("counts only visible differences under search hits when resizing and revealing the selection", async () => {
    const rows: PickerRow[] = Array.from({ length: 8 }, (_, index) => {
      const { id, chat, project: rowProject, lastActiveAt } = sessionRow(index)
      return { kind: "found", id, chat, project: rowProject, lastActiveAt, found: {
        sessionId: id, entryId: "e1", snippet: "[Webhook] configuration was updated in staging",
        excerpt: { source: "final", text: "Webhook configuration was updated in production" },
      } }
    })
    const { rendered, setWidth, setCursor } = await renderPicker(rows)
    try {
      expect(rendered.captureCharFrame()).toContain("in production")
      setWidth(38)
      await rendered.flush()
      const narrow = rendered.captureCharFrame().split("\n").map(line => line.trim())
      expect(narrow[3]).toBe("Webhook configuration was updat…")
      expect(narrow[4]).toContain("session-01")
      setCursor(7)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain(">   session-07")
      setWidth(60)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain(">   session-07")
      expect(rendered.captureCharFrame()).toContain("in production")
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("updates retained keyed rows in place: changed title renders, reorder keeps content correct", async () => {
    const { rendered, rows, setResult, setCursor } = await renderPicker()
    try {
      expect(rendered.captureCharFrame()).toContain("session-00")

      // Same ids, one visible content change: <Key by="id"> must update the
      // retained row, not render the stale props it was created with.
      const renamed = rows.map((row, index) => index === 0
        ? { ...row, chat: { ...row.chat, title: "renamed-session" } }
        : row)
      setResult(resultOf(renamed))
      await rendered.flush()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("renamed-session")
      expect(frame).not.toContain("session-00")

      // Reorder: the retained keyed rows must follow their new indices. The
      // selection follows its chat, as the keyed selection of the hook does.
      batch(() => {
        setResult(resultOf(renamed.toReversed()))
        setCursor(renamed.length - 1)
      })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("renamed-session")
      setCursor(1)
      setCursor(0)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("session-39")
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("cuts the title of a relative time row when its date needs more room", async () => {
    const row = sessionRow(0)
    const title = "Can't open algodb project in dev lane"
    const lastActiveAt = new Date(2026, 0, 1, 0, 5).getTime()
    const { rendered, setNow } = await renderPicker([{ ...row, lastActiveAt, chat: { ...row.chat, title, unread: true } }], 0, undefined, HEIGHT, 50)
    try {
      setNow(lastActiveAt + 14 * 3_600_000)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain(title + "  • 14h")
      setNow(lastActiveAt + 7 * 86_400_000)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("Can't open algodb project in dev l…  • Jan 1")
    } finally {
      rendered.renderer.destroy()
    }
  })

  // The controller answers each move of the cursor with a new list of the same row objects.
  it.each([20, 180])("measures only changed titles among %i, updates only visible times, and draws nothing at rest", async (count) => {
    const rows = Array.from({ length: count }, (_, index): PickerSessionRow => {
      const row = sessionRow(index)
      return { ...row, lastActiveAt: Date.parse("2026-01-01T00:05:00.000Z"), chat: { ...row.chat, title: `A title of row ${index} that is too long for one line of the list`, working: index === 3 } }
    })
    const { rendered, setResult, setCursor, setNow } = await renderPicker(rows, 0, undefined, HEIGHT, 50)
    using segment = spyOn(Intl.Segmenter.prototype, "segment")
    const measured = async (change: () => void): Promise<number> => {
      segment.mockClear()
      batch(change)
      await rendered.flush()
      return segment.mock.calls.length
    }
    try {
      const box = rendered.renderer.root.getChildren().find((child) => child instanceof ScrollBoxRenderable)
      expect(box?.getChildren().length).toBeLessThan(HEIGHT)
      expect(await measured(() => { setResult(resultOf([...rows])); setCursor(1) })).toBe(0)
      expect(rendered.captureCharFrame()).toContain(">   A title of row 1 that")
      let timeReads = 0
      const timed = rows.map((row) => ({ ...row, get lastActiveAt() { timeReads++; return row.lastActiveAt } }))
      setResult(resultOf(timed))
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("5m")
      timeReads = 0
      setNow((now) => now + 60_000)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("6m")
      expect(timeReads).toBeLessThan(HEIGHT)
      // A change of the feed makes every row again, and one title differs.
      const renamed = "A new title of row 7 that is too long for one line of the list"
      const changes = await measured(() => { setResult(resultOf(rows.map((row, index) => ({ ...row, chat: { ...row.chat, ...(index === 7 ? { title: renamed } : {}) } })))) })
      expect(changes).toBe(1)
      // Only an idle list has no animated tab spinner.
      setResult(resultOf(rows.map(row => ({ ...row, chat: { ...row.chat, working: false } }))))
      await rendered.flush()
      let frames = 0
      rendered.renderer.on("frame", () => { frames += 1 })
      expect(rendered.renderer.isRunning).toBe(false)
      await Bun.sleep(25)
      expect(frames).toBe(0)
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("reveals the group header when the cursor wraps from the bottom to the first session", async () => {
    const { rendered, rows, setResult, setCursor } = await renderPicker()
    try {
      setResult(resultOf([{ kind: "header", id: "header:Recent", label: "Recent" }, ...rows]))
      setCursor(1)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("Recent")
      setCursor(rows.length)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("session-39")
      expect(rendered.captureCharFrame()).not.toContain("Recent")
      setCursor(1)
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("Recent")
      expect(rendered.captureCharFrame()).toContain("session-00")
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("reveals the reason under a project's heading, and the heading, with the first row of the project", async () => {
    const chats = (from: number) => Array.from({ length: 12 }, (_, index) => sessionRow(from + index))
    const rows: PickerRow[] = [{ kind: "header", id: "header:front", label: "front" }, ...chats(0), { kind: "header", id: "spacer:broken", label: "" }, { kind: "new", id: "header:broken", project: feedProject("broken", []), state: "could not open" }, { kind: "note", id: "failure:broken", text: "Could not open: no folder", failed: true }, ...chats(20)]
    const { rendered, setCursor } = await renderPicker(rows, rows.length - 1)
    try {
      expect(rendered.captureCharFrame()).not.toContain("broken")
      setCursor(16)
      await rendered.flush()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain(">   session-20")
      expect(frame).toContain("Could not open: no folder")
      expect(frame).toMatch(/broken +Could not open +\+/)
    } finally {
      rendered.renderer.destroy()
    }
  })

  // The list of a 120-column terminal is about 55 columns wide.
  it("keeps New and the full state beside a short project name or below a long one", async () => {
    const state = "Open in the installed Flywheel"
    const at = async (label: string, path?: string) => {
      const { rendered } = await renderPicker([{ kind: "new", id: "header", project: feedProject(label, []), state, ...(path === undefined ? {} : { path }) }, sessionRow(0)], 1, undefined, HEIGHT, 55)
      try { return rendered.captureCharFrame().split("\n").filter((line) => line.includes(state) || line.trimEnd().endsWith("+")).map((line) => line.trim().replace(/ +/g, " ")) } finally { rendered.renderer.destroy() }
    }
    expect(await at("data")).toEqual([`data ${state} +`])
    expect(await at("app", "…/client/app")).toEqual([`…/client/app ${state} +`])
    expect(await at("flywheel", "…/Documents/Backup/flywheel")).toEqual(["…/Documents/Backup/flywheel +", state])
    expect(await at("customer-entity-resolution-pipeline-integration-experiments")).toEqual([expect.stringMatching(/^customer-.*….*experiments \+$/), state])
  })

  it("counts only title matches in the capped footer, and says it searches until the messages answer", async () => {
    const { rendered, rows, setResult } = await renderPicker()
    try {
      const foundRow: PickerRow = { kind: "found", id: "found:s39", chat: rows[39]!.chat, project, lastActiveAt: 0, found: { sessionId: "s39", entryId: "e1", snippet: "[kafka]" } }
      setResult({ ...resultOf([rows[0]!, rows[1]!, { kind: "header", id: "header:messages", label: "In messages" }, foundRow]), totalMatches: 5, capped: true })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("5 results (showing first 2)")

      setResult({ ...resultOf([]), searchingMessages: true, status: { text: "Searching messages…" } })
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("Searching messages…")
      expect(rendered.captureCharFrame()).not.toContain("No sessions yet")
      setResult(resultOf([]))
      await rendered.flush()
      expect(rendered.captureCharFrame()).toContain("No sessions yet")
    } finally {
      rendered.renderer.destroy()
    }
  })
})

/** The real Sessions list in its column, over idle projects that hold no chats. */
async function renderProjects(...labels: string[]) {
  const [{ SessionListColumn }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-list-column.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  const idle = (names: readonly string[]) => names.map((name) => feedProject(name, [], { colorSlot: 0 }))
  const [projects, setProjects] = createSignal(idle(labels))
  const modals = createModalStack()
  const acted: string[] = []
  const unused = () => { throw new Error("not part of this test") }
  const { list, dispose } = createRoot((release) => ({ dispose: release, list: useSessionModal({
    openDecisionInbox: () => {},
    userDataRoot: "/scratch/account", modal: modals, now: () => 1_000_000,
    keys: { resolve: () => null, closingArrow: () => "left", lastChat: unused, nextNeedsYou: unused },
    chats: { projects, setProjectColor: async () => {}, forget: async (id) => { acted.push(`remove ${id}`); return "removed" } },
    connected: () => new Map(), connections: { client: unused, look: () => undefined, keep: () => {}, release: () => {} },
    front: () => ({ project: "none", sessionId: undefined }), tabs: () => [],
    openChat: unused, newChat: async (id) => { acted.push(`new ${id}`) }, joinWaiting: unused, openById: unused, closeChat: unused, removeTab: unused,
    toastAbout: () => () => {}, showToast: () => {}, clipboard: { copy: unused, readImage: unused },
  }) }))
  list.openSessionsModal()
  const rendered = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider><SessionListColumn list={list} width={60} height={24} /></TickPoolProvider></ThemeProvider>, { width: 60, height: 24 })
  await rendered.flush()
  const lines = () => rendered.captureCharFrame().split("\n")
  return {
    acted,
    highlighted: () => lines().find((line) => line.startsWith(">"))?.split(/\s+/)[1],
    choosesColor: () => modals.stack.length > 1,
    /** Presses `mark` on the heading of a project. */
    async press(label: string, mark: string) {
      const y = lines().findIndex((line) => line.slice(1).trimStart().startsWith(label))
      await rendered.mockMouse.click(lines()[y]!.lastIndexOf(mark), y)
      await rendered.flush()
    },
    async publish(...names: string[]) { setProjects(idle(names)); await rendered.flush() },
    [Symbol.dispose]() { rendered.renderer.destroy(); dispose() },
  }
}

describe("a press on a project heading", () => {
  const presses = [
    { does: "removes the project", mark: "×", acted: ["remove gamma"], color: false },
    { does: "starts a chat", mark: "+", acted: ["new gamma"], color: false },
    { does: "chooses a color", mark: "gamma", acted: [], color: true },
  ]

  it.each(presses)("$does only after a first press confirms the heading that took the highlight", async ({ mark, acted, color }) => {
    using list = await renderProjects("alpha", "beta", "gamma")
    await list.press("beta", "Asleep")
    expect(list.highlighted()).toBe("beta")
    await list.publish("alpha", "gamma")
    expect(list.highlighted()).toBe("gamma")
    await list.press("gamma", mark)
    expect([list.acted, list.choosesColor(), list.highlighted()]).toEqual([[], false, "gamma"])
    await list.press("gamma", mark)
    expect([list.acted, list.choosesColor()]).toEqual([acted, color])
  })

  it.each(presses)("$does at once while the highlight stands on the person's row", async ({ mark, acted, color }) => {
    using list = await renderProjects("alpha", "beta", "gamma")
    await list.press("beta", "Asleep")
    await list.press("gamma", mark)
    expect([list.acted, list.choosesColor(), list.highlighted()]).toEqual([acted, color, "beta"])
  })
})
