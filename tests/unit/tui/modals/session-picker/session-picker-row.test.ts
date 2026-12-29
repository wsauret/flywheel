import { describe, expect, it } from "bun:test"
import { createTextAttributes, TextRenderable, RGBA, type TextChunk } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme, type ThemeJson } from "../../../../../src/tui/context/theme/resolve.js"
import { chatDiffStats } from "../../../../../src/tui/modals/session-picker/picker-helpers.js"
import { createAccountFeedLineReader, encodeAccountFeedLine } from "../../../../../src/protocol/rpc/account-feed.js"
import type { SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { measurePickerRow, SessionPickerRow } from "../../../../../src/tui/modals/session-picker/session-picker-row.js"
import { chunksWidth } from "../../../../../src/tui/terminal/text.js"
import { feedChatOf, feedProject } from "../../../../helpers/feed-projects.js"
import type { PickerCorruptRow, PickerFoundRow, PickerSessionRow, SelectablePickerRow } from "../../../../../src/tui/modals/session-picker/picker-types.js"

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

const project = feedProject("project", [])

function pickerRow(rowSession: SessionCatalogRow, overrides: Partial<PickerSessionRow> = {}): PickerSessionRow {
  return {
    kind: "session",
    id: rowSession.id,
    chat: feedChatOf(rowSession),
    project,
    catalog: rowSession,
    group: "Recent",
    lastActiveAt: Date.parse(rowSession.lastUpdated),
    ...overrides,
  }
}

type RowOptions = Partial<Omit<Parameters<typeof SessionPickerRow>[0], "measured">> & { readonly width?: number; readonly front?: boolean; readonly hoverName?: boolean; readonly dated?: boolean; readonly highlightedWidths?: readonly number[] }

/** The styled chunks of every line that a mounted SessionPickerRow shows, in the drawer's 50 columns unless the test says otherwise. */
async function rowLines(row: SelectablePickerRow, { width = 50, front = false, hoverName, dated = false, highlightedWidths, ...options }: RowOptions = {}): Promise<TextChunk[][]> {
  const measured = measurePickerRow(row, { rowWidth: width, dated })
  const result = await testRender(() => createComponent(SessionPickerRow, { measured, theme, now, selected: false, front, spinner: "⠖", ...options, rowIndex: 0, onRowClick: () => {} }), { width, height: 8 })
  try {
    await result.renderOnce()
    if (hoverName) {
      await result.mockMouse.moveTo(3, 0)
      await result.flush()
    }
    if (highlightedWidths) {
      const highlight = options.confirming ? theme.error : theme.backgroundDrawerSelected
      const painted = result.captureSpans().lines.slice(0, measured.lines).map(({ spans }) =>
        spans.reduce((columns, span) => columns + (span.bg.equals(highlight) ? span.width : 0), 0))
      expect(painted).toEqual([...highlightedWidths])
    }
    const lines = result.renderer.root.getChildren()[0]?.getChildren().map((text) => {
      if (!(text instanceof TextRenderable)) throw new TypeError("expected a row line")
      return [...text.content.chunks]
    }) ?? []
    expect(lines).toHaveLength(measured.lines)
    for (const line of lines) expect(chunksWidth(line)).toBe(width)
    return lines
  } finally {
    result.renderer.destroy()
  }
}

const textOf = (line: readonly TextChunk[] | undefined): string => (line ?? []).map((chunk) => chunk.text).join("").trimEnd()
const texts = async (...input: Parameters<typeof rowLines>): Promise<string[]> => (await rowLines(...input)).map(textOf)
const chunkOf = (line: readonly TextChunk[] | undefined, text: string) => line?.find((chunk) => chunk.text === text)
const BOLD = createTextAttributes({ bold: true })
const changed = { added: 1, modified: 2, removed: 3 }

describe("SessionPickerRow", () => {
  it("puts the time at the right, the project below and no counts in the list", async () => {
    const row = pickerRow(session({ diffStats: changed }), { projectName: "storefront" })
    const title = "    Session".padEnd(46) + "5m"
    expect(await texts(row)).toEqual([title, "    storefront"])
    expect(await texts(pickerRow(session({ diffStats: changed })))).toEqual([title])
    const { catalog: _connected, ...asleep } = row
    const fed = { ...asleep, chat: { ...asleep.chat, diffStats: changed } }
    expect(await texts(fed)).toEqual([title, "    storefront"])
    expect(chatDiffStats(fed)).toEqual(changed)
    const newer = { added: 9, modified: 0, removed: 0 }
    expect(chatDiffStats({ ...fed, catalog: session({ diffStats: newer }) })).toEqual(newer)
  })

  it("uses one color for the bold project heading and the project below the selected title", async () => {
    const named = { ...project, colorSlot: 0 }
    const projectRow = { kind: "new", id: "new", project: named, color: () => {} } as const
    const [heading] = await rowLines(projectRow, { selected: true })
    const [hover] = await rowLines(projectRow, { selected: true, hoverName: true })
    expect(chunkOf(hover, named.label)?.bg).toBeDefined()
    expect(chunkOf(hover, named.label)?.bg).not.toEqual(chunkOf(heading, named.label)?.bg)
    expect(chunkOf(hover, "+")?.bg).toEqual(theme.backgroundDrawerSelected)
    const fg = RGBA.fromHex("#c1ace7")
    expect(chunkOf(heading, named.label)).toMatchObject({ fg, attributes: BOLD })
    const lines = await rowLines(pickerRow(session(), { project: named, projectName: named.label }), { selected: true, width: 60, highlightedWidths: [58, 58] })
    expect(chunkOf(lines[1], named.label)?.fg).toEqual(fg)
    expect(chunkOf(lines[0], "Session")?.fg).toEqual(theme.selectedListItemText)
  })

  it("wraps the whole title without moving it for unread, reserving more room for dates", async () => {
    const compact = pickerRow(session({ title: "Can't open algodb project in dev lane" }))
    expect(await texts(compact)).toEqual(["    Can't open algodb project in dev lane".padEnd(46) + "5m"])
    const title = "Move the checkout to the new payment service without losses for open carts"
    const row = pickerRow(session({ title }))
    const lines = await texts(row)
    expect(lines).toEqual(["    Move the checkout to the new payment".padEnd(46) + "5m", "    service without losses for open carts"])
    const unread = { ...row, chat: { ...row.chat, unread: true } }
    expect(await texts(unread)).toEqual(["    Move the checkout to the new payment".padEnd(44) + "• 5m", ...lines.slice(1)])
    expect(await texts({ ...unread, lastActiveAt: new Date(2026, 5, 20).getTime() }, { dated: true })).toEqual(["    Move the checkout to the new".padEnd(40) + "• Jun 20", "    payment service without losses for", "    open carts"])
    await rowLines(row, { selected: true, highlightedWidths: [48, 48] })
    const wide = "日本語のとても長いタイトルがここにあります。日本語のとても長いタイトル"
    const titles = (text: string) => text.slice(4).replace(/ +5m$/, "")
    expect((await texts(pickerRow(session({ title: wide })))).map(titles).join("")).toBe(wide)
    const typed = `${"keep ".repeat(60)}FINAL`
    const [line] = createAccountFeedLineReader().push(new TextEncoder().encode(encodeAccountFeedLine({ kind: "chat", project: "p", chat: feedChatOf(session({ title: typed })) }))).lines
    if (line?.kind !== "chat") throw new Error("no chat line")
    const { catalog: _connected, ...asleep } = pickerRow(session())
    expect((await texts({ ...asleep, chat: line.chat })).map(titles).join(" ")).toBe(typed)
  })

  it("keeps the chat in front bold on a quieter background until selected", async () => {
    const row = pickerRow(session())
    const [first] = await rowLines(row, { front: true })
    const title = chunkOf(first, "Session")
    expect(title).toMatchObject({ fg: theme.text, attributes: BOLD })
    expect(title?.bg).toBeDefined()
    expect(title?.bg).not.toEqual(theme.backgroundDrawer)
    expect(title?.bg).not.toEqual(theme.backgroundDrawerSelected)
    const [selected] = await rowLines(row, { front: true, selected: true })
    expect(chunkOf(selected, "Session")).toMatchObject({ fg: theme.text, attributes: BOLD, bg: theme.backgroundDrawerSelected })
    expect(selected?.[0]).toMatchObject({ text: ">", fg: theme.primary })
    expect(chunkOf(selected, "5m")?.fg).toEqual(theme.textMuted)
  })

  it("marks a chat with a tab by a bar on its first line only, beside its mark and without moving its text", async () => {
    const row = pickerRow(session({ title: "Move the checkout to the new payment service" }), { pinned: true, projectName: "storefront" })
    const lines = await rowLines(row, { inTab: true })
    expect(lines).toHaveLength(3)
    expect(lines[0]?.[1]).toMatchObject({ text: "▎", fg: theme.primary })
    expect(lines.slice(1).map((line) => line[1]?.text)).toEqual([" ", " "])
    expect(lines.map((line) => textOf(line).replace("▎", " "))).toEqual(await texts(row))
  })

  it("keeps the own part of a project's name when the line is too short for it", async () => {
    const name = async (projectName: string) => (await texts(pickerRow(session(), { projectName }), { width: 23 }))[1]
    expect(await name("storefront")).toBe("    storefront")
    expect(await name("…/flywheel-worktree-a/app")).toBe("    …/flywhe…rktree-a")
    expect(await name("…/flywheel-worktree-b/app")).toBe("    …/flywhe…rktree-b")
  })

  it.each([
    { active: false, working: false, pinned: true, glyph: "★ ", color: theme.warning },
    { active: false, working: false, pinned: false, glyph: "  ", color: theme.text },
    { active: true, working: false, pinned: false, glyph: "  ", color: theme.text },
    { active: true, working: false, pinned: true, glyph: "★ ", color: theme.warning },
    { active: true, working: true, pinned: true, glyph: "⠖ ", color: theme.success },
  ])("shows $glyph for active=$active, working=$working, pinned=$pinned", async ({ active, working, pinned, glyph, color }) => {
    const catalog = session({ lifecycleState: active ? "active" : "inactive" })
    const [first] = await rowLines(pickerRow(catalog, { pinned, chat: feedChatOf(catalog, { working }) }))
    expect(textOf(first)).toBe(`  ${glyph}Session`.padEnd(46) + "5m")
    expect(chunkOf(first, glyph)?.fg).toEqual(color)
    expect(chunkOf(first, glyph)?.attributes ?? 0).toBe(working ? BOLD : 0)
  })

  it.each([false, true])("shows the question by the project, working=%s", async (working) => {
    const catalog = session({ lifecycleState: working ? "active" : "inactive" })
    const chat = feedChatOf(catalog, { working, unread: true, question: { openedAt: now, line: "Which runner should I keep?" } })
    const [first, details] = await rowLines(pickerRow(catalog, { group: "Needs you", chat, projectName: "data" }), { width: 32 })
    expect(textOf(first)).toBe("  ? Session".padEnd(28) + "5m")
    expect(chunkOf(first, "? ")?.fg).toEqual(theme.warning)
    expect(textOf(details)).toBe("    data  Which runner should…")
  })

  it.each([
    { ending: { kind: "completed" }, glyph: "✓ ", markTone: "info", detail: "All tests pass." },
    { ending: { kind: "failed", failure: "api_overloaded" }, glyph: "! ", markTone: "error", detail: "The provider is overloaded" },
  ] as const)("renders a $glyph stop, its age, and what it stopped with", async ({ ending, glyph, markTone, detail }) => {
    const stopped = { ending, firstLine: "All tests pass.", stoppedAt: now - 2 * 3_600_000, stopKey: "entry-1" }
    const lines = await rowLines(pickerRow(session(), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped, chat: feedChatOf(session(), { stopped }), projectName: "data" }))
    expect(lines.map(textOf)).toEqual([`  ${glyph}Session`.padEnd(46) + "2h", `    data  ${detail}`])
    expect(chunkOf(lines[0], glyph)?.fg).toEqual(theme[markTone])
    expect(chunkOf(lines[1], "  " + detail)?.fg).toEqual(theme.textMuted)
  })

  it.each([false, true])("marks unread messages before the time without replacing the spinner, selected=%s", async (selected) => {
    const catalog = session({ lifecycleState: "active" })
    const [first] = await rowLines(pickerRow(catalog, { chat: feedChatOf(catalog, { working: true, unread: true }) }), { selected })
    expect(textOf(first)).toBe((selected ? "> ⠖ Session" : "  ⠖ Session").padEnd(44) + "• 5m")
    expect(chunkOf(first, "•")?.fg).toEqual(theme.accent)
  })

  it("asks for the second press of a delete, then says that it runs, on a row that keeps its height and stays legible", async () => {
    const stopped = { sessionId: "session-1", ending: { kind: "failed", failure: "api_overloaded" }, firstLine: "", stoppedAt: now - 60_000, stopKey: "entry-1" } as const
    const catalog = session({ title: "Move the checkout to the new payment service without losses" })
    const row = pickerRow(catalog, { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped, chat: feedChatOf(catalog, { stopped }) })
    const confirming = await rowLines(row, { selected: true, confirming: true, highlightedWidths: [48, 48, 48] })
    expect(confirming.map(textOf)).toEqual(["> Press ctrl+d again to delete Move the checkou…", "", "    The provider is overloaded"])
    for (const chunk of confirming.flat().filter((part) => part.bg)) expect(chunk.fg).toEqual(theme.background)
    expect(await texts(row, { deleting: true })).toEqual(["  ! Deleting…".padEnd(46) + "1m", "", "    The provider is overloaded"])
  })

  it("starts a command row at the cursor, and cuts its words to the width", async () => {
    const [heading] = await rowLines({ kind: "new", id: "new", project, state: "asleep" }, { selected: true })
    expect(textOf(heading)).toMatch(/^> project +Asleep  \+$/)
    expect(chunkOf(heading, "project")?.fg).toEqual(theme.text)
    expect(chunkOf(heading, "+")?.fg).toEqual(theme.text)
    const removable = { kind: "new", id: "new", project, state: "asleep", remove: () => {} } as const
    const [narrow, state] = await rowLines(removable, { width: 24 })
    expect(textOf(narrow)).toMatch(/^  project +×  \+$/)
    expect(textOf(state)).toBe("  Asleep")
    expect(chunkOf(narrow, "×  ")?.fg).toEqual(theme.textMuted)
    const colored = { ...removable, project: { ...project, colorSlot: 0 }, color: () => {} }
    for (const width of [24, 25]) {
      expect(await texts(colored, { width })).toEqual(await texts(removable, { width }))
    }
    const [compact] = await rowLines(colored, { width: 26 })
    expect(textOf(compact)).toBe("  project   Asleep  ×  +")
    expect(await texts({ kind: "more", id: "more", project, count: 204 })).toEqual(["    View all 204 ›"])
    const search = { kind: "search", id: "search", projects: [{ ...feedProject("data", []), colorSlot: 0 }, { ...feedProject("algodb", []), colorSlot: 1 }] } as const
    expect(await texts(search, { width: 34 })).toEqual(["    Search messages in data and…"])
    const [command] = await rowLines(search)
    expect(chunkOf(command, "data")?.fg).toEqual(chunkOf(compact, "project")?.fg)
    expect(chunkOf(command, "algodb")?.fg).not.toEqual(chunkOf(command, "data")?.fg)
  })

  it("renders a chat found by its messages with its facts, the marked matching words, and where it stands", async () => {
    const found: PickerFoundRow = {
      kind: "found",
      id: "found:session-1",
      chat: feedChatOf(session({ title: "Graph matcher" })),
      project,
      catalog: session({ title: "Graph matcher" }),
      lastActiveAt: now - 2 * 3_600_000,
      found: { sessionId: "session-1", lastActivityAt: now - 2 * 3_600_000, entryId: "e1", snippet: "fix the [kafka]\nconsumer lag", excerpt: { source: "checkpoint", text: "PR 5132 waits on review" } },
    }
    const repeated = { ...found, found: { ...found.found, snippet: "...the [kafka]\nconsumer...", excerpt: { source: "final", text: "Fix the kafka consumer lag…" } as const } }
    expect(await texts(repeated)).toEqual(["    Graph matcher".padEnd(46) + "2h", "    ...the kafka consumer..."])
    await rowLines(found, { selected: true, highlightedWidths: [48, 48, 48] })
    const lines = await rowLines(found)
    expect(lines.map(textOf)).toEqual(["    Graph matcher".padEnd(46) + "2h", "    fix the kafka consumer lag", "    PR 5132 waits on review"])
    expect(chunkOf(lines[1], "kafka")).toMatchObject({ fg: theme.accent, attributes: BOLD })
    expect(chunkOf(lines[1], "fix the ")?.fg).toEqual(theme.textMuted)
    expect(chunkOf(lines[2], "PR 5132 waits on review")?.fg).toEqual(theme.textMuted)
  })

  it("renders corrupt rows with the session id, an error marker, and confirm-delete text", async () => {
    const corrupt: PickerCorruptRow = { kind: "corrupt", id: "corrupt:broken", project, sessionId: "broken", reason: "bad fact" }
    const [line] = await rowLines(corrupt)
    expect(textOf(line)).toMatch(/^ {2}! broken +unreadable$/)
    expect(chunkOf(line, "unreadable")?.fg).toEqual(theme.error)
    for (const [title, rowWidth, expected] of [
      ["Session", 30, "ctrl+d delete Session"],
      ["界面测试", 31, "ctrl+d delete 界面测试"],
      ["A", 30, "Press ctrl+d again to delete A"],
      ["界面测试", 32, "Press ctrl+d again to delete 界…"],
    ] as const) {
      const row = pickerRow(session({ title }))
      expect((await texts(row, { width: rowWidth + 4, confirming: true }))[0]?.trim()).toBe(expected)
    }
    const [confirming] = await rowLines(corrupt, { confirming: true })
    expect(textOf(confirming)).toContain("Press ctrl+d again to delete broken")
    expect(confirming?.every(chunk => !chunk.bg || chunk.fg?.equals(theme.background))).toBe(true)
  })
})
