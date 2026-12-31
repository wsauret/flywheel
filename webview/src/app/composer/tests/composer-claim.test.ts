import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { isBareTypingKey } from "../composer-claim.js"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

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
