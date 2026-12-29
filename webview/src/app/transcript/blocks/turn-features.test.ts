import assert from "node:assert/strict"
import { test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { mountUserMessage } from "../render-ownership-loader-fixture.js"

test("overlapping message mounts restore the original measurement globals in either disposal order", () => {
  const before = ["getComputedStyle", "ResizeObserver"].map(name => Object.getOwnPropertyDescriptor(globalThis, name))
  const block: Extract<FrontendOutputBlock, { kind: "userMessage" }> = { kind: "userMessage", id: "overlap", content: "Text", timestamp: 0, pending: false, injected: false }
  for (const reverse of [false, true]) {
    const first = mountUserMessage(block)
    const second = mountUserMessage({ ...block, id: "second" })
    try {
      if (reverse) { second.dispose(); first.dispose() }
      else { first.dispose(); second.dispose() }
      assert.deepEqual(["getComputedStyle", "ResizeObserver"].map(name => Object.getOwnPropertyDescriptor(globalThis, name)), before)
    } finally { first.dispose(); second.dispose() }
  }
})

test("person text exposes a control only beyond eight rendered lines and keeps expansion through remounts", async () => {
  const block: Extract<FrontendOutputBlock, { kind: "userMessage" }> = { kind: "userMessage", id: "long", content: "A message that wraps", timestamp: 0, pending: false, injected: false }
  let mounted = mountUserMessage(block)
  // A place saved by v0.1.7 names the block and not the message as sent.
  mounted.disclosure.adopt("render-ownership", { open: ["userMessage:saved:text"] })
  const reopened = mountUserMessage({ ...block, id: "saved", submissionIds: ["sent"] }, undefined, mounted.disclosure)
  try {
    await Promise.resolve()
    reopened.measureHeight(180)
    assert.match(reopened.text(), /Show less/)
    reopened.toggleText()
    assert.match(reopened.text(), /Show more/)
    assert.deepEqual(mounted.hydrationRequests, [])
    assert.equal(mounted.images().length, 0)
    mounted.measureHeight(160)
    assert.doesNotMatch(mounted.text(), /Show more|Show less/)
    mounted.measureHeight(180)
    assert.match(mounted.text(), /Show more/)
    mounted.toggleText()
    assert.match(mounted.text(), /Show less/)
    const disclosure = mounted.disclosure
    mounted.dispose()
    mounted = mountUserMessage(block, undefined, disclosure)
    await Promise.resolve()
    mounted.measureHeight(180)
    assert.match(mounted.text(), /Show less/)
    mounted.toggleText()
    assert.match(mounted.text(), /Show more/)
    mounted.measureHeight(80)
    assert.doesNotMatch(mounted.text(), /Show more|Show less/)
  } finally { mounted.dispose(); reopened.dispose() }
})
