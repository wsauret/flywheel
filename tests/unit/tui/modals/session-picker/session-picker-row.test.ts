import { describe, expect, it } from "bun:test"
import { createTextAttributes, TextRenderable, type TextChunk } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme, type ThemeJson } from "../../../../../src/tui/context/theme/resolve.js"
import type { SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { SessionPickerRow } from "../../../../../src/tui/modals/session-picker/session-picker-row.js"
import type { PickerCorruptRow, PickerFoundRow, PickerSessionRow } from "../../../../../src/tui/modals/session-picker/picker-types.js"

const themeJson: ThemeJson = flywheelTheme
const theme = resolveTheme(themeJson, "dark")
const now = new Date("2026-07-05T12:00:00.000Z").getTime()
type ReadySessionCatalogRow = Extract<SessionCatalogRow, { readonly totalsLoading: false }>

function session(overrides: Partial<ReadySessionCatalogRow> = {}): ReadySessionCatalogRow {
  return {
    id: "session-1",
    kind: "chat",
    title: "Session",
    executionCwd: "/scratch/project",
    lifecycleState: "inactive",
    notices: [],
    inputMode: { kind: "chat" },
    lastUpdated: new Date(now - 5 * 60_000).toISOString(),
    totalsLoading: false,
    totalCost: 0,
    totalBilledCost: 0,
    priceUnavailable: false,
    totalTokens: 0,
    contextPercent: 0,
    contextPromptTokens: 0,
    durationMs: 0,
    ...overrides,
  }
}

function pickerRow(rowSession: SessionCatalogRow, overrides: Partial<PickerSessionRow> = {}): PickerSessionRow {
  return {
    kind: "session",
    id: rowSession.id,
    session: rowSession,
    group: "Recent",
    lastActiveAt: Date.parse(rowSession.lastUpdated),
    ...overrides,
  }
}

type RowInput = Omit<Parameters<typeof SessionPickerRow>[0], "rowIndex" | "onRowClick">

/** The styled chunks that a mounted SessionPickerRow shows. */
async function rowChunks(input: RowInput): Promise<TextChunk[]> {
  const result = await testRender(() => createComponent(SessionPickerRow, { ...input, rowIndex: 0, onRowClick: () => {} }), { width: 120, height: 1 })
  try {
    await result.renderOnce()
    const text = result.renderer.root.getChildren()[0]?.getChildren()[0]
    if (!(text instanceof TextRenderable)) throw new TypeError("expected the row text")
    return [...text.content.chunks]
  } finally {
    result.renderer.destroy()
  }
}

async function plain(row: PickerSessionRow, overrides: Partial<RowInput> = {}): Promise<string> {
  return (await rowChunks({
    row,
    theme,
    rowWidth: 80,
    selected: false,
    isWorking: false,
    spinner: "⠖",
    now,
    timeAgoWidth: 3,
    ...overrides,
  })).map((chunk) => chunk.text).join("")
}

describe("SessionPickerRow", () => {
  it.each([false, true])("preserves diff colors when selected=%s", async (selected) => {
    const chunks = await rowChunks({
      row: pickerRow(session({ diffStats: selected ? { added: 38, modified: 0, removed: 0 } : { added: 1, modified: 2, removed: 3 } })),
      theme,
      rowWidth: 100,
      selected,
      isWorking: false,
      spinner: "⠲",
      now,
      timeAgoWidth: 3,
    })
    const counts = selected ? ["+38"] : ["+1", "~2", "-3"]
    expect(chunks.filter((chunk) => counts.includes(chunk.text)).map((chunk) => chunk.fg)).toEqual(selected ? [theme.success] : [theme.success, theme.warning, theme.error])
    expect(chunks.some(chunk => /^[+~-]0$/.test(chunk.text))).toBe(false)
    expect(chunks[0]?.text).toBe(selected ? "> " : "  ")
    expect(chunks[0]?.fg).toEqual(selected ? theme.primary : theme.textMuted)
    expect((chunks[0]?.attributes ?? 0) & createTextAttributes({ dim: true })).toBe(0)
    const time = chunks.at(-1)!
    expect(time.fg).toEqual(theme.textMuted)
    expect((time.attributes ?? 0) & createTextAttributes({ dim: true })).toBe(0)
  })

  it.each([
    { lifecycleState: "inactive", isWorking: false, spinner: "⠲", glyph: "  ", color: theme.textMuted },
    { lifecycleState: "active", isWorking: false, spinner: "⠲", glyph: "● ", color: theme.textMuted },
    { lifecycleState: "active", isWorking: true, spinner: "⠖", glyph: "⠖ ", color: theme.success },
    { lifecycleState: "active", isWorking: true, spinner: "⠲", glyph: "⠲ ", color: theme.success },
  ] as const)("styles the $glyph indicator for $lifecycleState, working=$isWorking", async ({ lifecycleState, isWorking, spinner, glyph, color }) => {
    const chunks = await rowChunks({
      row: pickerRow(session({ lifecycleState })),
      theme,
      rowWidth: 80,
      selected: false,
      isWorking,
      spinner,
      now,
      timeAgoWidth: 3,
    })

    expect(chunks.map((chunk) => chunk.text).join("")).toStartWith(`  ${glyph}Session`)
    expect(chunks.find((chunk) => chunk.text === glyph)?.fg).toEqual(color)
    expect((chunks.find((chunk) => chunk.text === glyph)?.attributes ?? 0) & createTextAttributes({ bold: true }))
      .toBe(isWorking ? createTextAttributes({ bold: true }) : 0)
  })

  // A chat that waits on the person carries the steady ? of a tab that waits
  // on a question, whether it is closed, open, or still marked working
  // (PI-INTERACTION-184).
  it.each([
    { lifecycleState: "inactive", isWorking: false },
    { lifecycleState: "active", isWorking: true },
  ] as const)("marks a waiting $lifecycleState chat, working=$isWorking, with the question mark in the warning colour", async ({ lifecycleState, isWorking }) => {
    const chunks = await rowChunks({ row: pickerRow(session({ lifecycleState })), theme, rowWidth: 80, selected: false, isWorking, mark: "question", spinner: "⠲", now, timeAgoWidth: 3 })
    const mark = chunks[1]
    expect(mark?.text).toBe("? ")
    expect(mark?.fg).toEqual(theme.warning)
    expect(chunks.some((chunk) => chunk.text === "● " || chunk.text === "○ ")).toBe(false)
    expect(chunks.map((chunk) => chunk.text).join("").startsWith("  ? Session")).toBe(true)
  })

  // A chat that stopped unread shows what it stopped with under its title,
  // and an error stop carries the error mark (PI-INTERACTION-186).
  it.each([
    { mark: "stopped", ending: { kind: "completed" }, glyph: "✓ ", markTone: "info", detail: "    All tests pass.", detailTone: "textMuted" },
    { mark: "failed", ending: { kind: "failed", failure: "api_overloaded" }, glyph: "! ", markTone: "error", detail: "    The model provider is overloaded", detailTone: "error" },
  ] as const)("renders a $mark stop with its mark, its detail line, and the age of the stop", async ({ mark, ending, glyph, markTone, detail, detailTone }) => {
    const stopped = { sessionId: "session-1", ending, firstLine: "All tests pass.", stoppedAt: now - 2 * 3_600_000, stopKey: "entry-1" }
    const row = pickerRow(session({ lastUpdated: new Date(now - 60_000).toISOString() }), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped })
    const result = await testRender(() => createComponent(SessionPickerRow, { row, theme, rowWidth: 60, selected: false, isWorking: false, mark, spinner: "⠖", now, timeAgoWidth: 3, rowIndex: 0, onRowClick: () => {} }), { width: 60, height: 2 })
    try {
      await result.renderOnce()
      const lines = result.renderer.root.getChildren()[0]?.getChildren().map((text) => {
        if (!(text instanceof TextRenderable)) throw new TypeError("expected a row line")
        return [...text.content.chunks]
      }) ?? []
      const plainLines = lines.map((chunks) => chunks.map((chunk) => chunk.text).join("").trimEnd())
      expect(plainLines[0]?.startsWith(`  ${glyph}Session`)).toBe(true)
      expect(plainLines[0]?.endsWith(" 2h")).toBe(true)
      expect(plainLines[1]).toBe(detail)
      expect(lines[0]?.find((chunk) => chunk.text === glyph)?.fg).toEqual(theme[markTone])
      expect(lines[1]?.find((chunk) => detail.endsWith(chunk.text) && chunk.text.trim() !== "")?.fg).toEqual(theme[detailTone])
    } finally {
      result.renderer.destroy()
    }
  })

  // Unread messages mark a working chat beside its spinner, so the row
  // still says that its agent works (PI-INTERACTION-188). The mark keeps one
  // column on every row, whatever the diff stats after the title take.
  it("marks unread messages of a working chat in the accent in one column beside its spinner", async () => {
    const unread = await rowChunks({ row: pickerRow(session({ lifecycleState: "active", diffStats: { added: 12, modified: 345, removed: 6 } })), theme, rowWidth: 80, selected: false, isWorking: true, mark: "unread", spinner: "⠖", now, timeAgoWidth: 3 })
    const selected = await rowChunks({ row: pickerRow(session({ lifecycleState: "active" })), theme, rowWidth: 80, selected: true, isWorking: true, mark: "unread", spinner: "⠖", now, timeAgoWidth: 3 })
    for (const chunks of [unread, selected]) {
      const text = chunks.map((chunk) => chunk.text).join("")
      expect(text.indexOf("•")).toBe(1)
      expect(text.slice(2).startsWith("⠖ Session")).toBe(true)
      expect(chunks.find((chunk) => chunk.text === "•")?.fg).toEqual(theme.accent)
      expect(text.indexOf("•", 2)).toBe(-1)
    }
  })

  it("keeps the age of a stop in its column after a title of wide characters", async () => {
    const stopped = { sessionId: "session-1", ending: { kind: "completed" }, firstLine: "完了しました。", stoppedAt: now - 2 * 3_600_000, stopKey: "entry-1" } as const
    const row = pickerRow(session({ title: "日本語のとても長いタイトルがここにあります。日本語のとても長いタイトル" }), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped })
    const result = await testRender(() => createComponent(SessionPickerRow, { row, theme, rowWidth: 40, selected: false, isWorking: false, mark: "stopped", spinner: "⠖", now, timeAgoWidth: 3, rowIndex: 0, onRowClick: () => {} }), { width: 40, height: 2 })
    try {
      await result.renderOnce()
      const frame = result.captureSpans()
      const first = frame.lines[0]?.spans ?? []
      expect(result.captureCharFrame().split("\n")[0]?.trimEnd().endsWith(" 2h")).toBe(true)
      expect(first.find((span) => span.text.includes("2h"))?.fg.equals(theme.textMuted)).toBe(true)
      expect(first.find((span) => span.text.includes("✓"))?.fg.equals(theme.info)).toBe(true)
      expect(first.find((span) => span.text.includes("…"))).toBeDefined()
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps every line of a stopped row legible while its delete waits on the confirmation", async () => {
    const stopped = { sessionId: "session-1", ending: { kind: "failed", failure: "api_overloaded" }, firstLine: "", stoppedAt: now - 60_000, stopKey: "entry-1" } as const
    const row = pickerRow(session(), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped })
    const result = await testRender(() => createComponent(SessionPickerRow, { row, theme, rowWidth: 60, selected: true, isWorking: false, mark: "failed", spinner: "⠖", now, timeAgoWidth: 3, confirmDeleteSessionId: "session-1", rowIndex: 0, onRowClick: () => {} }), { width: 60, height: 2 })
    try {
      await result.renderOnce()
      const lines = result.renderer.root.getChildren()[0]?.getChildren().map((text) => {
        if (!(text instanceof TextRenderable)) throw new TypeError("expected a row line")
        return [...text.content.chunks]
      }) ?? []
      expect(lines).toHaveLength(2)
      expect(lines[1]?.map((chunk) => chunk.text).join("")).toContain("overloaded")
      for (const chunk of lines.flat()) expect(chunk.fg).toEqual(theme.background)
    } finally {
      result.renderer.destroy()
    }
  })

  it("fits the current suffix, ellipsized title and right-aligned time in the foreground row", async () => {
    const width = 42
    const row = pickerRow(session({ title: "A very long session title that cannot possibly fit" }))
    const text = await plain(row, { rowWidth: width, foregroundId: row.id })

    expect(text).toContain("…  current")
    expect(text.length).toBe(width)
    expect(text).toContain("…")
    expect(text.slice(-3)).toBe(" 5m")
  })

  it("keeps the current title and time with large line counts at 44 columns", async () => {
    const row = pickerRow(session({ title: "Generated fixtures", diffStats: { added: 123456, modified: 24567, removed: 18000 } }))
    const text = await plain(row, { rowWidth: 38, foregroundId: row.id })
    expect(text).toMatch(/^    G.*  current +\+\S+ ~\S+ -\S+ +5m$/)
  })

  it("leaves unknown diff chips blank until totals arrive", async () => {
    const loadingSession: SessionCatalogRow = {
      id: "session-1",
      kind: "chat",
      title: "Session",
      lifecycleState: "inactive",
      notices: [],
      inputMode: { kind: "chat" },
      lastUpdated: new Date(now - 5 * 60_000).toISOString(),
      executionCwd: "/repo",
      totalsLoading: true,
    }
    const text = await plain(pickerRow(loadingSession))
    expect(text).not.toContain("loading")
    expect(text).not.toContain("+0 ~0 -0")
    expect(text).toContain("Session")
    expect(text).toEndWith(" 5m")
  })

  it("does not allocate a third line for the same passage with different cuts", async () => {
    const row: PickerFoundRow = {
      kind: "found", id: "found:session-1", session: session(),
      found: { sessionId: "session-1", entryId: "e1", snippet: "...the [kafka]\nconsumer...", excerpt: { source: "final", text: "Fix the kafka consumer lag…" } },
    }
    const result = await testRender(() => createComponent(SessionPickerRow, { row, theme, rowWidth: 60, selected: false, isWorking: false, spinner: "⠖", now, timeAgoWidth: 3, rowIndex: 0, onRowClick: () => {} }), { width: 60, height: 3 })
    try {
      await result.renderOnce()
      expect(result.renderer.root.getChildren()[0]?.height).toBe(2)
      expect(result.captureCharFrame()).toContain("the kafka consumer")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders a chat found by its messages with its title line, its last activity, the marked matching words, and where it stands", async () => {
    const found: PickerFoundRow = {
      kind: "found",
      id: "found:session-1",
      session: session({ title: "Graph matcher" }),
      found: { sessionId: "session-1", lastActivityAt: now - 2 * 3_600_000, entryId: "e1", snippet: "fix the [kafka]\nconsumer lag", excerpt: { source: "checkpoint", text: "PR 5132 waits on review" } },
    }
    const result = await testRender(() => createComponent(SessionPickerRow, { row: found, theme, rowWidth: 60, selected: false, isWorking: false, spinner: "⠖", now, timeAgoWidth: 3, rowIndex: 0, onRowClick: () => {} }), { width: 60, height: 3 })
    try {
      await result.renderOnce()
      const lines = result.renderer.root.getChildren()[0]?.getChildren().map((text) => {
        if (!(text instanceof TextRenderable)) throw new TypeError("expected a row line")
        return [...text.content.chunks]
      }) ?? []
      const plainLines = lines.map((chunks) => chunks.map((chunk) => chunk.text).join("").trimEnd())
      expect(plainLines[0]?.startsWith("    Graph matcher")).toBe(true)
      expect(plainLines[0]?.endsWith(" 2h")).toBe(true)
      expect(plainLines.slice(1)).toEqual(["    fix the kafka consumer lag", "    PR 5132 waits on review"])
      const match = lines[1]?.find((chunk) => chunk.text === "kafka")
      expect(match?.fg).toEqual(theme.accent)
      expect((match?.attributes ?? 0) & createTextAttributes({ bold: true })).toBe(createTextAttributes({ bold: true }))
      expect(lines[1]?.find((chunk) => chunk.text === "fix the ")?.fg).toEqual(theme.textMuted)
      expect(lines[2]?.find((chunk) => chunk.text === "PR 5132 waits on review")?.fg).toEqual(theme.textMuted)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders corrupt rows with the session id, an error marker, and confirm-delete text", async () => {
    const corrupt: PickerCorruptRow = { kind: "corrupt", id: "corrupt:broken", sessionId: "broken", reason: "bad fact" }
    const base = { theme, rowWidth: 60, selected: false, isWorking: false, spinner: "⠖", now, timeAgoWidth: 3 }

    const chunks = await rowChunks({ ...base, row: corrupt })
    const text = chunks.map((chunk) => chunk.text).join("")
    expect(text).toContain("! ")
    expect(text).toContain("broken")
    expect(text).toContain("unreadable")
    const unreadable = chunks.find(chunk => chunk.text === "unreadable")!
    expect(unreadable.fg).toEqual(theme.error)
    expect((unreadable.attributes ?? 0) & createTextAttributes({ dim: true })).toBe(0)

    for (const [title, rowWidth, expected] of [
      ["Session", 30, "ctrl+d delete Session"],
      ["界面测试", 31, "ctrl+d delete 界面测试"],
      ["A", 30, "Press ctrl+d again to delete A"],
      ["界面测试", 32, "Press ctrl+d again to delete 界…"],
    ] as const) {
      const row = pickerRow(session({ title }))
      expect((await plain(row, { rowWidth, confirmDeleteSessionId: row.id })).trimEnd()).toBe(expected)
    }
    const long = pickerRow(session({ title: "界".repeat(20) }))
    const prompt = await plain(long, { rowWidth: 38, foregroundId: long.id, confirmDeleteSessionId: long.id })
    expect(prompt.trim()).toBe("Press ctrl+d again to delete 界界界界…")
    expect(await plain(long, { rowWidth: 19, confirmDeleteSessionId: long.id })).toContain("ctrl+d")
    for (const row of [corrupt, pickerRow(session({ id: "broken" }))]) {
      const confirming = await rowChunks({ ...base, row, confirmDeleteSessionId: "broken" })
      expect(confirming.map(chunk => chunk.text).join("")).toContain(`Press ctrl+d again to delete ${row.kind === "corrupt" ? "broken" : "Session"}`)
      expect(confirming.every(chunk => chunk.fg?.equals(theme.background))).toBe(true)
    }
  })
})
