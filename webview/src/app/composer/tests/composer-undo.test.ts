import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

test("sent text leaves nothing for iOS to undo, and typing keeps its undo history (PI-INTERACTION-310)", async () => {
  const mounted = mountComposerSubmission({ touch: true })
  const clearedBy = async (action: () => void | Promise<void>): Promise<boolean> => {
    const before = mounted.undoCleared()
    await action()
    return mounted.undoCleared() > before
  }
  try {
    assert.equal(await clearedBy(() => mounted.type("a message")), false)
    assert.equal(await clearedBy(() => mounted.send()), true)
    assert.equal(mounted.text(), "")
    mounted.type("/compact")
    assert.equal(await clearedBy(() => mounted.send()), true)
    mounted.type("! ls")
    assert.equal(await clearedBy(async () => { mounted.enter(); await mounted.answer() }), true)
    assert.equal(mounted.text(), "")
    mounted.openSubagent()
    mounted.type("to the agent")
    assert.equal(await clearedBy(async () => { mounted.send(); await mounted.accept() }), true)
    assert.equal(mounted.text(), "")
  } finally { mounted.dispose() }
})
