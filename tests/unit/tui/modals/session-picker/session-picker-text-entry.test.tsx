/** @jsxImportSource @opentui/solid */

import { testRender } from "../../../../helpers/tui-render.js"
import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import type { TextEditorPresentation } from "../../../../../src/tui/terminal/keymap/text-entry.js"
import type { SessionModalAction } from "../../../../../src/tui/hooks/overlays/modals/session/use-session-modal-types.js"
import { SESSION_ROW_KEYS } from "../../../../../src/tui/terminal/keymap/session-list-keys.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"
import type { DrawnSessionList, PickerRow, SessionPickerResult } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { createModal, pressCtrl, session } from "../../hooks/_session-modal-fixtures.js"

const presentation: TextEditorPresentation = {
  value: "alpha",
  cursor: 2,
  selection: null,
  preferredVisualColumn: null,
}

const EMPTY_RESULT: SessionPickerResult = { rows: [], totalMatches: 0, capped: false, effectiveHighlightQuery: "", searchingMessages: false }

/** Renders the picker list and returns its character frame. */
async function renderPickerFrame(field: { result: SessionPickerResult; filterQuery: string; inputPresentation: TextEditorPresentation; renaming?: boolean; actions?: readonly SessionModalAction[]; cursor?: number; rowWidth?: number; height?: number }): Promise<string> {
  const rowWidth = field.rowWidth ?? 90
  const height = field.height ?? 10
  const [{ SessionPickerList }, { ThemeProvider, useTheme }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-picker-list.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])

  function Picker() {
    const { theme } = useTheme()
    return <SessionPickerList
      {...field}
      cursor={field.cursor ?? 0}
      navigationRevision={0}
      actions={field.actions ?? []}
      theme={theme}
      height={height}
      rowWidth={rowWidth}
      now={0}
      inputPlaceholder="Search"
      renaming={field.renaming ?? false}
      renamePresentation={() => presentation}
      onRowClick={() => {}}
      onClose={() => {}}
    />
  }

  const rendered = await testRender(
    () => <ThemeProvider mode="dark"><TickPoolProvider><box width={rowWidth} flexDirection="column"><Picker /></box></TickPoolProvider></ThemeProvider>,
    { width: rowWidth, height },
  )

  try {
    await rendered.flush()
    return rendered.captureCharFrame()
  } finally {
    rendered.renderer.destroy()
  }
}

/** The list in its column, and the lines that it takes. */
async function columnFrame(field: { result: SessionPickerResult; filterQuery: string; inputPresentation: TextEditorPresentation; actions: readonly SessionModalAction[]; cursor?: number }, place: { readonly width: number; readonly height: number; readonly above: boolean }): Promise<{ readonly frame: string; readonly rows: number }> {
  const { width, height, above } = place
  const [{ SessionListColumn, rowsAboveChat }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-list-column.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  const list: DrawnSessionList = {
    newSession: () => undefined, sessionModalResult: () => field.result, modalCursor: () => field.cursor ?? 0, modalNavigationRevision: () => 0, sessionModalActions: () => field.actions,
    frontRow: () => undefined, tabRows: () => new Set(), pickerNow: () => 0, modalConfirmDelete: () => undefined, deletingRows: () => new Set(), filterQuery: () => field.filterQuery,
    inputPresentation: () => field.inputPresentation, renameState: () => undefined, renamePresentation: () => presentation, selectModalItem: () => {}, activateRow: () => {}, closeSessionsModal: () => {},
  }
  const rows = above ? rowsAboveChat(list, width, height) : height
  const rendered = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
    <SessionListColumn list={list} width={width} height={rows} />
  </TickPoolProvider></ThemeProvider>, { width, height: rows })
  try {
    await rendered.flush()
    return { frame: rendered.captureCharFrame(), rows }
  } finally {
    rendered.renderer.destroy()
  }
}

describe("session picker text entry", () => {
  it("shows both rename fields and wraps whole hints in a narrow list", async () => {
    // A narrow list wraps the rename keys whole (PI-INTERACTION-190).
    const narrowRename = (await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "", inputPresentation: presentation, renaming: true, rowWidth: 40, height: 16 })).split("\n").map((line) => line.trim())
    expect(narrowRename[0]).toStartWith("Title")
    expect(narrowRename.slice(1, 5)).toEqual(["alpha", "Terminal tab title (up to 14", "characters)", "alpha"])
    expect(narrowRename).toContain("tab switch field · enter rename")
    expect(narrowRename).toContain("esc cancel")
  })

  it("types navigation keys into search and clears the query with ctrl+u without marking the matching chat", async () => {
    await createRoot(async (dispose) => {
      try {
        const { hook, modals, appService } = createModal({ sessions: [session({ id: "alpha", title: "jkhl notes" })] })
        hook.openSessionsModal()
        for (const name of ["j", "k", "h", "l"]) modals.input({ name, raw: name, sequence: name })
        expect(hook.filterQuery()).toBe("jkhl")
        const frame = await renderPickerFrame({ result: hook.sessionModalResult(), filterQuery: hook.filterQuery(), inputPresentation: hook.inputPresentation() })
        expect(frame.split("\n")[0]).toContain("jkhl")
        pressCtrl(modals, "u")
        expect(hook.filterQuery()).toBe("")
        expect(appService.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "chat.mark_unread" }))
      } finally {
        dispose()
      }
    })
  })

  // An active chat that can resume offers every row action, so its footer
  // is the longest one the list shows. A closed chat offers fewer.
  function activeChatField(sessionCount = 1, active = true) {
    return createRoot((dispose) => {
      const sessions = Array.from({ length: sessionCount }, (_, index) => session({ id: `chat-${index}`, title: `Chat ${index}`, ...active ? { lifecycleState: "active", admittedActions: ["chat.resume", "session.delete"] } : {} }))
      const { hook } = createModal({ sessions })
      hook.openSessionsModal()
      hook.handleSessionFilter("chat")
      const typed = { cursor: hook.modalCursor(), result: hook.sessionModalResult(), filterQuery: hook.filterQuery(), inputPresentation: hook.inputPresentation(), actions: hook.sessionModalActions() }
      dispose()
      return typed
    })
  }

  const SHORT_HINTS = ["enter open", "ctrl+e rename", "ctrl+t unread", "ctrl+y copy id", "ctrl+r resume", "ctrl+x close session", "ctrl+p pin", "ctrl+d delete", "esc close"]

  it("shows the query and only the close key when nothing matches", async () => {
    const frame = await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "zebra", inputPresentation: { ...presentation, value: "zebra" } })
    expect(frame).toContain('No sessions match "zebra"')
    expect(frame.trimEnd().split("\n").at(-1)).toBe("  esc close")
    const query = "界".repeat(20)
    const narrow = await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: query, inputPresentation: { ...presentation, value: query }, rowWidth: 38, height: 16 })
    expect(narrow.split("\n")[2]?.trim()).toBe('No sessions match "界界界界界界界…"')
    expect(narrow.trimEnd().split("\n").at(-1)).toBe("  esc close")
  })

  it.each([
    { width: 149, visible: 8, footer: [SHORT_HINTS.join(" · ")] },
    { width: 71, visible: 7, footer: ["enter open · ctrl+e rename · ctrl+t unread · ctrl+y copy id", "ctrl+r resume · ctrl+x close session · ctrl+p pin · ctrl+d delete", "esc close"] },
    { width: 44, visible: 5, footer: ["enter open · ctrl+e rename", "ctrl+t unread · ctrl+y copy id", "ctrl+r resume · ctrl+x close session", "ctrl+p pin · ctrl+d delete · esc close"] },
  ])("reserves room for all footer actions at $width columns", async ({ width, footer, visible }) => {
    const lines = (await renderPickerFrame({ ...activeChatField(20), rowWidth: width, height: 14 })).trimEnd().split("\n").map((line) => line.trim())
    expect(lines.filter((line) => /Chat \d+/.test(line))).toHaveLength(visible)
    expect(lines.slice(-footer.length)).toEqual([...footer])
  })

  it("keeps the back and close hints visible with all chat actions in a project", async () => {
    const field = activeChatField()
    const projectView = { name: "data", count: 1, backArrow: "left" as const, backToProjects() {} }
    const { frame } = await columnFrame({ ...field, filterQuery: "", result: { ...field.result, projectView } }, { width: 46, height: 24, above: true })
    expect(frame).toContain("← back to projects")
    expect(frame).toContain("esc close")
  })

  // A row with fewer actions keeps the footer height, so the list does not
  // resize as the cursor moves between rows.
  it("keeps the list height when the selected row offers fewer actions", async () => {
    const fewer = activeChatField(20, false)
    expect(fewer.actions.map((action) => action.label)).not.toContain("resume")
    const lines = (await renderPickerFrame({ ...fewer, rowWidth: 40, height: 14 })).split("\n")
    expect(lines.filter((line) => /Chat \d+/.test(line))).toHaveLength(5)
  })

  // A project's own rows name what Enter does there, each hint whole.
  it.each([165, 80, 40])("names the keys of a project's rows at %i columns, in the height of any other footer", async (rowWidth) => {
    const project = feedProject("data", [])
    const chats = Array.from({ length: 20 }, (_, index): PickerRow => ({ kind: "session", id: `c${index}`, chat: feedChat(`Chat ${index}`), project, group: "Recent", lastActiveAt: 0 }))
    const footer = async (row: PickerRow, actions: readonly SessionModalAction[] = []) => {
      const lines = (await renderPickerFrame({ result: { ...EMPTY_RESULT, rows: [row, ...chats] }, filterQuery: "", inputPresentation: presentation, actions, rowWidth, height: 14 })).trimEnd().split("\n")
      const last = lines.findLastIndex((line) => line.includes("Chat"))
      return { rows: lines.filter((line) => line.includes("Chat ")).length, hints: lines.slice(last + 1).map((line) => line.trim()).filter(Boolean).join(" · ") }
    }
    const color = { ...SESSION_ROW_KEYS.projectColor, onTrigger: () => {} }
    const remove = { ...SESSION_ROW_KEYS.removeProject, onTrigger: () => {} }
    const [chat, fresh, more, search] = await Promise.all([footer(chats[0]!), footer({ kind: "new", id: "new", project }, [color, remove]), footer({ kind: "more", id: "more", project, count: 3 }), footer({ kind: "search", id: "search", projects: [project] })])
    expect(fresh.hints).toBe("enter start a session · ctrl+k color · ctrl+d remove project · esc close")
    expect(more.hints).toBe("enter view all · esc close")
    expect(search.hints).toBe("enter search more projects · esc close")
    // The row above the chats takes one of the lines.
    expect([fresh.rows, more.rows, search.rows]).toEqual([chat.rows, chat.rows, chat.rows].map((rows) => rows - 1))
  })

  // Beside a chat the list takes the whole height. Above one it takes the
  // lines that its footer needs before the chat takes the rest.
  it.each([
    { where: "above a chat at 44x20", width: 44, height: 20, above: true },
    { where: "above a chat at 80x24", width: 80, height: 24, above: true },
    { where: "beside a chat at 120x40", width: 50, height: 40, above: false },
  ])("keeps the whole list and every footer hint inside its column $where", async ({ width, height, above }) => {
    const { frame, rows } = await columnFrame(activeChatField(20), { width, height, above })
    for (const hint of SHORT_HINTS) expect(frame).toContain(hint)
    expect(frame).toMatch(/> . Chat \d/)
    expect(rows).toBeLessThanOrEqual(above ? height - 6 : height)
  })

  it.each([[80, 24, true], [50, 32, false]] as const)("keeps the list inside its column at %ix%i when only the row that searches more projects is left, or a search runs", async (width, height, above) => {
    const project = feedProject("data", [])
    const note = (text: string): PickerRow => ({ kind: "note", id: text, text, failed: false })
    const states: readonly { readonly rows: readonly PickerRow[]; readonly shows: readonly string[] }[] = [
      { rows: [{ kind: "search", id: "search", projects: [project] }], shows: ['No sessions match "kafka"', ">   Search messages in data too", "enter search more projects · esc close"] },
      { rows: [note("Searching messages…")], shows: ["Searching messages…", "esc close"] },
    ]
    for (const { rows, shows } of states) {
      const field = { result: { ...EMPTY_RESULT, rows, searchingMessages: rows[0]?.kind === "note" }, filterQuery: "kafka", inputPresentation: presentation, actions: [], cursor: rows.length - 1 }
      const { frame } = await columnFrame(field, { width, height, above })
      const lines = frame.split("\n").map((line) => line.trim())
      for (const text of shows) expect(lines.filter((line) => line === text)).toEqual([text])
    }
  })
})
