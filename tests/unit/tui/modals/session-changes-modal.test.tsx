/** @jsxImportSource @opentui/solid */

import { expect, it } from "bun:test"
import type { SessionChangesModalControls } from "../../../../src/tui/modals/session-changes-modal-types.js"
import type { SessionChangesController, SessionChangesSnapshot } from "../../../../src/protocol/client/session/changes/session-changes.js"
import type { SessionChangeFile, SessionChangesResult } from "../../../../src/protocol/session/session-changes-protocol-types.js"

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
      <SessionChangesModal view={undefined} controls={controls} diffColors={() => "theme"} />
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

it("names a file relative to the directory the list states, and keeps a long path out of the status and buttons", async () => {
  const file: SessionChangeFile = {
    fileId: "file:canonical:long", path: "/sibling-worktree/src/deeply/nested/directory/structure/with/a/very/long/file-name-component.ts",
    change: "modified", editToken: { position: 1, eventId: "edit-1" }, review: { status: "unviewed" }, writers: [],
  }
  const data: SessionChangesResult = { status: "ready", cursor: "c", offset: 0, nextOffset: null, totalFiles: 1, revision: 1, unknownFileMutationGaps: 0, executionCwd: "/sibling-worktree", files: [file], excludedFileCount: 0 }
  const snapshot: SessionChangesSnapshot = { summary: { status: "ready", data: { snapshotPosition: 1, fileCount: 1, unknownFileMutationGaps: 0 } }, list: { status: "ready", data }, diffs: new Map(), undo: undefined, viewed: undefined }
  const never = () => new Promise<never>(() => {})
  const controller: SessionChangesController = {
    sessionId: "chat", snapshot, start: never, refresh: never, openReview: never, loadMoreFiles: never, setVisibleFiles: () => {}, continueDiff: () => {}, closeReview: () => {},
    canUndo: () => true, canConfirmUndo: () => false, undoUnavailableReason: () => undefined, canSetViewed: () => true, requestUndo: () => false, cancelUndo: () => {},
    confirmUndo: never, setViewed: never, onChange: () => () => {}, dispose: () => {},
  }
  const rendered = await testRender(() => <ThemeProvider mode="dark">
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <SessionChangesModal view={{ controller, snapshot: () => snapshot }} controls={{ ...controls, rows: () => [{ kind: "file", key: file.fileId, file }] }} diffColors={() => "theme"} />
    </box>
  </ThemeProvider>, { width: 80, height: 24 })
  try {
    await rendered.renderOnce()
    const header = rendered.captureCharFrame().split("\n").find((line) => line.includes("file-name-component.ts"))
    expect(header).toBeDefined()
    expect(header).toContain("> src/")
    expect(header).not.toContain("/sibling-worktree")
    for (const shown of ["modified", "[ ] Viewed", "Undo"]) expect(header).toContain(shown)
  } finally {
    rendered.renderer.destroy()
  }
})
