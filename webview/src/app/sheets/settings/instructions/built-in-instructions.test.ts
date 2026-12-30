import assert from "node:assert/strict"
import { test } from "node:test"

import { changePromptSections, PROMPT_SECTION_SWITCHES, type PromptSectionPreview } from "../../../../../../src/protocol/settings/prompt-sections.js"
import { buildMemoryHostFixture } from "../../../../test-support/budget-render-test-loader.js"

const { mountInstructions }: typeof import("./built-in-instructions-fixture.js") = await buildMemoryHostFixture(new URL("built-in-instructions-fixture.tsx", import.meta.url))

/** Each of the nine with text for the chat, words that stand in for a passage, and text that only the agents get. */
const previews = (words = "first"): readonly PromptSectionPreview[] => PROMPT_SECTION_SWITCHES.map(({ id }) => ({ id, texts: [
  { reader: { kind: "chat" }, passages: [{ on: `${id} ${words}\n  - nested`, off: "" }, { on: `${id} on`, off: `${id} off` }] },
  { reader: { kind: "agents" }, passages: [{ on: `${id} for agents`, off: "" }] },
] }))
const passagesOf = (words?: string) => new Map(previews(words).map(({ id, texts }) => [id, texts.flatMap(({ passages }) => passages.flatMap(({ on, off }) => [on, off])).filter((text) => text !== "")]))
const ROW = ["built-in", "Built-in instructions"] as const

test("each highlight shows exactly the text of its switch, from one read, and writes nothing", async () => {
  const ui = mountInstructions({ answer: previews })
  try {
    ui.open(...ROW)
    await ui.settle()
    assert.deepEqual(ui.passages(), passagesOf().get("publishing"), "the preview beside the list starts with the first switch")
    const box = ui.textBox()
    for (const highlight of [ui.hover, ui.focus, ui.tap]) {
      for (const { id, name } of PROMPT_SECTION_SWITCHES.toReversed()) {
        if (box) box.scrollTop = 500
        highlight(name)
        assert.deepEqual(ui.passages(), passagesOf().get(id), name)
        assert.equal(box?.scrollTop, 0, "a new text starts at its top")
        const size = [`${id} first\n  - nested`, `${id} on`, `${id} for agents`].join("").length
        assert.equal(ui.head(), `${name}On · ${size} characters`)
      }
    }
    assert.match(ui.text(), /While this is off, it says instead:.*Only the agents that this session starts get this:/s)
    assert.deepEqual(ui.reads, ["chat"], "an agent in front reads the texts of its chat")
    assert.deepEqual(ui.writes, [])
  } finally { ui.dispose() }
})

test("a switch writes its own edit, keeps its text while it is off, and moves no row or preview", async () => {
  const second = Promise.withResolvers<readonly PromptSectionPreview[]>()
  let read = 0
  const ui = mountInstructions({ answer: () => read++ === 0 ? previews() : second.promise })
  try {
    ui.open(...ROW)
    await ui.settle()
    ui.press("Elegant design")
    assert.deepEqual(ui.writes, [{ kind: "change-prompt-sections", change: { kind: "turn", id: "design", on: false } }])
    const row = ui.row("Elegant design")
    const preview = ui.preview()
    const box = ui.textBox()
    if (box) box.scrollTop = 120
    ui.publish(changePromptSections([], { kind: "turn", id: "design", on: false }))
    await ui.settle()
    assert.equal(ui.toggle("Elegant design")?.properties["aria-checked"], false)
    assert.match(ui.head(), /^Elegant designOff, not sent · \d+ characters$/)
    assert.deepEqual(ui.passages(), passagesOf().get("design"), "the text stays while the next read runs")
    second.resolve(previews("second"))
    await ui.settle()
    assert.deepEqual(ui.passages(), passagesOf("second").get("design"))
    assert.deepEqual([ui.row("Elegant design"), ui.preview(), ui.textBox(), box?.scrollTop], [row, preview, box, 120])
    assert.deepEqual(ui.reads, ["chat", "chat"])
    ui.publish(["design"])
    await ui.settle()
    assert.equal(ui.reads.length, 2, "an equal list reads nothing")
  } finally { ui.dispose() }
})

test("Worktrees says why it is off with Commit and push, and one control turns every section on", async () => {
  const ui = mountInstructions({ answer: previews })
  try {
    ui.open(...ROW)
    await ui.settle()
    assert.equal(ui.button("Turn every section on")?.properties["aria-disabled"], true)
    ui.publish(["publishing", "from-a-newer-build"])
    ui.hover("Worktrees")
    assert.equal(ui.detail("Worktrees"), "Off while Commit and push is off")
    assert.deepEqual([ui.toggle("Worktrees")?.properties["aria-checked"], ui.toggle("Worktrees")?.properties.disabled], [false, true])
    assert.match(ui.head(), /^WorktreesOff while Commit and push is off, not sent/)
    assert.equal(ui.button("Turn every section on")?.properties["aria-disabled"], undefined)
    ui.click("Turn every section on")
    assert.deepEqual(ui.writes, [{ kind: "change-prompt-sections", change: { kind: "all-on" } }])
    ui.publish(["from-a-newer-build"])
    assert.equal(ui.detail("Worktrees"), "Make each edit in a separate Git worktree.")
    assert.equal(ui.toggle("Worktrees")?.properties["aria-checked"], true)
    assert.match(ui.all(), /A change applies from each session's next message\./)
  } finally { ui.dispose() }
})

test("on a narrow page only a tap on a name opens the preview, under its row, and the row keeps its place", async () => {
  const ui = mountInstructions({ answer: previews, narrow: true })
  try {
    ui.open(...ROW)
    await ui.settle()
    ui.hover("Logging")
    ui.press("Logging")
    assert.equal(ui.isOpen(), false, "the switch is its own target")
    assert.equal(ui.writes.length, 1)
    ui.tap("Commit and push")
    assert.deepEqual([ui.isOpen(), ui.under()], [true, "Commit and push"])
    const page = ui.page()
    if (page) page.scrollTop = 400
    ui.tap("Logging")
    assert.deepEqual([ui.under(), ui.passages()], ["Logging", passagesOf().get("logging")])
    assert.equal(page?.scrollTop, 100, "the box left its place above the row, and the page follows by its height")
    assert.deepEqual(ui.preview()?.properties.scrolledIntoView, { block: "nearest" })
    ui.tap("Logging")
    assert.equal(ui.isOpen(), false)
    assert.equal(ui.writes.length, 1)
  } finally { ui.dispose() }
})

test("a settings search finds each switch by its name, says whether it is on, and opens the view on it", async () => {
  for (const { id, name, description } of PROMPT_SECTION_SWITCHES) {
    const ui = mountInstructions({ answer: previews, narrow: true })
    try {
      ui.open(name, name)
      const result = `${name}Agents & workflows › Built-in instructions${description}`
      assert.ok(ui.all().includes(`${result}On`), ui.all())
      ui.publish([id])
      assert.ok(ui.all().includes(`${result}Off`), ui.all())
      ui.publish([])
      await ui.settle()
      assert.deepEqual([ui.isOpen(), ui.under(), ui.passages()], [true, name, passagesOf().get(id)])
      assert.deepEqual(ui.writes, [])
    } finally { ui.dispose() }
  }
})

test("a section without text gives its reason, a failed read can run again, and no chat reads nothing", async () => {
  const reason = "Flywheel has no extra guidance for plain-model."
  let fails = true
  const ui = mountInstructions({ answer: () => {
    if (fails) throw new Error("The chat is not ready.")
    return previews().map((preview) => preview.id === "model-tuning" ? { id: preview.id, texts: [], reason } : preview)
  } })
  try {
    ui.open(...ROW)
    await ui.settle()
    assert.match(ui.text(), /^Could not read the text: The chat is not ready\./)
    fails = false
    ui.click("Retry")
    await ui.settle()
    ui.hover("Model tuning")
    assert.deepEqual([ui.head(), ui.text()], ["Model tuningOn", reason])
  } finally { ui.dispose() }
  const empty = mountInstructions({ answer: previews, noChat: true })
  try {
    empty.open(...ROW)
    await empty.settle()
    assert.equal(empty.text(), "Open a session to read the text that it sends.")
    assert.deepEqual(empty.reads, [])
  } finally { empty.dispose() }
})

/** Compares nodes by identity, because two mounts of one row are deeply equal. */
const assertSame = (actual: readonly unknown[], expected: readonly unknown[], message?: string): void => {
  assert.deepEqual(actual.map((node, index) => node === expected[index]), expected.map(() => true), message)
}

test("the text and its count stay while the text of the next chat is read, also through no chat, and leave with the reason when it cannot be read", async () => {
  let answer: () => readonly PromptSectionPreview[] | Promise<readonly PromptSectionPreview[]> = previews
  const ui = mountInstructions({ answer: () => answer() })
  try {
    ui.open(...ROW)
    await ui.settle()
    const [head, text, nodes] = [ui.head(), ui.text(), ui.passageNodes()]
    assert.match(head, /characters/)
    assert.ok(nodes.length > 0)
    const next = Promise.withResolvers<readonly PromptSectionPreview[]>()
    answer = () => next.promise
    ui.show("chat-b")
    await ui.settle()
    assert.deepEqual([ui.head(), ui.text()], [head, text])
    assertSame(ui.passageNodes(), nodes)
    assert.match(ui.all(), /Updating…/)
    next.resolve(structuredClone(previews()))
    await ui.settle()
    assert.deepEqual([ui.head(), ui.text()], [head, text])
    assertSame(ui.passageNodes(), nodes)
    assert.doesNotMatch(ui.all(), /Updating…/)

    ui.show(undefined)
    assert.equal(ui.text(), "Open a session to read the text that it sends.")
    answer = () => Promise.reject(new Error("The chat is not ready."))
    ui.show("chat-c")
    await ui.settle()
    assert.match(ui.text(), /Could not read the text: The chat is not ready\./)
    const late = Promise.withResolvers<readonly PromptSectionPreview[]>()
    answer = () => late.promise
    ui.click("Retry")
    await ui.settle()
    assert.match(ui.text(), /Could not read the text/)
    ui.show("chat-e")
    await ui.settle()
    assert.equal(ui.text(), "Reading…", "the reason belongs to the chat whose read failed")
    late.resolve(previews())
    await ui.settle()
    assert.equal(ui.text(), text)
    answer = () => Promise.reject(new Error("The chat is not ready."))
    ui.show("chat-d")
    await ui.settle()
    assert.doesNotMatch(ui.text(), new RegExp(text.slice(0, 20)))
    assert.match(ui.text(), /Could not read the text/)
  } finally { ui.dispose() }
})

test("a failed reread keeps the text and says why in words, and its strip keeps its node while Retry reads and fails again", async () => {
  let answer: () => readonly PromptSectionPreview[] | Promise<readonly PromptSectionPreview[]> = previews
  const ui = mountInstructions({ answer: () => answer() })
  try {
    ui.open(...ROW)
    await ui.settle()
    const nodes = ui.passageNodes()
    const header = ui.header()
    assert.equal(ui.notice(), undefined)
    answer = () => Promise.reject(new Error("The chat is not ready."))
    ui.publish(["design"])
    await ui.settle()
    assertSame(ui.passageNodes(), nodes)
    assert.match(ui.noticeText(), /Not updated: The chat is not ready\. ?Retry$/)
    assert.equal(ui.header(), header, "the failure takes no room beside the title")
    const [notice, retry] = [ui.notice(), ui.button("Retry")]
    const again = Promise.withResolvers<readonly PromptSectionPreview[]>()
    answer = () => again.promise
    ui.click("Retry")
    await ui.settle()
    assert.match(ui.header(), /Updating…/)
    assertSame([ui.notice(), ui.button("Retry")], [notice, retry], "the pressed button keeps its node and the focus")
    again.reject(new Error("The chat is gone."))
    await ui.settle()
    assertSame([ui.notice(), ui.button("Retry")], [notice, retry])
    assert.match(ui.noticeText(), /The chat is gone\./)
    answer = () => previews("second")
    ui.click("Retry")
    await ui.settle()
    assert.equal(ui.notice(), undefined)
    assert.deepEqual(ui.passages(), passagesOf("second").get("publishing"))
  } finally { ui.dispose() }
})

test("the words of a first read and of its failure stand where the remark of no chat stood", async () => {
  const first = Promise.withResolvers<readonly PromptSectionPreview[]>()
  const ui = mountInstructions({ answer: () => first.promise, noChat: true })
  try {
    ui.open(...ROW)
    await ui.settle()
    const remark = ui.wordsClass()
    assert.equal(remark, "instructions-remark")
    ui.show("chat")
    await ui.settle()
    assert.match(ui.text(), /Reading…/)
    assert.equal(ui.wordsClass(), remark)
    first.reject(new Error("The chat is not ready."))
    await ui.settle()
    assert.match(ui.text(), /Could not read the text/)
    assert.equal(ui.wordsClass(), remark)
  } finally { ui.dispose() }
})
