import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import type { LinkedFileQuery, LinkedFileResult } from "../../../../src/protocol/transcript/linked-file-protocol-types.js"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("file-viewer-fixture.tsx", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  format: "esm",
  plugins: [{ name: "file-viewer-memory-host", setup(builder) { builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host")) } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((candidate) => candidate.kind === "entry-point")
if (!output) throw new Error("File viewer fixture build produced no JavaScript")
const { mountFileViewer }: typeof import("./file-viewer-fixture.js") = await importBuiltModule(output)

/** Serves `content` as the runtime does, `pieceBytes` at a time. */
const serve = (name: string, content: string, pieceBytes = 1024) => async (query: LinkedFileQuery): Promise<LinkedFileResult> => {
  const bytes = Buffer.from(content)
  return { kind: "piece", name, path: `/real/${name}`, size: bytes.byteLength, version: "v1", data: bytes.subarray(query.offset, query.offset + pieceBytes).toString("base64") }
}

test("an image shows with the zoom controls and Save, under its real path", async () => {
  const mounted = mountFileViewer("out/chart.png", serve("chart.png", "png"))
  try {
    assert.match(mounted.text(), /out\/chart\.png/, "the link's path shows until the real one is known")
    await mounted.settle()
    assert.match(String(mounted.element("img")?.properties.src), /^blob:/)
    assert.ok(mounted.button("Fit"))
    assert.ok(mounted.button("Save"))
    assert.match(mounted.text(), /\/real\/chart\.png/)
    const onLoad = mounted.element("img")?.properties.onLoad
    if (typeof onLoad !== "function") throw new TypeError("the image hears no load")
    onLoad({ currentTarget: { naturalWidth: 8, naturalHeight: 8 } })
    assert.equal(mounted.focused()?.properties["aria-label"], "Image, scroll to inspect", "the arrow keys scroll the image")
  } finally { mounted.dispose() }
})

test("a file that is no image, whatever its name says, is saved by the first press of Save", async () => {
  const mounted = mountFileViewer("chart.png", serve("chart.png", "just text"))
  try {
    await mounted.settle()
    const onError = mounted.element("img")?.properties.onError
    if (typeof onError !== "function") throw new TypeError("the image reports no failure")
    onError()
    await mounted.settle()
    assert.equal(mounted.element("img"), undefined)
    mounted.button("Save")?.click()
    assert.equal(mounted.shares.length, 1)
  } finally { mounted.dispose() }
})

test("a page runs in an isolated frame, and its document may move no frame", async () => {
  const mounted = mountFileViewer("page.html", serve("page.html", "<title>Plan</title><script>run()</script>"))
  try {
    await mounted.settle()
    const frame = mounted.element("iframe")
    assert.equal(frame?.properties.sandbox, "allow-scripts")
    assert.match(String(frame?.properties.srcdoc), /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';/)
    assert.match(String(frame?.properties.srcdoc), /<title>Plan<\/title><script>run\(\)<\/script>$/)
    assert.deepEqual(mounted.policies.map(({ httpEquiv, content }) => [httpEquiv, content]), [["Content-Security-Policy", "frame-src 'none'"]])
    assert.ok(mounted.button("Save"))
  } finally { mounted.dispose() }
})

test("a host that serves the frame gets the page once, by message", async () => {
  const mounted = mountFileViewer("page.html", serve("page.html", "<p>one</p>"), "/page-frame")
  try {
    await mounted.settle()
    const frame = mounted.element("iframe")
    assert.equal(frame?.properties.sandbox, "allow-scripts")
    assert.equal(frame?.properties.src, "/page-frame")
    assert.deepEqual(mounted.policies, [], "that page's own policy limits its frames")
    const sent: string[] = []
    const load = frame?.properties.onLoad
    if (typeof load !== "function") throw new TypeError("the frame hears no load")
    const event = { currentTarget: { contentWindow: { postMessage: (message: string) => { sent.push(message) } } } }
    load(event)
    load(event)
    assert.equal(sent.length, 1)
    assert.match(sent[0] ?? "", /<p>one<\/p>$/)
  } finally { mounted.dispose() }
})

test("a text file shows its numbered lines, and opens at the line that the link names", async () => {
  const content = Array.from({ length: 900 }, (_, index) => `row ${index + 1}`).join("\n") + "\n"
  for (const [line, shown] of [[undefined, undefined], [1, 1], [650, 650], [5000, 900]] as const) {
    const mounted = mountFileViewer("src/app.ts", serve("app.ts", content, 4096), undefined, line)
    try {
      await mounted.settle()
      assert.match(mounted.text(), /899\n900row 801/)
      const marked = mounted.elementOf("source-marked-line")
      assert.equal(marked === undefined, shown === undefined)
      assert.equal(mounted.elementOf("source-view")?.properties["aria-label"], shown === undefined ? "File text" : `File text, line ${shown} marked`)
      if (marked) assert.deepEqual(marked.properties.scrolledIntoView, { block: "center", inline: "start", behavior: "instant" })
      assert.equal("line" in mounted.queries[0]!, false, "the runtime reads files, not lines")
      assert.ok(mounted.button("Save"))
    } finally { mounted.dispose() }
  }
})

test("a page that a link names by line shows as text at that line", async () => {
  const mounted = mountFileViewer("page.html", serve("page.html", "<p>one</p>\n<p>two</p>"), undefined, 2)
  try {
    await mounted.settle()
    assert.equal(mounted.element("iframe"), undefined)
    assert.match(mounted.text(), /<p>two<\/p>/)
  } finally { mounted.dispose() }
})

test("any other file shows its name, size, and Save", async () => {
  const mounted = mountFileViewer("data.bin", serve("data.bin", "\0".repeat(2048)))
  try {
    await mounted.settle()
    assert.match(mounted.text(), /data\.bin/)
    assert.match(mounted.text(), /2 KB/)
    assert.ok(mounted.button("Save"))
    assert.equal(mounted.element("iframe"), undefined)
  } finally { mounted.dispose() }
})

test("Save joins the share that is open, and says when that share fails", async () => {
  const mounted = mountFileViewer("data.csv", serve("data.csv", "ok"))
  try {
    await mounted.settle()
    mounted.press("Save")
    assert.equal(mounted.button("Save")?.properties["aria-busy"], true)
    mounted.press("Save")
    assert.equal(mounted.shares.length, 1)
    mounted.shares[0]!.reject(new Error("no room"))
    await mounted.settle()
    assert.match(mounted.text(), /This file was not saved: no room/)
    assert.equal(mounted.button("Save")?.properties["aria-busy"], undefined)
    mounted.press("Save")
    assert.equal(mounted.shares.length, 2)
  } finally { mounted.dispose() }
})

test("no state of the viewer lets the client behind it follow a touch", async () => {
  const held = Promise.withResolvers<LinkedFileResult>()
  const mounted = mountFileViewer("data.csv", () => held.promise)
  /** Whether a touch on the dialog reaches the screens' own listener, which hears it before Solid's delegated handlers run. */
  const escapes = () => {
    let stopped = false
    const start = mounted.element("dialog")?.properties["on:touchstart"]
    if (typeof start === "function") start({ stopPropagation() { stopped = true } })
    return !stopped
  }
  try {
    await mounted.settle()
    assert.equal(escapes(), false, "while the file transfers")
    held.resolve(await serve("data.csv", "ok")({ type: "linkedFile", sessionId: "chat", blockId: "text:1", path: "data.csv", offset: 0 }))
    await mounted.settle()
    assert.ok(mounted.button("Save"))
    assert.equal(escapes(), false, "over a file that is no image")
  } finally { mounted.dispose() }
})

test("the transfer bar states no amount until the first piece arrives", async () => {
  const held: PromiseWithResolvers<LinkedFileResult>[] = []
  const mounted = mountFileViewer("data.csv", () => { const next = Promise.withResolvers<LinkedFileResult>(); held.push(next); return next.promise })
  try {
    await mounted.settle()
    // Any value, also zero, makes a browser draw a bar that stands still.
    assert.equal(Object.hasOwn(mounted.element("progress")?.properties ?? {}, "value"), false)
    held[0]!.resolve({ kind: "piece", name: "data.csv", path: "/real/data.csv", size: 100, version: "v1", data: btoa("one") })
    await mounted.settle()
    const { value, max } = mounted.element("progress")?.properties ?? {}
    assert.deepEqual([value, max], [3, 100])
  } finally { mounted.dispose() }
})

test("Cancel closes the viewer and asks for no further piece", async () => {
  const held: PromiseWithResolvers<LinkedFileResult>[] = []
  const mounted = mountFileViewer("data.csv", () => { const next = Promise.withResolvers<LinkedFileResult>(); held.push(next); return next.promise })
  try {
    await mounted.settle()
    assert.equal(mounted.button("Save"), undefined)
    mounted.press("Cancel")
    assert.equal(mounted.closes(), 1)
    held[0]!.resolve({ kind: "piece", name: "data.csv", path: "/real/data.csv", size: 100, version: "v1", data: btoa("one") })
    await mounted.settle()
    assert.equal(mounted.queries.length, 1)
  } finally { mounted.dispose() }
})

test("a refusal says why, and only a failure that can pass offers another try", async () => {
  const outside = mountFileViewer("/etc/passwd", async () => ({ kind: "refused", reason: "outside" }))
  try {
    await outside.settle()
    assert.match(outside.text(), /outside this session's folder\. Ask the agent to copy it into this session/)
    assert.equal(outside.button("Try again"), undefined)
  } finally { outside.dispose() }

  let answers = 0
  const changed = mountFileViewer("data.csv", async (query) => answers++ === 0 ? { kind: "refused", reason: "changed" } : serve("data.csv", "ok")(query))
  try {
    await changed.settle()
    assert.match(changed.text(), /changed while it transferred/)
    changed.button("Try again")?.focus()
    changed.press("Try again")
    assert.equal(changed.focused(), changed.button("Close"))
    await changed.settle()
    assert.equal(changed.focused(), changed.button("Close"))
    assert.ok(changed.button("Save"))
  } finally { changed.dispose() }
})
