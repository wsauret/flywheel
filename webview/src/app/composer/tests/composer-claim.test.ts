import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { isBareTypingKey } from "../composer-claim.js"
import { mountComposerPair, mountComposerSubmission } from "../composer-submission-loader-fixture.js"

const key = (name: string, modifiers: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; isComposing: boolean }> = {}) =>
  ({ key: name, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...modifiers })

describe("composer key claim", () => {
  test("takes a bare printable key, including the slash that opens the command menu", () => {
    assert.equal(isBareTypingKey(key("/"), false), true)
    assert.equal(isBareTypingKey(key("h"), false), true)
  })

  test("takes a character typed with Option on an Apple keyboard, and no Alt chord elsewhere", () => {
    assert.equal(isBareTypingKey(key("@", { altKey: true }), true), true)
    assert.equal(isBareTypingKey(key("@", { altKey: true }), false), false)
    assert.equal(isBareTypingKey(key("@", { altKey: true, ctrlKey: true }), true), false)
    assert.equal(isBareTypingKey(key("@", { altKey: true, metaKey: true }), true), false)
    assert.equal(isBareTypingKey(key("Dead", { altKey: true }), true), false)
    assert.equal(isBareTypingKey(key("\u00a0", { altKey: true }), true), false, "Option+Space types a no-break space")
  })

  test("leaves named keys, shortcuts, space, and composed input where they landed", () => {
    assert.equal(isBareTypingKey(key("k", { metaKey: true }), false), false)
    assert.equal(isBareTypingKey(key("k", { ctrlKey: true }), false), false)
    assert.equal(isBareTypingKey(key("k", { altKey: true }), false), false)
    assert.equal(isBareTypingKey(key(" "), false), false)
    assert.equal(isBareTypingKey(key("a", { isComposing: true }), false), false)
    assert.equal(isBareTypingKey(key("Enter"), false), false)
  })
})

test("typing outside the composer focuses it, except for a key that another control took (PI-INTERACTION-010)", () => {
  const mounted = mountComposerSubmission()
  const focused = () => mounted.field().ownerDocument.activeElement === mounted.field()
  try {
    mounted.pressOutside("[", true)
    assert.equal(focused(), false, "a bracket that moved the agent view leaves the next bracket to it")
    mounted.pressOutside("[", false)
    assert.equal(focused(), true)
  } finally { mounted.dispose() }
})

const QUESTION = {
  kind: "question" as const, toolUseId: "ask", timestamp: 1,
  questions: [{ question: "Which file?", multiSelect: false, choices: [{ kind: "option" as const, choiceId: "a", label: "a.ts" }, { kind: "freeform" as const, label: "Other" }] }],
}

test("a bare key goes to the composer that had the keyboard last, and to the center when none had", async () => {
  const pair = await mountComposerPair()
  const focused = () => [pair.center.hasFocus(), pair.beside.hasFocus()]
  try {
    pair.press("h")
    assert.deepEqual(focused(), [true, false])
    pair.beside.field().focus()
    pair.blur()
    pair.press("h")
    assert.deepEqual(focused(), [false, true])
    pair.closeBeside()
    pair.press("h")
    assert.deepEqual(focused(), [true, false])
  } finally { pair.dispose() }
})

test("a number answers the question in the center only while no other composer had the keyboard last", async () => {
  const pair = await mountComposerPair({ question: QUESTION })
  try {
    pair.beside.field().focus()
    pair.blur()
    pair.press("1")
    assert.deepEqual([pair.answers, pair.beside.hasFocus()], [[], true])
    pair.center.field().parent?.parent?.children.find((node) => String(node.properties.class).includes("question-panel"))?.focus()
    pair.blur()
    pair.press("1")
    assert.deepEqual([pair.answers, pair.beside.hasFocus()], [["ask"], false])
  } finally { pair.dispose() }
})

test("a page command and Find act on the view that had the keyboard last, and words go to the center once the agent beside it finished", async () => {
  const pair = await mountComposerPair()
  try {
    pair.prompts.prompt()?.insertText("one")
    pair.prompts.view()?.openFind()
    assert.deepEqual([pair.center.text(), pair.beside.text(), pair.finds], ["one", "", ["center"]])
    pair.beside.field().focus()
    pair.blur()
    pair.prompts.prompt()?.insertText("two")
    pair.prompts.view()?.openFind()
    assert.deepEqual([pair.center.text(), pair.beside.text(), pair.finds], ["one", "two", ["center", "beside"]])
    pair.beside.type("")
    await pair.completeChild()
    pair.blur()
    pair.prompts.view()?.openFind()
    assert.equal(pair.finds.at(-1), "beside", "the finished agent's transcript is still there to search")
    pair.press("h")
    pair.prompts.prompt()?.insertText("three")
    assert.deepEqual([pair.center.hasFocus(), pair.center.text()], [true, "one\nthree"])
  } finally { pair.dispose() }
})
