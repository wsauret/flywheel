import assert from "node:assert/strict"
import { test } from "node:test"

import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import type { LinkedFileQuery, LinkedFileRefusal, LinkedFileResult } from "../../../../src/protocol/transcript/linked-file-protocol-types.js"
import { runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"
import { linkedFileTransfer, saveLinkedFile } from "./linked-file.js"

const LINK = { sessionId: "chat", blockId: "text:1", path: "data.csv" }
const content = new TextEncoder().encode("0123456789")

function runtime(answer: (query: LinkedFileQuery, call: number) => LinkedFileResult | undefined = () => undefined) {
  const queries: LinkedFileQuery[] = []
  const piece = (query: LinkedFileQuery): LinkedFileResult =>
    ({ kind: "piece", name: "data.csv", path: "/real/data.csv", size: content.byteLength, version: "v1", data: Buffer.from(content.subarray(query.offset, query.offset + 4)).toString("base64") })
  const query = runtimeQuery({ linkedFile: async (request) => { queries.push(request); return answer(request, queries.length) ?? piece(request) } })
  return { queries, transfer: linkedFileTransfer({ query }, LINK) }
}

test("a file arrives in order, one query per piece, each naming the first piece's version", async () => {
  const { queries, transfer } = runtime()
  const seen: number[] = []
  assert.equal(queries.length, 0, "a link that nobody opened asks for nothing")
  const outcome = await transfer.read(new AbortController().signal, ({ received }) => { seen.push(received) })
  assert.equal(outcome?.kind, "ready")
  assert.deepEqual(outcome.file.bytes, content)
  assert.equal(outcome.file.path, "/real/data.csv")
  assert.deepEqual(seen, [4, 8, 10])
  assert.deepEqual(queries, [
    { type: "linkedFile", ...LINK, offset: 0 },
    { type: "linkedFile", ...LINK, offset: 4, version: "v1" },
    { type: "linkedFile", ...LINK, offset: 8, version: "v1" },
  ])
})

test("an abort between pieces stops the queries", async () => {
  const { queries, transfer } = runtime()
  const closed = new AbortController()
  assert.equal(await transfer.read(closed.signal, () => { closed.abort() }), undefined)
  assert.equal(queries.length, 1)
})

test("a lost connection says so, and another read continues from what arrived", async () => {
  const { queries, transfer } = runtime((_query, call) => { if (call === 2) throw new RuntimeLaneLost(new Error("gone")); return undefined })
  const signal = new AbortController().signal
  assert.deepEqual(await transfer.read(signal, () => {}), { kind: "failed", again: true, message: "The connection to Flywheel was lost." })
  const outcome = await transfer.read(signal, () => {})
  assert.equal(outcome?.kind === "ready" && Buffer.from(outcome.file.bytes).toString(), "0123456789")
  assert.deepEqual(queries.map(({ offset }) => offset), [0, 4, 4, 8])
})

test("a file that changed starts over, and every refusal has its own sentence", async () => {
  const { queries, transfer } = runtime((_query, call) => call === 2 ? { kind: "refused", reason: "changed" } : undefined)
  const signal = new AbortController().signal
  assert.equal((await transfer.read(signal, () => {}))?.kind, "failed")
  assert.equal((await transfer.read(signal, () => {}))?.kind, "ready")
  assert.deepEqual(queries.map(({ offset, version }) => [offset, version]), [[0, undefined], [4, "v1"], [0, undefined], [4, "v1"], [8, "v1"]])

  const say = async (reason: LinkedFileRefusal) => {
    const outcome = await runtime(() => ({ kind: "refused", reason })).transfer.read(signal, () => {})
    return outcome?.kind === "failed" ? [outcome.message, outcome.again] : undefined
  }
  assert.deepEqual(await say("missing"), ["There is no file at this path.", false])
  assert.deepEqual(await say("not-a-file"), ["This path is a folder or a special file. Only regular files open here.", false])
  assert.deepEqual(await say("too-large"), ["This file is over 25 MB, the limit for opening a file here.", false])
  assert.deepEqual(await say("changed"), ["This file changed while it transferred.", true])
})

/** The members of a page that Save reaches. */
function page(touch: boolean, share: (data: ShareData) => Promise<void>) {
  const clicks: { href: string; download: string }[] = []
  const anchor = { href: "", download: "", click() { clicks.push({ href: this.href, download: this.download }) } }
  const members = {
    matchMedia: (query: string) => ({ matches: touch && query === "(pointer: coarse)" }),
    navigator: { canShare: () => true, share },
    document: { createElement: () => anchor },
  }
  // SAFETY: Save reads only the members above.
  // oxlint-disable-next-line typescript/consistent-type-assertions, anti-slop/no-chained-type-assertions -- boundary: a browser window has no test double here
  return { clicks, window: members as unknown as Window }
}

test("Save hands the held bytes over as a typeless file: to the share sheet on touch, as a download elsewhere", async () => {
  const file = { name: "page.html", path: "/real/page.html", bytes: new Uint8Array(content) }
  const shared: File[] = []
  const touch = page(true, async ({ files }) => { shared.push(...files ?? []) })
  const saving = saveLinkedFile(file, touch.window)
  assert.equal(shared.length, 1, "the share starts inside the tap")
  await saving
  assert.deepEqual([shared[0]?.name, shared[0]?.type, await shared[0]?.text()], ["page.html", "application/octet-stream", "0123456789"])
  assert.equal(touch.clicks.length, 0)

  await saveLinkedFile(file, page(true, async () => { throw new DOMException("closed", "AbortError") }).window)
  await assert.rejects(saveLinkedFile(file, page(true, async () => { throw new DOMException("no", "NotAllowedError") }).window))

  using timer = holdTimeouts()
  const desktop = page(false, async () => { throw new Error("a desktop browser gets a download") })
  await saveLinkedFile(file, desktop.window)
  assert.equal(desktop.clicks[0]?.download, "page.html")
  const saved = await (await fetch(desktop.clicks[0]!.href)).blob()
  assert.deepEqual([saved.type, await saved.text()], ["application/octet-stream", "0123456789"])
  timer.run()
})

/** Holds the timer that releases a download's address, so no test waits for it. */
function holdTimeouts() {
  const original = globalThis.setTimeout
  const held: (() => void)[] = []
  Reflect.set(globalThis, "setTimeout", (release: () => void) => { held.push(release); return 0 })
  return { run() { for (const release of held) release() }, [Symbol.dispose]() { Reflect.set(globalThis, "setTimeout", original) } }
}
