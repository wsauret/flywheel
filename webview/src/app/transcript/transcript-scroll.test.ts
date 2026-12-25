import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { followTranscriptLayout, publishPaneHeight } from "./transcript-scroll.js"
import { mountToolGroup } from "./render-ownership-loader-fixture.js"

const css = await Bun.file(new URL("../../styles/transcript.css", import.meta.url)).text()

describe("transcript scroll clearance", () => {
  test("a question tap returns an already open transcript to newest output once per tap", async () => {
    const mounted = mountToolGroup([{ kind: "text", id: "output", timestamp: 0, content: "Output" }])
    try {
      await Promise.resolve()
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 1400
      viewport.scrollTop = 100
      mounted.attend()
      await Promise.resolve()
      assert.equal(viewport.scrollTop, 1400)
      assert.equal(mounted.jumps(), 1)
      mounted.publish({ sessionId: "another-chat" })
      mounted.publish({ sessionId: "render-ownership" })
      await Promise.resolve()
      assert.equal(mounted.jumps(), 1)
      viewport.scrollTop = 200
      mounted.attend()
      await Promise.resolve()
      assert.equal(viewport.scrollTop, 1400)
      assert.equal(mounted.jumps(), 2)
    } finally { mounted.dispose() }
  })
  test("layout resizing follows the tail, and holds the reader's row instead while not following", () => {
    const original = globalThis.ResizeObserver
    let resize = () => {}
    let disconnected = false
    const observed: Element[] = []
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) { resize = () => callback([], this) }
      observe(target: Element) { observed.push(target) }
      unobserve() {}
      disconnect() { disconnected = true }
    }
    try {
      let following = true
      let scrollHeight = 1200
      const scrolls: ScrollToOptions[] = []
      const scrolling: Pick<HTMLElement, "scrollHeight" | "scrollTo"> = {
        get scrollHeight() { return scrollHeight },
        scrollTo(options?: ScrollToOptions | number) {
          assert.ok(typeof options === "object")
          scrolls.push(options)
        },
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: followTranscriptLayout hands the viewport to ResizeObserver.observe, which requires a full Element, and bun test has no DOM.
      const viewport = scrolling as HTMLElement
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: followTranscriptLayout hands the content to ResizeObserver.observe, which requires a full Element; the fake observer records only its identity.
      const content = {} as HTMLElement
      let holds = 0
      const dispose = followTranscriptLayout(viewport, content, () => following, () => { holds += 1 })
      assert.deepEqual(observed, [viewport, content])
      resize()
      assert.deepEqual(scrolls, [{ top: 1200, behavior: "instant" }])
      scrollHeight = 1500
      resize()
      assert.deepEqual(scrolls.at(-1), { top: 1500, behavior: "instant" })
      scrollHeight = 1350
      resize()
      assert.deepEqual(scrolls.at(-1), { top: 1350, behavior: "instant" })
      assert.equal(holds, 0, "a pinned tail has no reader row to hold")
      following = false
      scrollHeight = 1400
      resize()
      assert.equal(scrolls.length, 3, "a reader away from the tail is not pinned to it")
      assert.equal(holds, 1, "a reader away from the tail keeps their row through the resize")
      dispose()
      assert.equal(disconnected, true)
    } finally {
      globalThis.ResizeObserver = original
    }
  })

  test("a floating element publishes to its shared pane rather than its wrapper and withdraws on dispose", () => {
    const original = globalThis.ResizeObserver
    let resize = () => {}
    let disconnected = false
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) { resize = () => callback([], this) }
      observe() {}
      unobserve() {}
      disconnect() { disconnected = true }
    }
    try {
      let offsetHeight = 120
      const properties = new Map<string, string>()
      const pane = { style: { setProperty: (name: string, value: string) => { properties.set(name, value) }, removeProperty: (name: string) => { properties.delete(name); return "" } } }
      const wrapperProperties = new Map<string, string>()
      const wrapper = { style: { setProperty: (name: string, value: string) => { wrapperProperties.set(name, value) }, removeProperty: (name: string) => { wrapperProperties.delete(name); return "" } } }
      // oxlint-disable-next-line typescript/consistent-type-assertions, anti-slop/no-chained-type-assertions -- boundary: publishPaneHeight hands the element to ResizeObserver.observe, which requires a full Element, and bun test has no DOM; the stand-in supplies native height and ancestor lookup.
      const element = { get offsetHeight() { return offsetHeight }, parentElement: wrapper, closest: () => pane } as unknown as HTMLElement
      const dispose = publishPaneHeight(element, "--fw-find-hits-height")
      assert.equal(properties.get("--fw-find-hits-height"), "120px")
      assert.equal(wrapperProperties.size, 0)
      offsetHeight = 360
      resize()
      assert.equal(properties.get("--fw-find-hits-height"), "360px")
      offsetHeight = 90
      resize()
      assert.equal(properties.get("--fw-find-hits-height"), "90px")
      dispose()
      assert.equal(disconnected, true)
      assert.equal(properties.has("--fw-find-hits-height"), false)
    } finally {
      globalThis.ResizeObserver = original
    }
  })

  test("the jump controls stay centered and wrap within the pane", () => {
    assert.match(css, /\.transcript-jumps\s*\{[^}]*left:\s*50%;[^}]*transform:\s*translateX\(-50%\);[^}]*max-width:\s*calc\(100% - \(2 \* var\(--fw-s3\)\)\);[^}]*width:\s*max-content;[^}]*flex-wrap:\s*wrap;[^}]*\}/s)
    assert.match(css, /\.jump-latest:hover\s*\{[^}]*background:/s)
    assert.match(css, /@media \(pointer:\s*coarse\)\s*\{[^}]*\.jump-latest\s*\{[^}]*min-height:\s*calc\(2 \* var\(--fw-s5\)\);/s)
  })
})

describe("landing on a marked block", () => {
  const tail: FrontendOutputBlock = { kind: "text", id: "tail", content: "done", timestamp: 200 }
  const old: FrontendOutputBlock = { kind: "text", id: "old", content: "earlier", timestamp: 10 }

  test("clearing a mark cancels its pending landing and the next mark lands exactly once", () => {
    const middle: FrontendOutputBlock = { kind: "text", id: "middle", content: "middle", timestamp: 100 }
    const mounted = mountToolGroup([tail])
    try {
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.clientHeight = 400
      mounted.publish({ startBlockIndex: 2 })
      mounted.markBlock("text:middle")
      mounted.markBlock(undefined)
      mounted.publish({ blocks: [middle, tail], startBlockIndex: 1 })
      mounted.frame()
      mounted.mutate()
      const cancelled = mounted.rows().find(candidate => candidate.id === "text:middle")?.node
      assert.ok(cancelled)
      assert.equal(cancelled.properties.scrolledIntoView, undefined, "the cleared mark must not scroll on arrival")
      mounted.markBlock("text:old")
      mounted.mutate()
      assert.ok(mounted.rows().every(row => row.node.properties.scrolledIntoView === undefined), "the next mark waits for its own row")
      mounted.publish({ blocks: [old, middle, tail], startBlockIndex: 0 })
      mounted.frame()
      mounted.mutate()
      const row = mounted.rows().find(candidate => candidate.id === "text:old")?.node
      assert.ok(row)
      assert.deepEqual(row.properties.scrolledIntoView, { block: "center", behavior: "instant" })
      delete row.properties.scrolledIntoView
      mounted.mutate()
      assert.equal(row.properties.scrolledIntoView, undefined)
    } finally { mounted.dispose() }
  })

  // PI-INTERACTION-094
  test("a row taller than the room above the composer lands from its top and a shorter one in the middle", () => {
    const mounted = mountToolGroup([old, tail])
    try {
      const viewport = mounted.viewport()
      const row = mounted.rows().find(candidate => candidate.id === "text:old")?.node
      assert.ok(viewport && row)
      // The composer covers 80 pixels, so 320 are free.
      viewport.clientHeight = 400
      for (const [height, block] of [[330, "start"], [300, "center"]] as const) {
        row.properties.rectHeight = height
        mounted.markBlock("text:old")
        assert.deepEqual(row.properties.scrolledIntoView, { block, behavior: "instant" })
      }
    } finally { mounted.dispose() }
  })
})
