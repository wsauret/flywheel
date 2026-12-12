/** @jsxImportSource @opentui/solid */

import { testRender } from "../../../../helpers/tui-render.js"
import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import type { TextEditorPresentation } from "../../../../../src/tui/terminal/keymap/text-entry.js"
import type { SessionModalAction } from "../../../../../src/tui/hooks/overlays/modals/session/use-session-modal-types.js"
import type { SessionPickerResult } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { createModal, pressCtrl, session } from "../../hooks/_session-modal-fixtures.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"

const presentation: TextEditorPresentation = {
  value: "alpha",
  cursor: 2,
  selection: null,
  preferredVisualColumn: null,
}

const EMPTY_RESULT: SessionPickerResult = { rows: [], totalMatches: 0, capped: false, effectiveHighlightQuery: "", timeAgoWidth: 0, searchingMessages: false }

/** Renders the picker list and returns its character frame. */
async function renderPickerFrame(field: { result: SessionPickerResult; filterQuery: string; inputPresentation: TextEditorPresentation; renaming?: boolean; actions?: readonly SessionModalAction[]; rowWidth?: number; height?: number }): Promise<string> {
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
      cursor={0}
      navigationRevision={0}
      actions={field.actions ?? []}
      theme={theme}
      height={height}
      rowWidth={rowWidth}
      statusView={() => undefined}
      chatMark={() => undefined}
      now={0}
      inputPlaceholder="Search"
      renaming={field.renaming ?? false}
      renamePresentation={() => presentation}
      onRowClick={() => {}}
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

describe("session picker text entry", () => {
  it("renders the caller-owned field presentation without a native input buffer", async () => {
    const frame = await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "alpha", inputPresentation: presentation })
    expect(frame).toContain("alpha")
    const renameFrame = await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "", inputPresentation: presentation, renaming: true })
    expect(renameFrame).toContain("Tab title (14 characters)")
    expect(renameFrame).toContain("Description")
    // A narrow list wraps the rename keys whole (PI-INTERACTION-190).
    const narrowRename = (await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "", inputPresentation: presentation, renaming: true, rowWidth: 40, height: 16 })).split("\n").map((line) => line.trim())
    expect(narrowRename).toContain("tab switch field · enter rename")
    expect(narrowRename).toContain("esc cancel")
  })

  it("types every printable letter, j and k included, into the search field", async () => {
    const field = createRoot((dispose) => {
      const { hook, modals } = createModal({ sessions: [session({ id: "alpha", title: "Alpha" })] })
      hook.openSessionsModal()
      for (const name of ["j", "k", "h", "l"]) modals.input({ name, raw: name, sequence: name })
      const typed = { result: hook.sessionModalResult(), filterQuery: hook.filterQuery(), inputPresentation: hook.inputPresentation() }
      dispose()
      return typed
    })
    const frame = await renderPickerFrame(field)
    expect(frame).toContain("jkhl")
  })

  // An active chat that can resume offers every row action, so its footer
  // is the longest one the list shows. A closed chat offers fewer.
  function activeChatField(sessionCount = 1, active = true) {
    return createRoot((dispose) => {
      const sessions = Array.from({ length: sessionCount }, (_, index) => session({ id: `chat-${index}`, title: `Chat ${index}`, ...active ? { lifecycleState: "active", admittedActions: ["chat.resume", "session.delete"] } : {} }))
      const { hook } = createModal({ sessions })
      hook.openSessionsModal()
      hook.handleSessionFilter("chat")
      const typed = { result: hook.sessionModalResult(), filterQuery: hook.filterQuery(), inputPresentation: hook.inputPresentation(), actions: hook.sessionModalActions() }
      dispose()
      return typed
    })
  }

  const FULL_HINTS = ["ctrl+d delete", "ctrl+e rename", "ctrl+y copy session ID", "ctrl+r resume", "ctrl+t mark unread", "ctrl+x close chat", "enter open", "esc close"]
  const SHORT_HINTS = ["ctrl+d delete", "ctrl+e rename", "ctrl+y copy ID", "ctrl+r resume", "ctrl+t unread", "ctrl+x close chat", "enter open", "esc close"]

  // Each footer line wider than this list would be cut by the frame.
  it.each([
    { width: 140, footer: [FULL_HINTS.join(" · ")] },
    { width: 130, footer: [SHORT_HINTS.join(" · ")] },
    { width: 67, footer: ["ctrl+d delete · ctrl+e rename · ctrl+y copy ID · ctrl+r resume", "ctrl+t unread · ctrl+x close chat · enter open · esc close"] },
    { width: 40, footer: ["ctrl+d delete · ctrl+e rename", "ctrl+y copy ID · ctrl+r resume", "ctrl+t unread · ctrl+x close chat", "enter open · esc close"] },
  ])("shows every row action and the list keys whole in a $width column footer", async ({ width, footer }) => {
    const lines = (await renderPickerFrame({ ...activeChatField(), rowWidth: width })).split("\n").map((line) => line.trim())
    expect(lines.filter((line) => line.includes("ctrl+") || line.includes("esc close"))).toEqual([...footer])
  })

  it("shrinks the list by the footer lines so the footer stays inside the pane", async () => {
    const listAndLastLine = async (width: number) => {
      const lines = (await renderPickerFrame({ ...activeChatField(20), rowWidth: width, height: 14 })).split("\n").map((line) => line.trim())
      return { list: lines.filter((line) => /Chat \d+/.test(line)).length, last: lines.findLast((line) => line !== "") }
    }
    const oneLine = await listAndLastLine(140)
    const fourLines = await listAndLastLine(40)
    expect(oneLine).toEqual({ list: 10, last: FULL_HINTS.join(" · ") })
    expect(fourLines).toEqual({ list: 7, last: "enter open · esc close" })
  })

  // A row with fewer actions keeps the footer height, so the list does not
  // resize as the cursor moves between rows.
  it("keeps the list height when the selected row offers fewer actions", async () => {
    const listLines = async (field: ReturnType<typeof activeChatField>) =>
      (await renderPickerFrame({ ...field, rowWidth: 40, height: 14 })).split("\n").filter((line) => /Chat \d+/.test(line)).length
    const full = activeChatField(20)
    const fewer = activeChatField(20, false)
    expect(fewer.actions.length).toBeLessThan(full.actions.length)
    expect(await listLines(fewer)).toBe(await listLines(full))
  })

  // Stacked below 120 columns, the list pane takes the lines its footer
  // needs before the preview takes the rest, so the modal stays inside the
  // terminal.
  it.each([[44, 20], [80, 24], [160, 40]])("keeps the whole Sessions modal, its panes, and every footer hint inside a %ix%i terminal", async (width, height) => {
    const [{ SessionModal }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
      import("../../../../../src/tui/modals/session-picker/session-modal.js"),
      import("../../../../../src/tui/context/theme.js"),
      import("../../../../../src/tui/context/tick-pool-context.js"),
    ])
    const field = activeChatField(20)
    const lanes = fakeLanes()
    const rendered = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <SessionModal
        {...field}
        cursor={0}
        navigationRevision={0}
        appService={{ query: () => new Promise<never>(() => {}), onLane: lanes.onLane }}
        onClose={() => {}}
        onRowClick={() => {}}
        inputPlaceholder="Search"
        renaming={false}
        renamePresentation={() => presentation}
        statusView={() => undefined}
        chatMark={() => undefined}
        now={0}
      />
    </TickPoolProvider></ThemeProvider>, { width, height })
    try {
      await rendered.flush()
      const frame = rendered.captureCharFrame()
      const lines = frame.trimEnd().split("\n").map((line) => line.trim())
      for (const hint of SHORT_HINTS) expect(frame).toContain(hint)
      expect(lines.at(-1)).toMatch(/^╰─+╯$/)
      // The panes stay inside the frame's side padding, and the frame keeps
      // one blank line above its bottom border, never two.
      expect(frame).not.toContain("││")
      expect(lines.at(-3)).not.toMatch(/^│ *│$/)
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("deletes to the line start with ctrl+u in the search field and marks no chat", () => {
    createRoot((dispose) => {
      const { hook, modals, appService } = createModal({ sessions: [session({ id: "alpha", title: "Alpha" })] })
      hook.openSessionsModal()
      for (const name of ["a", "l", "p"]) modals.input({ name, raw: name, sequence: name })
      expect(hook.filterQuery()).toBe("alp")
      pressCtrl(modals, "u")
      expect(hook.filterQuery()).toBe("")
      expect(appService.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "chat.mark_unread" }))
      dispose()
    })
  })
})
