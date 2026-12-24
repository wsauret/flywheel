import assert from "node:assert/strict"
import { test } from "node:test"

import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { HydratedOutputRange } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { fakeViewState } from "../../client-context-fixture.js"
import { copyAnswer } from "./answer-copy.js"

const SOURCE = "Run\n\n```sh\nbun test\n```"
const answer: FrontendOutputBlock = { kind: "text", id: "a", content: SOURCE, timestamp: 1 }

/** A page whose browser takes or refuses clipboard writes, and a runtime that serves `served` when it is let go. */
function page(options: { readonly held: readonly FrontendOutputBlock[]; readonly served?: readonly FrontendOutputBlock[]; readonly refuses?: boolean }) {
  const writes: (string | Promise<string>)[] = []
  const reports: string[] = []
  const release = Promise.withResolvers<void>()
  const saved = [[navigator, "clipboard"], [globalThis, "ClipboardItem"], [globalThis, "document"]] as const
  const descriptors = saved.map(([owner, name]) => Object.getOwnPropertyDescriptor(owner, name))
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (text: string) => { writes.push(text); if (options.refuses) throw new Error("denied") },
    write: async ([item]: readonly { readonly data: { readonly "text/plain": Promise<Blob> } }[]) => {
      const text = item!.data["text/plain"].then((blob) => blob.text())
      writes.push(text)
      await text
    },
  } })
  Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: class { constructor(readonly data: { readonly "text/plain": Promise<Blob> }) {} } })
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement: () => ({ style: {}, setAttribute() {}, select() {}, remove() {} }), body: { append() {} }, execCommand: () => false,
  } })
  const range = (blocks: readonly FrontendOutputBlock[]): HydratedOutputRange => ({
    kind: "ok", consistencyToken: "token", anchor: { kind: "tail" }, blocks, streamingToolText: {}, streamingOutputChars: 0,
    window: { startBlockIndex: 0, endBlockIndex: blocks.length - 1, hasBefore: false, hasAfter: false, contentBytes: 0 },
  })
  const state = { ...fakeViewState({ blocks: options.held }), sessionId: "chat" }
  return {
    writes, reports, release: release.resolve,
    copy: (argument?: string) => copyAnswer({
      state: () => state,
      connection: fakeRuntimeConnection({ queries: { outputRange: async () => { await release.promise; return range(options.served ?? []) } } }),
      report: (severity, message) => { reports.push(`${severity}: ${message}`) },
    }, argument),
    [Symbol.dispose]() {
      for (const [index, [owner, name]] of saved.entries()) {
        const descriptor = descriptors[index]
        if (descriptor === undefined) Reflect.deleteProperty(owner, name)
        else Object.defineProperty(owner, name, descriptor)
      }
    },
  }
}

test("a held answer reaches the clipboard in the turn of the tap", async () => {
  using mounted = page({ held: [answer] })
  const copied = mounted.copy()
  assert.deepEqual(mounted.writes, [SOURCE])
  await copied
  await mounted.copy("1")
  assert.deepEqual(mounted.writes, [SOURCE, "bun test"])
  assert.deepEqual(mounted.reports, ["info: Answer copied. Use /copy 1 for its code block.", "info: Code block copied."])
})

test("an answer that must be read starts its clipboard write before the read ends", async () => {
  using mounted = page({ held: [], served: [answer] })
  const copied = mounted.copy()
  assert.equal(mounted.writes.length, 1)
  mounted.release()
  await copied
  assert.equal(await mounted.writes[0], SOURCE)
  assert.deepEqual(mounted.reports, ["info: Answer copied. Use /copy 1 for its code block."])
})

test("the notice never claims a copy that did not happen", async () => {
  using refused = page({ held: [answer], refuses: true })
  await refused.copy()
  assert.deepEqual(refused.reports, ["warning: Could not copy the answer. Check clipboard access and try again."])
  await refused.copy("7")
  assert.equal(refused.reports.at(-1), "warning: The last answer has only code block 1")
  assert.equal(refused.writes.length, 1)
  using empty = page({ held: [], served: [] })
  empty.release()
  await empty.copy()
  assert.deepEqual(empty.reports, ["warning: There is no answer to copy yet"])
})
