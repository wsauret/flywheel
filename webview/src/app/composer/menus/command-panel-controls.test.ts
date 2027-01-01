import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"
import { WRITE_SYNTAX_THEME_OPTIONS } from "../../../../../src/protocol/settings/write-syntax-theme.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("command-panel-controls-fixture.tsx", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  format: "esm",
  plugins: [{
    name: "command-panel-memory-host",
    setup(builder) {
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((candidate) => candidate.kind === "entry-point")
if (!output) throw new Error("Command panel fixture build produced no JavaScript")
const fixture: typeof import("./command-panel-controls-fixture.js") =
  await importBuiltModule(output)

const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

const DONE_COMMAND = { id: "done", kind: "command", title: "sleep", startedAtMs: 0, cardToolUseId: "done", status: "completed" } as const

test("a running child's panel offers Interrupt and Cancel, and no Pause", async () => {
  const mounted = await fixture.mountChildCommandPanel()
  try {
    const labels = mounted.labels()
    assert.ok(labels.includes("Interrupt"), labels.join(", "))
    assert.ok(labels.includes("Cancel"), labels.join(", "))
    assert.ok(!labels.some((label) => /pause/i.test(label)), labels.join(", "))

    const beforePress = mounted.dispatched.length
    assert.equal(mounted.press("Interrupt", "onPointerDown"), true)
    assert.equal(mounted.press("Interrupt", "onMouseDown"), true)
    assert.equal(mounted.dispatched.length, beforePress)
    await mounted.pick("Interrupt")
    assert.deepEqual(mounted.dispatched.at(-1), { type: "subagent.interrupt", sessionId: "child" })
  } finally {
    mounted.dispose()
  }
})

test("a child parked on its own background work still offers Interrupt", async () => {
  const mounted = await fixture.mountChildCommandPanel({ status: { activity: "idle", waitingOnBackgroundWork: true, replyWaits: [] } })
  try {
    assert.ok(mounted.labels().includes("Interrupt"), mounted.labels().join(", "))
    await mounted.pick("Interrupt")
    assert.deepEqual(mounted.dispatched.at(-1), { type: "subagent.interrupt", sessionId: "child" })
  } finally {
    mounted.dispose()
  }
})

test("a child's Cancel asks first, then terminates the parent's tool call instead of interrupting the child", async () => {
  const mounted = await fixture.mountChildCommandPanel()
  const terminations = () => mounted.dispatched.filter((mutation) => typeof mutation === "object" && mutation !== null && "type" in mutation && mutation.type === "background.terminate")
  try {
    assert.equal(mounted.description("Cancel"), "Cancel this run for good. It cannot resume.")
    await mounted.pick("Cancel")
    assert.equal(mounted.confirmations.length, 1)
    assert.deepEqual(terminations(), [], "nothing is canceled before the answer")
    mounted.confirmations[0]!.answer(false)
    await settle()
    assert.deepEqual(terminations(), [], "a declined question cancels nothing")
    await mounted.pick("Cancel")
    mounted.confirmations[1]!.answer(true)
    await settle()
    assert.deepEqual(terminations(), [{ type: "background.terminate", sessionId: "parent-chat", toolUseId: "tu-explorer" }])
    assert.deepEqual(mounted.reports, [])
  } finally {
    mounted.dispose()
  }
})

test("a workflow agent's panel names it by its kind, not a subagent, in Delete and Copy ID", async () => {
  for (const [query, label, description] of [
    ["delete", "Delete workflow agent", "Remove this workflow agent permanently"],
    ["copy session", "Copy workflow agent ID", "Copy this workflow agent's full debugging identifier"],
  ] as const) {
    const mounted = await fixture.mountChildCommandPanel({ kind: "workflow-agent", query })
    try {
      assert.ok(mounted.labels().includes(label), mounted.labels().join(", "))
      assert.equal(mounted.description(label), description)
      if (query !== "delete") continue
      await mounted.pick(label)
      assert.equal(mounted.confirmations[0]?.confirmLabel, label, "the question names the same thing as the row")
    } finally {
      mounted.dispose()
    }
  }
})

test("typing chat, the old word, still finds the actions on the session in front", async () => {
  const mounted = await fixture.mountChildCommandPanel({ chat: true, query: "chat" })
  try {
    for (const label of ["Copy session ID", "Rename session", "Delete session"]) assert.ok(mounted.labels().includes(label), mounted.labels().join(", "))
  } finally { mounted.dispose() }
})

test("typing the old name Discovery finds the File search switch and turns it on in place", async () => {
  const mounted = await fixture.mountChildCommandPanel({ chat: true, settings: true, query: "discovery" })
  try {
    assert.deepEqual(mounted.labels(), ["File search"])
    await mounted.pick("File search")
    assert.deepEqual(mounted.settingWrites, [{ kind: "set-module", moduleId: "discovery", on: true }])
  } finally { mounted.dispose() }
})

test("the catalog footer counts the commands the Commands sheet lists on this host, is a button, so it shows the press state, and a tap opens the Commands sheet", async () => {
  const fork = { id: "fork", title: "Fork session", description: "Fork", aliases: [] }
  // The reference remains available even on a host that takes no chords.
  const shortcuts = { id: "shortcuts", title: "Keyboard shortcuts", description: "Chords", aliases: [], opens: "keyboard-shortcuts" }
  const mounted = await fixture.mountChildCommandPanel({ builtInCommands: [fork, shortcuts] })
  try {
    const footer = mounted.footer()
    assert.ok(footer, "a catalog shows its footer")
    assert.equal(footer.text, "Type to search 2 commands")
    assert.equal(footer.role, "button")
    footer.tap()
    assert.deepEqual(mounted.sheets, ["commands"])
  } finally {
    mounted.dispose()
  }
})

test("a bare slash keeps in-place settings in shortcut order between the top and chat commands, and offers an unpositioned command only to typing", async () => {
  const mounted = await fixture.mountChildCommandPanel({ builtInCommands: fixture.PUBLISHED_COMMANDS, settings: true, background: [DONE_COMMAND] })
  try {
    const outline = mounted.outline()
    assert.deepEqual(outline.map((section) => section.section), ["Common", "Settings", "Session", "More"])
    assert.deepEqual(outline[0]?.rows, ["/auth", "/bg", "/shortcuts"])
    assert.deepEqual(outline[1]?.rows, [
      "/profile · This session", "Profile for this project · workspace", "Show build",
      "Git AI attribution · Default", "Allow training routes · Default", "Copilot limit · Default",
      "Show thinking", "Write syntax theme", "Diff colors", "Compatible rendering", "Session list side", "Reduce motion", "Session list preview", "Automatic updates", "Auto compact at",
      "Idle compaction", "Auto-delete unused sessions · workspace", "Project data", "Capabilities preset", "Monitor PRs until · workspace", "Workflow mode",
      "Subagents", "Web search", "Restrict Bash writes", "Allow persistent processes", "Bash", "Steps", "File search",
      "Web search provider", "Exa web search", "GitHub Copilot", "Enable remote access",
    ])
    assert.deepEqual(outline[2]?.rows.slice(0, 2), ["/new", "/compact"])
    assert.deepEqual(outline[3]?.rows, ["/help"])
  } finally { mounted.dispose() }
  const typed = await fixture.mountChildCommandPanel({ builtInCommands: fixture.PUBLISHED_COMMANDS, query: "fork" })
  try {
    assert.ok(typed.labels().includes("/fork"), typed.labels().join(", "))
  } finally { typed.dispose() }
})

test("Close session is one row, the catalog command that /close finds, which closes the chat now and is refused in an agent's view", async () => {
  const close = { id: "close", title: "Close session", description: "Stop this session's work and close it", aliases: [], opens: "close-chat", menu: { group: "chat", rank: 80 } } as const
  const closes = (dispatched: readonly unknown[]) => dispatched.filter((mutation) => typeof mutation === "object" && mutation !== null && "type" in mutation && mutation.type === "session.close")
  const chat = await fixture.mountChildCommandPanel({ builtInCommands: [close], chat: true, query: "close" })
  try {
    assert.equal(chat.labels().filter((label) => label === "/close").length, 1, chat.labels().join(", "))
    await chat.pick("/close")
    assert.deepEqual(closes(chat.dispatched), [{ type: "session.close", sessionId: "parent-chat" }])
  } finally { chat.dispose() }
  const agent = await fixture.mountChildCommandPanel({ builtInCommands: [close], query: "close" })
  try {
    await agent.openSurface("close-chat")
    assert.deepEqual(closes(agent.dispatched), [])
    assert.deepEqual(agent.reports, ["/close works in a session, not in this subagent"])
  } finally { agent.dispose() }
})

test("an in-place setting row shows its value and changes it from the keyboard without leaving the panel", async () => {
  const mounted = await fixture.mountChildCommandPanel({ settings: true, builtInCommands: fixture.PUBLISHED_COMMANDS })
  try {
    // A switch shows its state; right means on, so on an on switch it writes nothing, and left turns it off.
    assert.deepEqual(mounted.control("Show thinking"), { value: undefined, on: true })
    assert.equal(await mounted.key("Show thinking", "ArrowRight"), true)
    assert.deepEqual(mounted.settingWrites, [])
    await mounted.key("Show thinking", "ArrowLeft")
    assert.deepEqual(mounted.settingWrites, [{ kind: "set-show-thinking", on: false }])
    // A choice shows its value's name, and the arrows step through its values either way.
    assert.equal(mounted.control("Diff colors").value, "Theme")
    await mounted.key("Diff colors", "ArrowRight")
    const themes = WRITE_SYNTAX_THEME_OPTIONS.map((option) => option.value)
    await mounted.key("Write syntax theme", "ArrowLeft")
    assert.deepEqual(mounted.settingWrites.slice(1), [{ kind: "set-diff-colors", mode: "standard" }, { kind: "set-write-syntax-theme", theme: themes.at(themes.indexOf("nord") - 1) }])
    // A number is typed in Settings, so Enter opens it there.
    assert.equal(mounted.control("Auto compact at").value, "50,000")
    await mounted.key("Auto compact at", "Enter")
    assert.deepEqual(mounted.sheets, ["settings"])
    await mounted.key("/profile · This session", "ArrowRight")
    await mounted.key("Profile for this project · workspace", "ArrowRight")
    assert.equal(mounted.settingWrites.length, 3)
    await mounted.key("/profile · This session", "Enter")
    await mounted.key("Profile for this project · workspace", "Enter")
    assert.deepEqual(mounted.sheets, ["settings", "profiles", "settings"])
    assert.equal(mounted.settingWrites.length, 3)
  } finally { mounted.dispose() }
})

test("the arrows and Enter step project data to the Flywheel folder only after its question", async () => {
  const mounted = await fixture.mountChildCommandPanel({ settings: true })
  try {
    for (const [asked, key] of ["ArrowLeft", "ArrowRight", "Enter"].entries()) {
      await mounted.key("Project data", key)
      assert.equal(mounted.confirmations.length, asked + 1)
      assert.deepEqual(mounted.settingWrites, [])
    }
    mounted.confirmations[0]!.answer(false)
    await settle()
    assert.deepEqual(mounted.settingWrites, [])
    mounted.confirmations[1]!.answer(true)
    await settle()
    assert.deepEqual(mounted.settingWrites, [{ kind: "set-project-data", place: "flywheel-folder" }])
  } finally { mounted.dispose() }
})

test("slash search keeps one Active profile command and counts one use per pick across Settings publication", async () => {
  const mounted = await fixture.mountChildCommandPanel({ builtInCommands: fixture.PUBLISHED_COMMANDS, query: "/PROFILE" })
  try {
    const row = mounted.row("/profile")
    assert.ok(row)
    const use = { type: "command_usage.record", name: "profile" }
    const before = mounted.dispatched.length
    await mounted.pick("/profile")
    assert.deepEqual(mounted.dispatched.slice(before), [use])
    mounted.publishSettings()
    const marked = "/profile · This session"
    assert.deepEqual(mounted.labels().filter(label => label.startsWith("/profile")), [marked])
    assert.equal(mounted.control(marked).value, "Default")
    await mounted.pick(marked)
    assert.deepEqual(mounted.dispatched.slice(before), [use, use])
    assert.deepEqual(mounted.sheets, ["profiles", "profiles"])
    assert.equal(mounted.row(marked), row)
  } finally { mounted.dispose() }
})

test("Settings cannot supply a missing profile command and slash search offers Available models once", async () => {
  const builtInCommands = [{ id: "available", title: "Available models", aliases: [], description: "Choose models", opens: "provider-models" }]
  const mounted = await fixture.mountChildCommandPanel({ builtInCommands, settings: true, query: "available" })
  try {
    assert.deepEqual(mounted.labels(), ["/available"])
    await mounted.pick("/available")
    assert.deepEqual(mounted.sheets, ["provider-models"])
  } finally { mounted.dispose() }
  const missing = await fixture.mountChildCommandPanel({ builtInCommands, settings: true, query: "profile" })
  try {
    assert.ok(!missing.labels().some(label => label.startsWith("/profile")))
  } finally { missing.dispose() }
})

test("the panel lists the agents list while the session has agents or commands, and no command a host cannot open", async () => {
  const mounted = await fixture.mountChildCommandPanel({ builtInCommands: fixture.PUBLISHED_COMMANDS, background: [] })
  try {
    const labels = mounted.labels()
    assert.ok(labels.includes("/auth"), labels.join(", "))
    assert.ok(!labels.includes("/bg"), labels.join(", "))
    // Usage is a module surface this host has not mounted.
    assert.ok(!labels.includes("/usage"), labels.join(", "))
    assert.ok(labels.includes("/shortcuts"), labels.join(", "))
    await mounted.pick("/auth")
    await mounted.pick("/shortcuts")
    assert.deepEqual(mounted.sheets, ["providers", "shortcuts"])
  } finally { mounted.dispose() }
  const running = { ...DONE_COMMAND, id: "run", status: "running" as const }
  const cases = [
    { rows: [DONE_COMMAND], value: undefined },
    { rows: [DONE_COMMAND, running], value: "1 running" },
    { rows: [running, { ...running, id: "child", kind: "subagent" as const }], value: "1 working" },
  ]
  for (const { rows, value } of cases) {
    const listed = await fixture.mountChildCommandPanel({ builtInCommands: fixture.PUBLISHED_COMMANDS, background: rows })
    try {
      assert.equal(listed.control("/bg").value, value)
      await listed.pick("/bg")
      assert.deepEqual(listed.sheets, ["background"])
    } finally { listed.dispose() }
  }
})
