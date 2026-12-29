import { describe, expect, it } from "bun:test"
import { publishedCommands } from "../../../../helpers/command-catalog.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { ALPHA, focusedPrompts, handed, terminals, waitUntil } from "./_terminal-shell-fixtures.js"

const terminal = terminals()
const directory = temporaryDirectories()

describe("terminal shortcuts", () => {
  it("pins the active chat without disturbing its draft, and can unpin it in the drawer", async () => {
    const t = await terminal(undefined, handed, undefined, undefined, directory("terminal-session-"))
    await waitUntil(t, "alpha draft")
    t.mockInput.pressKey("p", { ctrl: true })
    await waitUntil(t, "Session pinned")
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha draft"])
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "ctrl+p unpin")
    expect(t.screen()).toContain("> ★ Alpha chat")
    t.mockInput.pressKey("p", { ctrl: true })
    await waitUntil(t, "ctrl+p pin")
    expect(t.screen()).toContain("Session unpinned")
    expect(t.screen()).toContain(">   Alpha chat")
  })

  it("opens Commands by submitting /help from the session", async () => {
    // Submitting a command writes the project's prompt history.
    const root = directory("terminal-help-")
    const t = await terminal(({ alpha }) => {
      alpha.queries.commandCatalog = () => ({ snapshotPosition: 0, revision: 1, builtInCommands: publishedCommands(), offCommands: [] })
    }, {
      ...handed,
      tabs: [{ project: ALPHA, sessionId: "same", title: "Alpha chat" }],
      places: [{ project: ALPHA, foreground: "same", scroll: {}, disclosure: {}, questionDrafts: {}, drafts: {} }],
    }, undefined, undefined, root)
    await t.mockInput.pasteBracketedText("/help")
    await t.settle()
    t.mockInput.pressEnter()
    await waitUntil(t, "Commands")
    await t.mockInput.typeText("restart")
    await waitUntil(t, "> /restart")
  })
})
