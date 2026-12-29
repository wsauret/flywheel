import { describe, expect, it } from "bun:test"
import { createTextAttributes, TextRenderable, RGBA, type TextChunk } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import synthwave from "../../../../../src/protocol/settings/themes/synthwave84.json" with { type: "json" }
import { resolveTheme, type ThemeJson } from "../../../../../src/tui/context/theme/resolve.js"
import { contrastRatio, TEXT_MINIMUM_CONTRAST } from "../../../../../src/protocol/settings/color-contrast.js"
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

type RowOptions = Partial<Omit<Parameters<typeof SessionPickerRow>[0], "measured">> & { readonly width?: number; readonly factsBeside?: boolean; readonly timeAgoWidth?: number; readonly front?: boolean; readonly highlightedWidths?: readonly number[] }

/** The styled chunks of every line that a mounted SessionPickerRow shows, in the drawer's 50 columns unless the test says otherwise. */
async function rowLines(row: SelectablePickerRow, { width = 50, factsBeside = false, timeAgoWidth = 3, front = false, highlightedWidths, ...options }: RowOptions = {}): Promise<TextChunk[][]> {
  const measured = measurePickerRow(row, { rowWidth: width, factsBeside, now, timeAgoWidth, ...(front ? { frontRow: row.id } : {}) })
  const result = await testRender(() => createComponent(SessionPickerRow, { measured, theme, selected: false, isWorking: false, spinner: "⠖", ...options, rowIndex: 0, onRowClick: () => {} }), { width, height: 8 })
  try {
    await result.renderOnce()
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
  it("shows a chat on two lines: its mark and whole title, then its changed lines, its project, and its time", async () => {
    const row = pickerRow(session({ diffStats: changed }), { projectName: "storefront" })
    expect(await texts(row)).toEqual(["    Session", "    +1 ~2 -3 · storefront · 5m"])
    expect(await texts(pickerRow(session({ diffStats: changed })))).toEqual(["    Session", "    +1 ~2 -3 · 5m"])
    // Nothing changed, or the totals are not known yet.
    expect(await texts(pickerRow(session({ diffStats: { added: 0, modified: 0, removed: 0 } })))).toEqual(["    Session", "    5m"])
    const { catalog: _connected, ...asleep } = row
    expect(await texts(asleep)).toEqual(["    Session", "    storefront · 5m"])
    const working = { ...asleep, namesWork: true as const, chat: { ...asleep.chat, working: true } }
    expect(await texts(working, { isWorking: true })).toEqual(["  ⠖ Session", "    storefront · working"])
    // The feed states the changed lines of a chat that this terminal is not connected to.
    const fed = { ...asleep, chat: { ...asleep.chat, diffStats: changed } }
    expect(await texts(fed)).toEqual(["    Session", "    +1 ~2 -3 · storefront · 5m"])
    // The catalog of a connected project is newer, once it knows the totals.
    expect(await texts({ ...fed, catalog: session({ diffStats: { added: 9, modified: 0, removed: 0 } }) })).toEqual(["    Session", "    +9 · storefront · 5m"])
  })

  it("uses one color for a project heading and a mixed row's project, not the selected title", async () => {
    const named = { ...project, colorSlot: 0 }
    const [heading] = await rowLines({ kind: "new", id: "new", project: named }, { selected: true })
    const fg = chunkOf(heading, named.label)?.fg
    expect(fg).toBeDefined()
    expect(fg).toEqual(RGBA.fromHex("#bb8df2"))
    for (const factsBeside of [false, true]) {
      const lines = await rowLines(pickerRow(session(), { project: named, projectName: named.label }), { selected: true, factsBeside })
      expect(chunkOf(lines.flat(), named.label)?.fg).toEqual(fg)
      expect(chunkOf(lines[0], "Session")?.fg).toEqual(theme.selectedListItemText)
    }
  })

  it("goes on in the next line with a title that is too long, and never cuts it", async () => {
    const title = "Move the checkout to the new payment service without losses for open carts"
    const lines = await texts(pickerRow(session({ title })))
    expect(lines).toEqual(["    Move the checkout to the new payment service", "    without losses for open carts", "    5m"])
    await rowLines(pickerRow(session({ title })), { selected: true, highlightedWidths: [50, 50, 0] })
    const wide = "日本語のとても長いタイトルがここにあります。日本語のとても長いタイトル"
    expect((await texts(pickerRow(session({ title: wide })))).slice(0, -1).map((line) => line.slice(4)).join("")).toBe(wide)
    // The feed is the only source of a title in a project that this terminal is not connected to.
    const typed = `${"keep ".repeat(60)}FINAL`
    const [line] = createAccountFeedLineReader().push(new TextEncoder().encode(encodeAccountFeedLine({ kind: "chat", project: "p", chat: feedChatOf(session({ title: typed })) }))).lines
    if (line?.kind !== "chat") throw new Error("no chat line")
    const { catalog: _connected, ...asleep } = pickerRow(session())
    expect((await texts({ ...asleep, chat: line.chat })).slice(0, -1).map((text) => text.slice(4)).join(" ")).toBe(typed)
  })

  it("names the chat in front in the accent colour and says so before its facts", async () => {
    const lines = await rowLines(pickerRow(session({ diffStats: changed })), { front: true })
    expect(lines.map(textOf)).toEqual(["    Session", "    current · +1 ~2 -3 · 5m"])
    expect(chunkOf(lines[0], "Session")).toMatchObject({ fg: theme.primary, attributes: BOLD })
    expect(chunkOf(lines[1], "current")?.fg).toEqual(theme.success)
  })

  it("keeps distinct muted diff colours until selection restores the full theme colours", async () => {
    const row = pickerRow(session({ diffStats: changed }))
    const colors = async (selected: boolean) => {
      const [first, facts] = await rowLines(row, { selected })
      expect(first?.[0]).toMatchObject({ text: selected ? "> " : "  ", fg: selected ? theme.primary : theme.textMuted })
      expect(chunkOf(facts, "5m")?.fg).toEqual(theme.textMuted)
      return ["+1", "~2", "-3"].map((text) => chunkOf(facts, text)?.fg)
    }
    expect(await colors(true)).toEqual([theme.success, theme.warning, theme.error])
    const quiet = await colors(false)
    const dominant = (tone: RGBA) => [tone.r, tone.g, tone.b].indexOf(Math.max(tone.r, tone.g, tone.b))
    for (const [index, bright] of [theme.success, theme.warning, theme.error].entries()) {
      const tone = quiet[index]
      if (!tone) throw new Error("missing diff colour")
      expect(contrastRatio(tone, theme.backgroundDrawer)).toBeGreaterThanOrEqual(TEXT_MINIMUM_CONTRAST)
      expect(contrastRatio(tone, theme.backgroundDrawer)).toBeLessThan(0.8 * contrastRatio(bright, theme.backgroundDrawer))
      expect(dominant(tone)).toBe(dominant(bright))
    }
    // This palette cannot take the full reduction without losing legibility.
    const dim = resolveTheme(synthwave, "light")
    const [, facts] = await rowLines(row, { theme: dim })
    const addition = chunkOf(facts, "+1")?.fg
    if (!addition) throw new Error("missing addition")
    expect(contrastRatio(addition, dim.backgroundDrawer)).toBeGreaterThanOrEqual(TEXT_MINIMUM_CONTRAST)
  })

  it("puts the facts beside the title over the whole width of a narrow terminal, while both fit", async () => {
    const row = pickerRow(session({ title: "Zone pick", diffStats: changed }), { projectName: "data" })
    expect(await texts(row, { width: 60, factsBeside: true })).toEqual([`    Zone pick${" ".repeat(27)}+1 ~2 -3  data   5m`])
    await rowLines(row, { selected: true, width: 60, factsBeside: true, highlightedWidths: [13] })
    const generated = pickerRow(session({ title: "Generated fixtures", diffStats: { added: 123456, modified: 24567, removed: 18000 } }))
    expect(await texts(generated, { width: 38, factsBeside: true, front: true })).toEqual(["    Generated fixtures", "    current · +123K ~25K -18K · 5m"])
    const long = "Fix the login redirect that loses the address"
    expect(await texts(pickerRow(session({ title: long, diffStats: changed }), { projectName: "data" }), { width: 60, factsBeside: true })).toEqual([`    ${long}`, "    +1 ~2 -3 · data · 5m"])
  })

  it("keeps the own part of a project's name when the line is too short for it", async () => {
    const { catalog: _connected, ...row } = pickerRow(session())
    const name = async (projectName: string) => (await texts({ ...row, projectName }, { width: 26 }))[1]
    expect(await name("storefront")).toBe("    storefront · 5m")
    // Two copies of one folder differ above it.
    expect(await name("…/flywheel-worktree-a/app")).toBe("    …/flywhe…rktree-a · 5m")
    expect(await name("…/flywheel-worktree-b/app")).toBe("    …/flywhe…rktree-b · 5m")
  })

  it.each([
    { lifecycleState: "inactive", isWorking: false, pinned: true, glyph: "★ ", color: theme.warning },
    { lifecycleState: "inactive", isWorking: false, pinned: false, glyph: "  ", color: theme.textMuted },
    { lifecycleState: "active", isWorking: false, pinned: true, glyph: "● ", color: theme.textMuted },
    { lifecycleState: "active", isWorking: true, pinned: true, glyph: "⠖ ", color: theme.success },
    { lifecycleState: "inactive", isWorking: true, pinned: true, glyph: "⠖ ", color: theme.success },
  ] as const)("styles the $glyph indicator for $lifecycleState, and uses the tab spinner when working=$isWorking", async ({ lifecycleState, isWorking, pinned, glyph, color }) => {
    const [first] = await rowLines(pickerRow(session({ lifecycleState }), { pinned }), { isWorking })
    expect(textOf(first)).toBe(`  ${glyph}Session`)
    expect(chunkOf(first, glyph)?.fg).toEqual(color)
    expect(chunkOf(first, glyph)?.attributes ?? 0).toBe(isWorking ? BOLD : 0)
  })

  // A chat that waits on the person carries the steady ? of a tab that waits
  // on a question, whether it is closed, open, or still marked working
  // (PI-INTERACTION-184).
  it.each([
    { lifecycleState: "inactive", isWorking: false },
    { lifecycleState: "active", isWorking: true },
  ] as const)("marks a waiting $lifecycleState chat, working=$isWorking, with the question mark in the warning colour", async ({ lifecycleState, isWorking }) => {
    const [first] = await rowLines(pickerRow(session({ lifecycleState })), { isWorking, mark: "question" })
    expect(textOf(first)).toBe("  ? Session")
    expect(chunkOf(first, "? ")?.fg).toEqual(theme.warning)
  })

  // A chat that stopped unread shows what it stopped with under its facts,
  // and an error stop carries the error mark (PI-INTERACTION-186).
  it.each([
    { mark: "stopped", ending: { kind: "completed" }, glyph: "✓ ", markTone: "info", detail: "All tests pass.", detailTone: "textMuted" },
    { mark: "failed", ending: { kind: "failed", failure: "api_overloaded" }, glyph: "! ", markTone: "error", detail: "The model provider is overloaded", detailTone: "error" },
  ] as const)("renders a $mark stop with its mark, the age of the stop, and what it stopped with", async ({ mark, ending, glyph, markTone, detail, detailTone }) => {
    const stopped = { sessionId: "session-1", ending, firstLine: "All tests pass.", stoppedAt: now - 2 * 3_600_000, stopKey: "entry-1" }
    const lines = await rowLines(pickerRow(session(), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped }), { mark })
    expect(lines.map(textOf)).toEqual([`  ${glyph}Session`, "    2h", `    ${detail}`])
    expect(chunkOf(lines[0], glyph)?.fg).toEqual(theme[markTone])
    expect(chunkOf(lines[2], detail)?.fg).toEqual(theme[detailTone])
  })

  // Unread messages mark a working chat beside its spinner, so the row
  // still says that its agent works (PI-INTERACTION-188).
  it.each([false, true])("marks unread messages of a working chat in the accent in one column beside its spinner, selected=%s", async (selected) => {
    const [first] = await rowLines(pickerRow(session({ lifecycleState: "active" })), { selected, isWorking: true, mark: "unread" })
    expect(textOf(first)).toBe(selected ? ">•⠖ Session" : " •⠖ Session")
    expect(chunkOf(first, "•")?.fg).toEqual(theme.accent)
  })

  it("asks for the second press of a delete, then says that it runs, on a row that keeps its height and stays legible", async () => {
    const stopped = { sessionId: "session-1", ending: { kind: "failed", failure: "api_overloaded" }, firstLine: "", stoppedAt: now - 60_000, stopKey: "entry-1" } as const
    const row = pickerRow(session({ title: "Move the checkout to the new payment service without losses" }), { group: "Needs you", lastActiveAt: stopped.stoppedAt, stopped })
    const confirming = await rowLines(row, { selected: true, mark: "failed", confirming: true, highlightedWidths: [50, 50, 50, 50] })
    expect(confirming.map(textOf)).toEqual(["Press ctrl+d again to delete Move the checkout to…", "", "    1m", "    The model provider is overloaded"])
    for (const chunk of confirming.flat()) expect(chunk.fg).toEqual(theme.background)
    expect(await texts(row, { mark: "failed", deleting: true })).toEqual(["  ! Deleting…", "", "    1m", "    The model provider is overloaded"])
  })

  it("starts a command row at the cursor, and cuts its words to the width", async () => {
    const [heading] = await rowLines({ kind: "new", id: "new", project, state: "asleep" }, { selected: true })
    expect(textOf(heading)).toMatch(/^> project  asleep +\+ New$/)
    expect(chunkOf(heading, "project")?.fg).toEqual(theme.selectedListItemText)
    expect(chunkOf(heading, "+ New")?.fg).toEqual(theme.primary)
    const removable = { kind: "new", id: "new", project, state: "asleep", remove: () => {} } as const
    const [narrow, state] = await rowLines(removable, { width: 26 })
    expect(textOf(narrow)).toMatch(/^  project +Remove  \+ New$/)
    expect(textOf(state)).toBe("  asleep")
    expect(chunkOf(narrow, "Remove")?.fg).toEqual(theme.textMuted)
    const colored = { ...removable, project: { ...project, colorSlot: 0 }, color: () => {} }
    for (const width of [24, 25]) {
      expect(await texts(colored, { width })).toEqual(await texts(removable, { width }))
    }
    const [compact] = await rowLines(colored, { width: 26 })
    expect(textOf(compact)).toBe("  project ◆ Remove  + New")
    expect(chunkOf(compact, "◆ ")?.fg).toEqual(chunkOf(compact, "project")?.fg)
    expect(await texts({ kind: "more", id: "more", project, count: 204 })).toEqual(["  View all 204"])
    const search = { kind: "search", id: "search", projects: [{ ...feedProject("data", []), colorSlot: 0 }, { ...feedProject("algodb", []), colorSlot: 1 }] } as const
    expect(await texts(search, { width: 30 })).toEqual(["  Search messages in data and…"])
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
    expect(await texts(repeated)).toEqual(["    Graph matcher", "    2h", "    ...the kafka consumer..."])
    await rowLines(found, { selected: true, highlightedWidths: [50, 0, 0, 0] })
    const lines = await rowLines(found)
    expect(lines.map(textOf)).toEqual(["    Graph matcher", "    2h", "    fix the kafka consumer lag", "    PR 5132 waits on review"])
    expect(chunkOf(lines[2], "kafka")).toMatchObject({ fg: theme.accent, attributes: BOLD })
    expect(chunkOf(lines[2], "fix the ")?.fg).toEqual(theme.textMuted)
    expect(chunkOf(lines[3], "PR 5132 waits on review")?.fg).toEqual(theme.textMuted)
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
      expect((await texts(row, { width: rowWidth, confirming: true }))[0]).toBe(expected)
    }
    const [confirming] = await rowLines(corrupt, { confirming: true })
    expect(textOf(confirming)).toContain("Press ctrl+d again to delete broken")
    expect(confirming?.every(chunk => chunk.fg?.equals(theme.background))).toBe(true)
  })
})
