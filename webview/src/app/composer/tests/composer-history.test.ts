import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"
import { createProjectHistory } from "../composer-history.js"

test("project history limits recall to the newest 500 submissions and skips consecutive repeats", () => {
  const history = createProjectHistory({}, assert.fail)
  for (let i = 0; i <= 500; ++i) history.add(`message ${i}`)
  history.add("  message 500 ")
  const entries = history.read()
  assert.equal(entries.length, 500)
  assert.deepEqual(entries.slice(0, 2), ["message 500", "message 499"])
  assert.equal(entries.at(-1), "message 1")
})

test("History recalls this device's project submissions across chats and launches, without sending or replacing a draft", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } })
  const scope = "machine-a:project-a"
  try {
    const first = mountComposerSubmission({ inputScope: scope })
    try {
      first.type("check the parser")
      await first.attach("file.txt")
      first.send()
      await first.accept()
      first.openChat("second")
      first.type('/search "My File"')
      first.enter()
      first.type(`Bearer ${"x".repeat(20)}`)
      first.send()
      await first.accept()
      assert.doesNotMatch([...values.values()].join(""), /Bearer|file.txt|Y29udGVudHM=/)
    } finally { first.dispose() }
    for (const inputScope of ["machine-b:project-a", "machine-a:project-b", scope]) {
      const mounted = mountComposerSubmission({ inputScope })
      try {
        mounted.type("draft")
        mounted.openAttachments()
        mounted.pickMenu("History")
        if (inputScope !== scope) {
          assert.equal(mounted.menuItems().includes("check the parser"), false)
          continue
        }
        assert.deepEqual(mounted.menuItems().slice(-2), ['/search "My File"', "check the parser"])
        mounted.pickMenu("check the parser")
        assert.equal(mounted.text(), "draft\ncheck the parser")
        assert.equal(mounted.attachmentCount(), 0)
        assert.deepEqual(mounted.sent, [])
        assert.deepEqual(mounted.commands, [])
      } finally { mounted.dispose() }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})

test("the add menu and its History stay open through a repaint of the same session, and close when another opens", async () => {
  const mounted = mountComposerSubmission({ inputScope: "machine:project" })
  try {
    mounted.type("first message")
    mounted.send()
    await mounted.accept()
    mounted.openAttachments()
    const menu = () => mounted.elements().find(node => node.properties.role === "menu")
    const shown = menu()
    assert.ok(shown)
    mounted.publish({ streamingOutputChars: 40 })
    assert.equal(menu(), shown)
    mounted.pickMenu("History")
    assert.ok(mounted.menuItems().includes("first message"))
    const history = menu()
    mounted.publish({ streamingOutputChars: 80 })
    assert.equal(menu(), history)
    assert.ok(history)
    mounted.openChat("second")
    assert.equal(menu(), undefined)
  } finally { mounted.dispose() }
})

for (const switched of [false, true]) test(`History restores a queued file beside newer typing and files (switched=${switched})`, async () => {
  const mounted = mountComposerSubmission()
  try {
    mounted.work()
    mounted.queue()
    mounted.hold()
    mounted.openAttachments()
    mounted.pickMenu("History")
    mounted.pickMenu("Recall pending message")
    mounted.type("new draft")
    await mounted.attach("a.txt")
    const chip = mounted.elements().find(node => node.properties.class === "attachment-chip")
    assert.ok(chip)
    if (switched) {
      mounted.openChat("other")
      mounted.type("unrelated")
    }
    await mounted.answer()
    assert.equal(mounted.recalls(), 1)
    if (switched) {
      assert.equal(mounted.text(), "unrelated")
      assert.equal(mounted.attachmentCount(), 0)
      mounted.openChat("chat")
    } else assert.ok(mounted.elements().includes(chip))
    assert.equal(mounted.text(), "new draft\nqueued words")
    assert.equal(mounted.sent.length, 0)
    assert.equal(mounted.attachmentCount(), 2)
    mounted.send()
    assert.equal(mounted.sent[0]?.text, "new draft\nqueued words\n[File #1 a.txt] [File #2 a.txt]")
    assert.deepEqual(mounted.sent[0]?.attachments?.map(file => file.data), ["Y29udGVudHM=", "YQ=="])
    await mounted.accept()
    mounted.openAttachments()
    mounted.pickMenu("History")
    assert.ok(mounted.menuItems().includes("new draft\nqueued words"))
    assert.doesNotMatch(mounted.menuItems().join(""), /a\.txt|YQ==|Y29udGVudHM=/)
  } finally { mounted.dispose() }
})

test("a selection added while a sent message is recalled stays when Down leaves history", async () => {
  const mounted = mountComposerSubmission({ caret: "end" })
  try {
    mounted.publishSent(["fix the parser"])
    mounted.key("ArrowUp")
    await mounted.settle()
    mounted.insertText("Selection: src/a.ts:10-20")
    mounted.key("ArrowDown")
    await mounted.settle()
    assert.equal(mounted.text(), "fix the parser\nSelection: src/a.ts:10-20")
  } finally { mounted.dispose() }
})

test("the draft that a recalled message holds aside is the draft that returned words follow and that a session switch keeps", async () => {
  const mounted = mountComposerSubmission({ caret: "end" })
  try {
    mounted.publishSent(["fix the parser"])
    mounted.type("my draft")
    mounted.key("ArrowUp")
    await mounted.settle()
    assert.equal(mounted.text(), "fix the parser")
    mounted.appendInput("chat", "unread child words")
    assert.equal(mounted.text(), "my draft\n\nunread child words")
    mounted.type("my words")
    mounted.key("ArrowUp")
    await mounted.settle()
    assert.equal(mounted.text(), "fix the parser")
    mounted.openChat("other")
    mounted.openChat("chat")
    assert.equal(mounted.text(), "my words")
  } finally { mounted.dispose() }
})
