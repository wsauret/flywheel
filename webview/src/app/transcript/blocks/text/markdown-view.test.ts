import assert from "node:assert/strict"
import { test } from "node:test"

import { mountMarkdown } from "../../render-ownership-loader-fixture.js"

test("a file link opens on a click or Enter for its own row, and rendering it asks the runtime for nothing", () => {
  const mounted = mountMarkdown("[chart](out/chart.png) ![inline](out/chart.png)")
  try {
    assert.deepEqual(mounted.queries, [])
    assert.deepEqual(mounted.opened, [])
    mounted.activate("onClick", "out/chart.png")
    mounted.activate("onKeyDown", "out/chart.png", "a")
    mounted.activate("onKeyDown", "out/chart.png", "Enter")
    const link = { sessionId: "render-ownership", blockId: "text:1", path: "out/chart.png" }
    assert.deepEqual(mounted.opened, [link, link])
    mounted.activate("onClick", "src/a.ts", undefined, "218")
    assert.deepEqual(mounted.opened.at(-1), { ...link, path: "src/a.ts", line: 218 })
  } finally { mounted.dispose() }
})

test("a path that is partly there waits while the reply grows, keeps the text before it, and shows once nothing more can come", () => {
  const mounted = mountMarkdown("The cap is in ", { live: true })
  try {
    const shown = mounted.text()
    const paragraph = mounted.children()[0]
    mounted.publish("The cap is in `src/conn")
    assert.equal(mounted.text(), shown)
    assert.equal(mounted.children()[0], paragraph)
    mounted.settle()
    assert.match(mounted.text(), /`src\/conn/)
  } finally { mounted.dispose() }
})

test("a file is a link only where this client opens it: a host that opens files gets the address, and text of no row its label", () => {
  for (const [options, rendered] of [
    [{}, /data-file="out\/a\.ts"/],
    [{ canOpenFiles: true }, /<a href="out\/a\.ts"[^>]*>a<\/a>/],
    [{ within: undefined }, /<p>a<\/p>/],
    [{ within: undefined, canOpenFiles: true }, /<a href="out\/a\.ts"[^>]*>a<\/a>/],
  ] as const) {
    const mounted = mountMarkdown("[a](out/a.ts)", options)
    try { assert.match(mounted.text(), rendered) } finally { mounted.dispose() }
  }
})
