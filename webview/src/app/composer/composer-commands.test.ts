import assert from "node:assert/strict"
import { test } from "node:test"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"

for (const [name, args] of [
  ["compact", "now"],
  ["probe", "requested change"],
  ["stats", 'add a "dark mode" toggle'],
] as const) {
  test(`exact /${name} accepts arguments without opening the panel or sending a message`, () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.type(`/${name} ${args}`)
      assert.deepEqual(mounted.labels(), [])
      mounted.enter()
      assert.deepEqual(mounted.commands, [{ name, args }])
      assert.equal(mounted.text(), "")
      assert.equal(mounted.sent.length, 0)
    } finally { mounted.dispose() }
  })

  test(`Send invokes /${name} with or without arguments instead of sending a message`, () => {
    const mounted = mountComposerSubmission()
    try {
      for (const argument of ["", args]) {
        mounted.type(`/${name}${argument ? ` ${argument}` : ""}`)
        const count = mounted.commands.length
        mounted.send()
        assert.equal(mounted.commands.length, count + 1)
        assert.deepEqual(mounted.commands.at(-1), { name, args: argument })
        assert.equal(mounted.text(), "")
        assert.equal(mounted.sent.length, 0)
      }
    } finally { mounted.dispose() }
  })
}

for (const key of ["Enter", "Tab"]) {
  for (const [query, label, name] of [["/insp", "Inspect", "inspect"], ["/probe", "Review", "review"], ["/examine", "Review", "review"]] as const) {
    test(`${key} on ${query} runs the built-in command it names, under its one name`, () => {
      const mounted = mountComposerSubmission()
      try {
        mounted.type(query)
        assert.deepEqual(mounted.selected(), [label])
        mounted.key(key)
        assert.deepEqual(mounted.commands, [{ name, args: undefined }])
        assert.equal(mounted.text(), "")
        assert.equal(mounted.sent.length, 0)
      } finally { mounted.dispose() }
    })
  }

  test(`${key} opens the surface of the visible label-prefix match across groups`, () => {
    const mounted = mountComposerSubmission()
    try {
      for (const [query, label, surface] of [
        ["/status", "Status", "status"],
        ["/key", "Keyboard shortcuts", "shortcuts"],
        ["/search", "Find in transcripts", "find"],
        ["/find", "Find in transcripts", "find"],
        ["/credentials", "Authentication", "providers"],
        ["/offered models", "Available models", "provider-models"],
      ] as const) {
        mounted.type(query)
        assert.deepEqual(mounted.selected(), [label])
        if (query === "/status") assert.deepEqual(mounted.labels(), ["Status", "Inspect"])
        mounted.key(key)
        assert.equal(mounted.opened.at(-1), surface)
        assert.equal(mounted.text(), "")
      }
      assert.deepEqual(mounted.commands, [])
      assert.deepEqual(mounted.settings, [])
      assert.deepEqual(mounted.sent, [])
    } finally { mounted.dispose() }
  })

  test(`${key} honors explicit arrow selection rather than the default match`, () => {
    const mounted = mountComposerSubmission()
    try {
      mounted.type("/s")
      const [first, second] = mounted.labels()
      assert.deepEqual(mounted.selected(), [first])
      mounted.key("ArrowDown")
      assert.deepEqual(mounted.selected(), [second])
      assert.notEqual(first, second)
      mounted.type("/key")
      mounted.key("ArrowDown")
      mounted.key("ArrowUp")
      assert.deepEqual(mounted.selected(), ["Keyboard shortcuts"])
      mounted.key(key)
      assert.deepEqual(mounted.opened, ["shortcuts"])
      assert.equal(mounted.sent.length, 0)
    } finally { mounted.dispose() }
  })
}

for (const key of ["Enter", "Tab"]) {
  test(`${key} on an exact token opens that command, before a command whose name starts with the word`, () => {
    const mounted = mountComposerSubmission()
    try {
      for (const [query, label, sheet] of [["/model", "Models", "models"], ["/effort", "Model and effort", "model"], ["/model-and-effort", "Model and effort", "model"]] as const) {
        mounted.type(query)
        assert.deepEqual(mounted.selected(), [label])
        mounted.key(key)
        assert.equal(mounted.opened.at(-1), sheet)
      }
    } finally { mounted.dispose() }
  })
}

test("Send and Enter ignore command case but keep arguments, flags and paths intact", async () => {
  const mounted = mountComposerSubmission()
  try {
    for (const submit of [mounted.send, mounted.enter]) {
      for (const [text, opened] of [
        ["/Auth", "providers"], ["/LOGIN", "providers"], ["/AvAiLabLe", "provider-models"],
        ["/find error", "find:error"], ["/Search Src/README.md", "find:Src/README.md"],
        ["/Profile Personal", "profiles:Personal"], ["/profile", "profiles:pick"],
      ] as const) {
        mounted.type(text)
        const before = mounted.opened.length
        submit()
        assert.deepEqual(mounted.opened.slice(before), [opened], text)
        assert.equal(mounted.text(), "")
      }
      for (const [typed, name, args] of [
        ["ProBe", "probe", "--Base Main /Users/Example/App.ts"],
        ["Compact", "compact", "Conversation"],
      ] as const) {
        mounted.type(`/${typed} ${args}`)
        assert.deepEqual(mounted.labels(), [])
        const before = mounted.commands.length
        submit()
        assert.deepEqual(mounted.commands.slice(before), [{ name, args }])
      }
      await mounted.settle()
    }
    assert.equal(mounted.sent.length, 0)
  } finally { mounted.dispose() }
})

test("without a provider Send admits only exact, offered navigation from a loaded catalog", async () => {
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
    mounted.stage("needs_provider")
    expectHeld("/Auth")
    await mounted.arriveCatalog()
    mounted.stage("starting")
    expectHeld("/Auth")
    mounted.stage("needs_provider")
    for (const text of ["hello", "/Aut", "/credentials", "/missing", "/sweep", "/Compact now", "/resume", "/usage", "/bg"]) {
      expectHeld(text)
    }
    await mounted.attach("draft.txt")
    expectHeld("/Auth")
    assert.equal(mounted.attachmentCount(), 1)
    mounted.remove("draft.txt")
    assert.deepEqual(mounted.opened, [])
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
    for (const [text, submit] of [["/learned.conventions", mounted.send], ["/learned.conventions", mounted.enter], ["/plan add a dark mode toggle", mounted.send], ["/plan add a dark mode toggle", mounted.enter], ["/design", mounted.send]] as const) {
      mounted.type(text)
      submit()
      assert.deepEqual([mounted.text(), mounted.reports.at(-1), mounted.commands], [text, UNKNOWN_COMMAND_NOTICE, []])
    }
    assert.deepEqual([mounted.reports.length, mounted.labels()], [5, ["Experiment"]])
    mounted.enter()
    assert.deepEqual([mounted.sent, mounted.commands.map((command) => command.name)], [[], ["experiment"]])
  } finally { mounted.dispose() }
})

test("slash text no command owns is refused with the one notice and kept, and attached commands and multiword actions stay messages", async () => {
  const mounted = mountComposerSubmission()
  try {
    for (const text of ["/SuMm", "/No matching Action"]) {
      mounted.type(text)
      assert.deepEqual(mounted.labels(), [])
      mounted.enter()
      assert.equal(mounted.text(), text)
    }
    assert.deepEqual(mounted.reports, [UNKNOWN_COMMAND_NOTICE, UNKNOWN_COMMAND_NOTICE])
    assert.equal(mounted.sent.length, 0)
    for (const text of ["/compact now", "/probe requested change", "/auto compact"]) {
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
    assert.deepEqual(mounted.commands, [{ name: "inspect", args: "" }])
    // Once the catalog is known, slash text that no command owns is refused and comes back.
    assert.deepEqual(mounted.sent, [])
    assert.deepEqual(mounted.reports, [UNKNOWN_COMMAND_NOTICE])
    assert.equal(mounted.text(), "/summ")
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
