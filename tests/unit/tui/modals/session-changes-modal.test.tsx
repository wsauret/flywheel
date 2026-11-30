/** @jsxImportSource @opentui/solid */

import { expect, it } from "bun:test"
import type { SessionChangesModalControls } from "../../../../src/tui/modals/session-changes-modal-types.js"

const [{ testRender }, { ThemeProvider }, { SessionChangesModal }] = await Promise.all([
  import("@opentui/solid"),
  import("../../../../src/tui/context/theme.js"),
  import("../../../../src/tui/modals/session-changes-modal.js"),
])

const controls: SessionChangesModalControls = {
  rows: () => [], cursor: () => 0, setCursor: () => {}, isExpanded: () => false, toggleExpanded: () => {}, toggleViewed: () => {},
  requestUndo: () => {}, confirmUndo: () => {}, cancelUndo: () => {}, registerHeader: () => () => {}, registerSection: () => () => {},
  attachScroll: () => {}, close: () => {},
}

it.each([[40, 24], [80, 24]])("keeps every key whole and the frame on a %sx%s screen (PI-INTERACTION-192)", async (width, height) => {
  const rendered = await testRender(() => <ThemeProvider mode="dark">
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <SessionChangesModal view={undefined} controls={controls} projectRoot="/work" diffColors={() => "theme"} />
    </box>
  </ThemeProvider>, { width, height })
  try {
    await rendered.renderOnce()
    const frame = rendered.captureCharFrame()
    for (const shown of ["Up/Down file", "Enter expand", "v Viewed", "u Undo", "PgUp/PgDn scroll", "Esc close", "╭", "╰"]) expect(frame).toContain(shown)
  } finally {
    rendered.renderer.destroy()
  }
})
