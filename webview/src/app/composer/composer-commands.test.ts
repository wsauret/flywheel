import assert from "node:assert/strict"
import { test } from "node:test"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"

test("Tab preserves an exact alias and Send runs its canonical command", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/examine")
    assert.deepEqual(mounted.selected(), ["Review"])
    mounted.key("Tab")
    assert.equal(mounted.text(), "/examine ")
    assert.deepEqual(mounted.commands, [])
    mounted.send()
    assert.deepEqual(mounted.commands, [{ name: "review", args: undefined }])
    assert.equal(mounted.text(), "")
    assert.deepEqual(mounted.sent, [])
  } finally { mounted.dispose() }
})

test("the arrow selection overrides an exact token for completion and execution", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/status")
    assert.deepEqual(mounted.labels(), ["Status", "Inspect"])
    assert.deepEqual(mounted.selected(), ["Status"])
    mounted.key("ArrowDown")
    assert.deepEqual(mounted.selected(), ["Inspect"])
    mounted.key("Tab")
    assert.equal(mounted.text(), "/inspect ")
    assert.deepEqual(mounted.commands, [])
    mounted.type("/status")
    mounted.key("ArrowUp")
    assert.deepEqual(mounted.selected(), ["Inspect"])
    mounted.enter()
    assert.deepEqual(mounted.commands, [{ name: "inspect", args: undefined }])
    assert.deepEqual(mounted.opened, [])
    assert.deepEqual(mounted.sent, [])
  } finally { mounted.dispose() }
})

test("Tab completes a label prefix to its token, then Enter opens that surface", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/key")
    assert.deepEqual(mounted.selected(), ["Keyboard shortcuts"])
    mounted.key("Tab")
    assert.equal(mounted.text(), "/shortcuts ")
    assert.deepEqual(mounted.opened, [])
    mounted.enter()
    assert.deepEqual(mounted.opened, ["shortcuts"])
    assert.equal(mounted.text(), "")
  } finally { mounted.dispose() }
})

test("Enter opens the ranked surface for search terms and exact tokens", () => {
  const mounted = mountComposerSubmission()
  try {
    // The token "compact" holds the text; the title "Active profile" starts with it.
    mounted.type("/ac")
    assert.deepEqual(mounted.selected(), ["Compact conversation"])
    for (const [query, label, surface] of [
      ["/credentials", "Authentication", "providers"],
      ["/offered models", "Available models", "provider-models"],
      ["/search", "Find in transcripts", "find"],
      ["/model", "Models", "models"],
      ["/effort", "Effort", "model"],
    ] as const) {
      mounted.type(query)
      assert.deepEqual(mounted.selected(), [label], query)
      mounted.enter()
      assert.deepEqual(mounted.opened.splice(0), [surface], query)
      assert.equal(mounted.text(), "")
    }
    assert.deepEqual(mounted.commands, [])
    assert.deepEqual(mounted.settings, [])
    assert.deepEqual(mounted.sent, [])
  } finally { mounted.dispose() }
})

test("Send and Enter reach one restart confirmation without a provider, but never send a message", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.stage("needs_provider")
    for (const submit of [mounted.send, mounted.enter]) {
      mounted.type("/ReStArT")
      submit()
      await mounted.settle()
      assert.equal(mounted.text(), "")
      assert.equal(mounted.confirmations.pop(), "Restart Flywheel?")
      assert.deepEqual(mounted.confirmations, [])
    }
    mounted.type("/compact")
    mounted.enter()
    assert.equal(mounted.text(), "/compact")
    assert.deepEqual(mounted.commands, [])
    assert.deepEqual(mounted.sent, [])
  } finally { mounted.dispose() }
})

test("an agent keeps refused commands and can open a surface before the next catalog paint", async () => {
  const mounted = mountComposerSubmission({ catalogLater: true, catalog: {
    revision: 1, offCommands: [], builtInCommands: [
      { id: "close", aliases: [], title: "Close chat", description: "", opens: "close-chat" },
      { id: "status", aliases: [], title: "Status", description: "", opens: "status" },
    ],
  } })
  try {
    mounted.openSubagent()
    mounted.type("/status")
    mounted.send()
    await mounted.arriveCatalog()
    assert.deepEqual(mounted.opened, ["status"])
    mounted.type("/close")
    mounted.send()
    assert.equal(mounted.text(), "/close")
    assert.deepEqual(mounted.reports, ["/close works in a chat, not in this subagent"])
  } finally { mounted.dispose() }
})

test("stale responses restore the submitted command only to its empty source draft", async () => {
  const mounted = mountComposerSubmission({ stale: true })
  try {
    mounted.hold()
    mounted.type("/Compact")
    mounted.enter()
    assert.equal(mounted.text(), "")
    mounted.openChat("other")
    await mounted.answer()
    assert.equal(mounted.text(), "")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "/Compact")
    mounted.hold()
    mounted.send()
    mounted.type("new words")
    await mounted.answer()
    assert.equal(mounted.text(), "new words")
  } finally { mounted.dispose() }
})

test("a hidden exact command and an off alias with arguments take priority over search", () => {
  const mounted = mountComposerSubmission({ catalog: {
    revision: 2, offCommands: [{ id: "sweep", aliases: ["dust"], modules: ["Cleaning"] }],
    builtInCommands: [
      { id: "bg", title: "Background", aliases: [], description: "", opens: "background" },
      { id: "other", title: "Other", description: "bg dust now", aliases: [] },
    ],
  } })
  try {
    mounted.type("/bg")
    mounted.enter()
    assert.deepEqual(mounted.opened, ["background"])
    mounted.type("/DUST now")
    mounted.enter()
    assert.match(mounted.reports.at(-1) ?? "", /Cleaning/)
    assert.equal(mounted.text(), "/DUST now")
    assert.deepEqual(mounted.commands, [])
  } finally { mounted.dispose() }
})

test("a slash draft is not executed while the chosen attachment is still loading", async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/status")
    const attaching = mounted.attach("notes.txt")
    mounted.enter()
    await attaching
    assert.deepEqual(mounted.opened, [])
    assert.equal(mounted.text(), "/status")
    mounted.send()
    assert.equal(mounted.sent[0]?.attachments?.[0]?.name, "notes.txt")
  } finally { mounted.dispose() }
})

test("Send and Enter ignore command case but keep arguments, flags and paths intact", async () => {
  const mounted = mountComposerSubmission()
  try {
    for (const [text, opened] of [
      ["/LOGIN", "providers"], ["/AvAiLabLe", "provider-models"],
      ['  /SeArCh\t "Src/My File.md"  ', "find:Src/My File.md"],
      ["/Profile Personal", "profiles:Personal"], ["/profile", "profiles:pick"],
    ] as const) {
      mounted.type(text)
      mounted.enter()
      assert.deepEqual(mounted.opened.splice(0), [opened], text)
      assert.equal(mounted.text(), "")
    }
    mounted.type("/ProBe --Base Main /Users/Example/App.ts")
    assert.deepEqual(mounted.labels(), [])
    mounted.send()
    assert.equal(mounted.text(), "")
    mounted.type('/Stats add a "dark mode" toggle')
    assert.deepEqual(mounted.labels(), [])
    mounted.enter()
    assert.equal(mounted.text(), "")
    assert.deepEqual(mounted.commands, [
      { name: "review", args: "--Base Main /Users/Example/App.ts" },
      { name: "stats", args: 'add a "dark mode" toggle' },
    ])
    await mounted.settle()
    assert.equal(mounted.sent.length, 0)
  } finally { mounted.dispose() }
})

test("without a provider Send and Enter wait for the catalog and check the resolved action", async () => {
  for (const method of ["send", "enter"] as const) {
    const mounted = mountComposerSubmission({ catalogLater: true })
    try {
      mounted.stage("needs_provider")
      for (const text of ["/restart", "/compact"]) {
        mounted.type(text)
        mounted[method]()
        assert.equal(mounted.text(), "")
      }
      await mounted.arriveCatalog()
      assert.deepEqual(mounted.confirmations, ["Restart Flywheel?"])
      assert.equal(mounted.text(), "/compact")
      assert.deepEqual(mounted.commands, [])
      assert.deepEqual(mounted.sent, [])
    } finally { mounted.dispose() }
  }
})

test("without a provider Send admits only exact, offered navigation and reports slash refusals", async () => {
  const mounted = mountComposerSubmission({ catalogLater: true })
  try {
    const button = mounted.sendButton()
    const expectHeld = (text: string) => {
      mounted.type(text)
      assert.equal(button.properties["aria-disabled"], true, text)
      assert.match(String(button.properties.title), /draft is kept/, text)
      mounted.send()
      assert.equal(mounted.text(), text)
    }
    await mounted.arriveCatalog()
    mounted.stage("starting")
    expectHeld("/Auth")
    mounted.stage("needs_provider")
    for (const text of ["hello", "/Compact now", "/resume", "/bg"]) {
      expectHeld(text)
    }
    await mounted.attach("draft.txt")
    expectHeld("/Auth")
    assert.equal(mounted.attachmentCount(), 1)
    mounted.remove("draft.txt")
    // Plain text and the attachment are messages. Held commands are not.
    assert.deepEqual(mounted.opened, ["providers", "providers"])
    for (const [text, surface] of [
      ["/Auth", "providers"], ["/LOGIN", "providers"], ["/AvAiLabLe", "provider-models"],
      ["/Search Src/README.md", "find:Src/README.md"], ["/Profile Personal", "profiles:Personal"],
    ] as const) {
      mounted.type(text)
      assert.equal(mounted.sendButton(), button)
      assert.equal(button.properties["aria-disabled"], undefined, text)
      assert.equal(button.properties.title, "Send")
      const before: number = mounted.opened.length
      mounted.send()
      assert.deepEqual(mounted.opened.slice(before), [surface], text)
      assert.equal(mounted.text(), "")
    }
    assert.deepEqual(mounted.sent, [])
    assert.deepEqual(mounted.commands, [])
    assert.deepEqual(mounted.reports, [])
    for (const submit of [mounted.send, mounted.enter]) {
      for (const text of ["/missing", "  /?bad", "/sweep now", "/usage"]) {
        mounted.type(text)
        assert.equal(button.properties["aria-disabled"], undefined)
        submit()
        assert.equal(mounted.text(), text)
        assert.equal(mounted.reports.pop(), text === "/sweep now" ? '"/sweep" needs the Papercuts module, which is off. Turn it on in Settings.' : UNKNOWN_COMMAND_NOTICE)
      }
    }
  } finally { mounted.dispose() }
})

test("multi-word setting queries remain searchable and do not send a message", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/auto compact")
    assert.deepEqual(mounted.selected(), ["Auto compact at"])
    mounted.enter()
    assert.deepEqual(mounted.opened, ["settings"])
    assert.deepEqual(mounted.prompts, [])
    assert.equal(mounted.text(), "")
    assert.equal(mounted.sent.length, 0)
  } finally { mounted.dispose() }
})

test("a bare slash opens on the top commands with no Most used, and background changes preserve selection and row identity", () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.type("/")
    assert.deepEqual(mounted.sections(), ["Common", "Settings", "Chat", "More"])
    // Skills answer to typing only.
    assert.deepEqual(mounted.labels().filter((label) => label.startsWith("/")), [])
    mounted.type("/s")
    const rows = mounted.rows()
    const labels = mounted.labels()
    const sections = mounted.sections()
    assert.ok(new Set(sections).size < sections.length, "Ranked groups must have separate noncontiguous runs")
    assert.equal(new Set(labels).size, labels.length)
    mounted.key("ArrowDown")
    const selected = mounted.selected()
    mounted.refresh()
    assert.deepEqual(mounted.selected(), selected)
    assert.ok(mounted.rows().every((row, index) => row === rows[index]))
    mounted.type("/")
    const statusIndex = mounted.labels().indexOf("Status")
    for (let index = 0; index < statusIndex; index += 1) mounted.key("ArrowDown")
    const statusRow = mounted.rows()[statusIndex]
    assert.deepEqual(mounted.selected(), ["Status"])
    for (const pending of [true, false]) {
      mounted.publishBackground(pending)
      assert.equal(mounted.labels().includes("Background work"), pending)
      assert.deepEqual(mounted.selected(), ["Status"])
      assert.equal(mounted.rows().find((row) => row.properties["aria-selected"] === true), statusRow)
    }
    mounted.publishBackground(true)
    mounted.type("/background")
    assert.deepEqual(mounted.selected(), ["Background work"])
    mounted.enter()
    assert.deepEqual(mounted.opened, ["background"])
  } finally { mounted.dispose() }
})

test("a typed skill id is unknown text: refused and kept unless a built-in matches, never sent as a skill", () => {
  // The runtime's /experiment descriptor, whose description holds the word "design".
  const mounted = mountComposerSubmission({ catalog: { revision: 1, builtInCommands: [{ id: "experiment", title: "Experiment", description: "Run an experiment loop: design <goal>, start, off, clear, finalize, or dashboard", aliases: [] }], offCommands: [] } })
  try {
    // "/design" matches the Experiment row: send refuses the typed token, and Enter runs the top row.
    for (const [text, submit] of [["/learned.conventions", mounted.enter], ["/plan add a dark mode toggle", mounted.send], ["/design", mounted.send]] as const) {
      mounted.type(text)
      submit()
      assert.deepEqual([mounted.text(), mounted.reports.at(-1), mounted.commands], [text, UNKNOWN_COMMAND_NOTICE, []])
    }
    assert.deepEqual([mounted.reports.length, mounted.labels()], [3, ["Experiment"]])
    mounted.enter()
    assert.deepEqual([mounted.sent, mounted.commands.map((command) => command.name)], [[], ["experiment"]])
  } finally { mounted.dispose() }
})

test("slash text no command owns is refused with the one notice and kept, and attached commands and multiword actions stay messages", async () => {
  const mounted = mountComposerSubmission()
  try {
    const invalid = ["/SuMm", "/?bad", "/ status", "//status", "/"]
    for (const text of invalid) {
      mounted.type(text)
      mounted.send()
      assert.equal(mounted.text(), text)
      mounted.enter()
      assert.equal(mounted.text(), text)
    }
    assert.deepEqual(mounted.reports, Array.from({ length: invalid.length * 2 }, () => UNKNOWN_COMMAND_NOTICE))
    assert.equal(mounted.sent.length, 0)
    for (const text of ["/probe requested change", "/auto compact"]) {
      mounted.type(text)
      await mounted.attach("draft.txt")
      assert.deepEqual(mounted.labels(), [])
      const sentBefore: number = mounted.sent.length
      mounted.enter()
      assert.equal(mounted.sent.length, sentBefore + 1)
      assert.ok(mounted.sent.at(-1)?.text.startsWith(text))
      assert.equal(mounted.sent.at(-1)?.attachments?.[0]?.name, "draft.txt")
      assert.equal(mounted.text(), "")
      assert.equal(mounted.attachmentCount(), 0)
      assert.deepEqual(mounted.commands, [])
      assert.deepEqual(mounted.prompts, [])
      await mounted.accept()
    }
  } finally { mounted.dispose() }
})

test("a slash command sent before the command catalog arrives waits for it and is never sent to the model as text", async () => {
  const mounted = mountComposerSubmission({ catalogLater: true })
  try {
    mounted.type("/inspect")
    mounted.enter()
    assert.equal(mounted.text(), "")
    assert.equal(mounted.placeholder(), "Running /inspect…")
    mounted.type("/summ")
    mounted.enter()
    assert.equal(mounted.sent.length, 0)
    assert.equal(mounted.commands.length, 0)
    await mounted.arriveCatalog()
    assert.deepEqual(mounted.commands, [{ name: "inspect", args: undefined }])
    // Once the catalog is known, slash text that no command owns is refused and comes back.
    assert.deepEqual(mounted.sent, [])
    assert.deepEqual(mounted.reports, [UNKNOWN_COMMAND_NOTICE])
    assert.equal(mounted.text(), "/summ")
  } finally { mounted.dispose() }
})

test("a catalog wait never runs a command against a different chat or replaces a newer draft", async () => {
  const mounted = mountComposerSubmission({ catalogLater: true })
  try {
    mounted.type("/compact")
    mounted.enter()
    mounted.openChat("other")
    mounted.type("new words")
    await mounted.arriveCatalog()
    assert.deepEqual(mounted.commands, [])
    assert.deepEqual(mounted.sent, [])
    assert.equal(mounted.text(), "new words")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "/compact")
  } finally { mounted.dispose() }
})

test("a command only a turned-off module provides, or a retired workflow command, answers its refusal, opens no panel, and keeps the draft", () => {
  const mounted = mountComposerSubmission()
  try {
    for (const text of ["/drain", "/sweep", "/workflow:debug", "/workflow:debug fix the flaky test"]) {
      mounted.type(text)
      assert.deepEqual(mounted.labels(), [])
      mounted.enter()
      assert.equal(mounted.text(), text)
    }
    assert.deepEqual(mounted.reports, [
      '"/drain" needs the Papercuts module, which is off. Turn it on in Settings.',
      '"/sweep" needs the Papercuts module, which is off. Turn it on in Settings.',
      'Unknown command "/workflow:debug". Ask the chat to write and launch a workflow.',
      'Unknown command "/workflow:debug". Ask the chat to write and launch a workflow.',
    ])
    assert.deepEqual(mounted.sent, [])
    assert.deepEqual(mounted.commands, [])
  } finally { mounted.dispose() }
})
