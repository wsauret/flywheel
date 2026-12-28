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
  it("shows both rename fields and wraps whole hints in a narrow list", async () => {
    // A narrow list wraps the rename keys whole (PI-INTERACTION-190).
    const narrowRename = (await renderPickerFrame({ result: EMPTY_RESULT, filterQuery: "", inputPresentation: presentation, renaming: true, rowWidth: 40, height: 16 })).split("\n").map((line) => line.trim())
    expect(narrowRename.join("\n")).toContain("Tab title (14 characters)")
    expect(narrowRename.join("\n")).toContain("Description")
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
      const typed = { result: hook.sessionModalResult(), filterQuery: hook.filterQuery(), inputPresentation: hook.inputPresentation(), actions: hook.sessionModalActions() }
      dispose()
      return typed
    })
  }

  const FULL_HINTS = ["ctrl+d delete", "ctrl+e rename", "ctrl+y copy session id", "ctrl+r resume", "ctrl+t mark unread", "ctrl+x close session", "enter open", "esc close"]
  const SHORT_HINTS = ["ctrl+d delete", "ctrl+e rename", "ctrl+y copy id", "ctrl+r resume", "ctrl+t unread", "ctrl+x close session", "enter open", "esc close"]

  // Each footer line wider than this list would be cut by the frame.
  it.each([
    { width: 142, visible: 10, footer: [FULL_HINTS.join(" · ")] },
    { width: 130, visible: 10, footer: [SHORT_HINTS.join(" · ")] },
    { width: 67, visible: 9, footer: ["ctrl+d delete · ctrl+e rename · ctrl+y copy id · ctrl+r resume", "ctrl+t unread · ctrl+x close session · enter open · esc close"] },
    { width: 40, visible: 7, footer: ["ctrl+d delete · ctrl+e rename", "ctrl+y copy id · ctrl+r resume", "ctrl+t unread · ctrl+x close session", "enter open · esc close"] },
  ])("reserves room for all footer actions at $width columns", async ({ width, footer, visible }) => {
    const lines = (await renderPickerFrame({ ...activeChatField(20), rowWidth: width, height: 14 })).trimEnd().split("\n").map((line) => line.trim())
    expect(lines.filter((line) => /Chat \d+/.test(line))).toHaveLength(visible)
    expect(lines.slice(-footer.length)).toEqual([...footer])
  })

  // A row with fewer actions keeps the footer height, so the list does not
  // resize as the cursor moves between rows.
  it("keeps the list height when the selected row offers fewer actions", async () => {
    const fewer = activeChatField(20, false)
    expect(fewer.actions.map((action) => action.label)).not.toContain("resume")
    const lines = (await renderPickerFrame({ ...fewer, rowWidth: 40, height: 14 })).split("\n")
    expect(lines.filter((line) => /Chat \d+/.test(line))).toHaveLength(7)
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
        onOpenFromPreview={() => {}}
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

})
