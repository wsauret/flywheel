import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("background-sheet-interaction-fixture.ts", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  format: "esm",
  plugins: [{
    name: "background-sheet-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /[\\/]client-context\.ts$/ }, () => ({
        contents: "export function useClient() { return Reflect.get(globalThis, '__flywheelBackgroundSheetTestClient') }",
        loader: "js",
      }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (!javascript) throw new Error("Background sheet fixture build produced no JavaScript")
const { mountBackgroundSheet }: typeof import("./background-sheet-interaction-fixture.js") = await importBuiltModule(javascript)

const ROWS: readonly BackgroundWorkRow[] = [
  { id: "toolu_server", kind: "command", title: "bun run dev", startedAtMs: 100, cardToolUseId: "toolu_server", status: "running", stop: { sessionId: "chat", toolUseId: "toolu_server" }, watch: true },
  { id: "reviewer", kind: "subagent", title: "Reviewer", startedAtMs: 200, cardToolUseId: "toolu_reviewer", target: { kind: "session", sessionId: "reviewer" }, status: "running", stop: { sessionId: "chat", toolUseId: "toolu_reviewer" } },
  { id: "toolu_test", kind: "command", title: "bun test", startedAtMs: 300, cardToolUseId: "toolu_test", status: "failed", exitCode: 2, durationMs: 1_500 },
]

test("lists running work whose card is outside the loaded window, and a tap lands on the card through openAround", async () => {
  const mounted = await mountBackgroundSheet(ROWS)
  try {
    await mounted.ready()
    assert.deepEqual(mounted.queriesBeforeMount(), [{ type: "sessionBackgroundWork", sessionId: "chat" }])
    assert.deepEqual(mounted.queriesSinceMount(), [])
    assert.match(mounted.text(), /bun run dev/)
    assert.match(mounted.text(), /Running · watch/)
    assert.match(mounted.text(), /Reviewer/)
    assert.doesNotMatch(mounted.text(), /bun test/)

    mounted.tap("bun run dev")
    await mounted.ready()
    assert.equal(mounted.closed(), 1)
    assert.deepEqual(mounted.landings(), [["chat", "toolu_server"]])
    assert.deepEqual(mounted.marked(), ["block-toolu_server"])
  } finally {
    mounted.dispose()
  }
})

test("a child opens from its Open control and from Enter, with the chat as the place Back returns to", async () => {
  const mounted = await mountBackgroundSheet(ROWS)
  try {
    await mounted.ready()
    const row = mounted.row("Reviewer")
    const open = mounted.elements().find(node => node.tag === "button" && node.parent === row && node.properties.class === "tool-action")
    assert.ok(open)
    open.focus()
    const wrapper = row.parent
    assert.ok(wrapper)
    // Row patches change the held rows in place, with no read.
    mounted.patch({ kind: "background.row.updated", row: { id: "new-parent", kind: "subagent", title: "New parent", startedAtMs: 50, cardToolUseId: "new-parent", status: "running" } })
    mounted.patch({ kind: "background.row.updated", row: { ...ROWS[1]!, parentRowId: "new-parent", title: "Current reviewer", status: "waiting_on_parent", target: { kind: "session", sessionId: "current-destination" } } })
    await mounted.ready()
    assert.deepEqual(mounted.queriesSinceMount(), [])
    assert.equal(mounted.row("Current reviewer"), row)
    assert.ok(mounted.elements().includes(open))
    assert.equal(open.ownerDocument.activeElement, open)
    assert.deepEqual(wrapper.properties.style, { "--background-depth": 1 })
    const ordered = mounted.elements().filter(node => node.properties.class === "background-row")
    // A nested row follows the row that started it.
    assert.equal(ordered[0], mounted.row("New parent").parent)
    assert.equal(ordered[1], wrapper)
    assert.match(mounted.text(), /Waiting/)
    mounted.click("Open", "Current reviewer")
    mounted.enter("Current reviewer")
    const link = { label: "Current reviewer", parentSessionId: "chat" }
    assert.deepEqual(mounted.selected(), [["current-destination", link], ["current-destination", link]])
    assert.deepEqual(mounted.landings(), [])
  } finally {
    mounted.dispose()
  }
})

test("a running child's row follows the model that serves it, fast included, in the same row", async () => {
  const mounted = await mountBackgroundSheet([{ ...ROWS[1]!, model: "launch-model", effort: "low", roleSessionId: "reviewer" }])
  try {
    await mounted.ready()
    const row = mounted.row("Reviewer")
    assert.match(mounted.text(), /Running · launch-model · low/)
    mounted.serve("reviewer", { model: "gpt-6", effort: "high", speed: "fast", runsFast: true })
    assert.match(mounted.text(), /Running · gpt-6 · high fast/)
    assert.equal(mounted.row("Reviewer"), row)
  } finally {
    mounted.dispose()
  }
})

test("a workflow delegates its typed card target to its module, while an agent command opens the actual member session", async () => {
  const mounted = await mountBackgroundSheet([
    { id: "workflow", kind: "workflow", title: "Implement", startedAtMs: 100, cardToolUseId: "toolu_workflow", target: { kind: "workflow", workflowId: "workflow" }, status: "running", stop: { sessionId: "chat", toolUseId: "toolu_workflow" } },
    { id: "toolu_agent_server", kind: "command", title: "agent server", startedAtMs: 200, cardToolUseId: "toolu_workflow", parentRowId: "member", target: { kind: "session", sessionId: "member" }, status: "running" },
  ])
  try {
    await mounted.ready()
    mounted.click("Open", "Implement")
    mounted.tap("agent server")
    const link = { label: "agent server", parentSessionId: "chat" }
    assert.deepEqual(mounted.selected(), [["member", link]])
    assert.deepEqual(mounted.openedTargets(), [{ kind: "workflow", workflowId: "workflow" }])
    assert.deepEqual(mounted.landings(), [])
  } finally {
    mounted.dispose()
  }
})

test("running commands disclose live output independently without opening or stopping work", async () => {
  const first = ROWS[0]!
  const second = { ...first, id: "other", title: "Build", target: { kind: "session", sessionId: "member" } } as const
  const mounted = await mountBackgroundSheet([first, second])
  try {
    mounted.stream(first.id, "first line")
    mounted.stream(second.id, "second line")
    assert.doesNotMatch(mounted.text(), /first line|second line/)
    const row = mounted.row(first.title)
    const toggle = mounted.elements().find(node => node.tag === "button" && node.parent === row && node.properties["aria-expanded"] === false)
    assert.ok(toggle)
    toggle.focus()
    const onKeyDown = row.properties.onKeyDown
    assert.ok(typeof onKeyDown === "function")
    for (const key of [" ", "Enter"]) {
      onKeyDown({ key, target: toggle, currentTarget: row, preventDefault() { assert.fail("Row consumed the output button's key") } })
    }
    mounted.click("Output", first.title)
    assert.match(mounted.text(), /first line/)
    assert.doesNotMatch(mounted.text(), /second line/)
    const output = mounted.elements().find(node => node.tag === "pre")
    assert.ok(output)
    mounted.patch({ kind: "background.row.updated", row: { ...first, title: "Server" } })
    mounted.stream(first.id, "updated line")
    assert.equal(mounted.row("Server"), row)
    assert.ok(mounted.elements().includes(output))
    assert.equal(toggle.ownerDocument.activeElement, toggle)
    assert.equal(toggle.properties["aria-expanded"], true)
    mounted.click("Output", "Build")
    assert.match(mounted.text(), /updated line/)
    assert.match(mounted.text(), /second line/)
    mounted.click("Hide", "Server")
    assert.doesNotMatch(mounted.text(), /updated line/)
    assert.match(mounted.text(), /second line/)
    mounted.click("All")
    mounted.patch({ kind: "background.row.updated", row: { ...second, status: "completed" } })
    assert.doesNotMatch(mounted.text(), /second line/)
    assert.throws(() => mounted.click("Output", "Build"), /Missing button/)
    assert.throws(() => mounted.click("Hide", "Build"), /Missing button/)
    assert.equal(mounted.closed(), 0)
    assert.deepEqual(mounted.selected(), [])
    assert.deepEqual(mounted.landings(), [])
    assert.throws(() => mounted.settleConfirmation(true), /No pending confirmation/)
  } finally {
    mounted.dispose()
  }
})

test("Cancel asks first, then ends the row's launching call", async () => {
  const mounted = await mountBackgroundSheet(ROWS)
  try {
    await mounted.ready()
    // A person stops a command but cancels a child.
    assert.throws(() => mounted.click("Stop", "Reviewer"))
    mounted.click("Stop", "bun run dev")
    mounted.settleConfirmation(false)
    await mounted.ready()
    mounted.click("Cancel", "Reviewer")
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [])
    mounted.settleConfirmation(true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "background.terminate", sessionId: "chat", toolUseId: "toolu_reviewer" }])
  } finally {
    mounted.dispose()
  }
})

test("the rows of the chat that was shown stay through a change of chat, act on nothing, and give way in place", async () => {
  const mounted = await mountBackgroundSheet(ROWS)
  try {
    await mounted.ready()
    mounted.stream("toolu_server", "first line")
    mounted.click("Output", "bun run dev")
    const row = mounted.row("bun run dev")
    const body = mounted.elements().find(node => String(node.properties.class).includes("sheet-body"))
    assert.ok(body)
    mounted.show("next")
    assert.equal(mounted.row("bun run dev"), row)
    assert.match(mounted.text(), /first line/)
    assert.match(mounted.text(), /Updating…/)
    // A press on a row of the chat that was left reaches neither chat.
    mounted.tap("bun run dev")
    mounted.click("Open", "Reviewer")
    mounted.enter("Reviewer")
    mounted.click("Cancel", "Reviewer")
    mounted.click("Stop", "bun run dev")
    await mounted.ready()
    assert.deepEqual([mounted.landings(), mounted.selected(), mounted.mutations(), mounted.closed()], [[], [], [], 0])
    assert.throws(() => mounted.settleConfirmation(true), /No pending confirmation/)
    // The second change drops the first chat's answer.
    mounted.show("last")
    mounted.answer("next", [{ ...ROWS[0]!, id: "other", title: "next server" }])
    assert.equal(mounted.row("bun run dev"), row)
    mounted.answer("last", [ROWS[0]!, { ...ROWS[0]!, id: "tail", title: "last server" }])
    assert.equal(mounted.row("bun run dev"), row, "an equal row keeps its nodes")
    assert.ok(mounted.row("last server"))
    assert.throws(() => mounted.row("Reviewer"), /Missing row/)
    assert.doesNotMatch(mounted.text(), /Updating…/)
    mounted.tap("last server")
    assert.deepEqual(mounted.landings(), [["last", "toolu_server"]])
    // A failed reread keeps the rows; a failure for another chat does not.
    mounted.fail("last", "The index is locked")
    assert.equal(mounted.row("bun run dev"), row)
    assert.match(mounted.text(), /Not updated: The index is locked/)
    mounted.show("broken")
    mounted.fail("broken", "The index is locked")
    assert.throws(() => mounted.row("bun run dev"), /Missing row/)
    assert.match(mounted.text(), /Could not read the background work: The index is locked/)
    mounted.click("Retry")
    assert.deepEqual(mounted.rereads(), ["broken"])
    mounted.show(undefined)
    assert.match(mounted.text(), /Select a session to see its background work/)
  } finally {
    mounted.dispose()
  }
})
test("the sheet remembers All with finished outcomes, then Agents with only active agents", async () => {
  const stored: { [key: string]: string } = {}
  const first = await mountBackgroundSheet(ROWS, stored)
  try {
    await first.ready()
    first.click("All")
    assert.match(first.text(), /bun test/)
    assert.match(first.text(), /Failed · exit 2 · 1\.5s/)
    assert.throws(() => first.click("Stop", "bun test"))
  } finally {
    first.dispose()
  }
  const second = await mountBackgroundSheet(ROWS, stored)
  try {
    await second.ready()
    assert.match(second.text(), /bun test/)
    second.click("Agents")
    assert.match(second.text(), /Reviewer/)
    assert.doesNotMatch(second.text(), /bun run dev|bun test/)
  } finally {
    second.dispose()
  }
  const commandsOnly = await mountBackgroundSheet(ROWS.filter((row) => row.kind === "command"), stored)
  try {
    await commandsOnly.ready()
    assert.doesNotMatch(commandsOnly.text(), /bun run dev/)
    assert.match(commandsOnly.text(), /No active agents/)
    commandsOnly.click("All")
    assert.match(commandsOnly.text(), /bun test/)
  } finally {
    commandsOnly.dispose()
  }
  const empty = await mountBackgroundSheet([])
  try {
    await empty.ready()
    assert.match(empty.text(), /No background work/)
    assert.throws(() => empty.click("All"), /Missing button/)
  } finally { empty.dispose() }
})
