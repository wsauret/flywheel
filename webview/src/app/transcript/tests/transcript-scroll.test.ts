import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { followTranscriptLayout, publishPaneHeight } from "../transcript-scroll.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"
import { createTranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { SESSION, blocks as textBlocks, fakeConnection, settle as settleReads, textBlock } from "../../../../../tests/unit/protocol/client/chat/transcript/_transcript-store-fixtures.js"
import { layOutRows } from "../row-layout-fixture.js"
import { createReadingPlaces } from "../../../client/reading/reading-place.js"
import { memoryStorage } from "../../../test-support/browser-storage-fixture.js"

describe("opening a waiting question from the list", () => {
  const ask = { kind: "question" as const, toolUseId: "ask", timestamp: 10, questions: [{ question: "Which?", choices: [], multiSelect: false }] }
  const pendingQuestion = { ...ask, timestamp: 20 }
  const explanation = textBlock("reply:1:lead", "The explanation")
  const frame = { sessionId: SESSION, pendingQuestion, windowCurrent: true }

  test("a cross-project row can arrive before its waiting set, but a later question is not a list opening", async () => {
    const blocks = [explanation, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settleReads()
      for (const waiting of [true, false]) {
        const mounted = mountToolGroup({ sessionId: SESSION, store })
        try {
          const listed = { sessionId: SESSION, openedAt: pendingQuestion.timestamp }
          mounted.publish({ waitingById: new Map(waiting ? [[SESSION, listed]] : []) })
          mounted.publish({ ...frame, blocks, waitingById: new Map([[SESSION, listed]]) })
          await settleReads()
          assert.equal(Boolean(mounted.rows()[0]?.node.properties.scrolledIntoView), waiting)
        } finally { mounted.dispose() }
      }
    } finally { store.dispose() }
  })

  test("a question already displayed does not move the reader, but one asked behind the list lands once", async () => {
    const blocks = [explanation, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const mounted = mountToolGroup([])
    try {
      await settleReads()
      mounted.publish({ ...frame, blocks, pendingQuestion: { ...pendingQuestion, toolUseId: "previous", timestamp: 5 } })
      const row = mounted.rows()[0]!.node
      row.properties.rectHeight = 500
      mounted.readAhead(false)
      mounted.openWaiting(SESSION, 5, store)
      mounted.readAhead(true)
      assert.equal(fake.windowCalls, 1, "the previously displayed question needs no lookup")
      mounted.readAhead(false)
      mounted.publish(frame)
      mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
      assert.equal(row.properties.scrolledIntoView, undefined)
      mounted.readAhead(true)
      await settleReads()
      assert.deepEqual(row.properties.scrolledIntoView, { block: "start", behavior: "instant" })
      delete row.properties.scrolledIntoView
      mounted.publish({ ...frame, pendingQuestion: { ...pendingQuestion } })
      mounted.mutate()
      assert.equal(row.properties.scrolledIntoView, undefined)
    } finally { mounted.dispose(); store.dispose() }
  })

  test("a reply with a context line lands with the start of the reply at the top", async () => {
    const blocks = [textBlock("reply:0", "The reply"), explanation, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const mounted = mountToolGroup([])
    try {
      await settleReads()
      mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
      mounted.publish({ ...frame, blocks })
      const [reply, context] = mounted.rows().map(row => row.node)
      reply!.properties.rectHeight = 20
      await settleReads()
      assert.deepEqual(reply!.properties.scrolledIntoView, { block: "start", behavior: "instant" })
      assert.equal(context!.properties.scrolledIntoView, undefined)
    } finally { mounted.dispose(); store.dispose() }
  })

  test("resident text lands without a later move to the end", async () => {
    const blocks = [explanation, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const mounted = mountToolGroup([])
    try {
      await settleReads()
      const viewport = mounted.viewport()!
      viewport.scrollHeight = 1500
      mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
      mounted.publish({ ...frame, blocks })
      assert.equal(mounted.rows()[0]?.node.properties.scrolledIntoView, undefined, "wait for the dock to publish its height")
      await settleReads()
      assert.ok(mounted.rows()[0]?.node.properties.scrolledIntoView)
      await settleReads()
      assert.equal(viewport.scrollTop, 0)
    } finally { mounted.dispose(); store.dispose() }
  })

  test("the first visit lands above the choices and later pages restore the reader instead", async () => {
    const blocks = [...textBlocks(0, 7), { kind: "divider" as const, id: "divider", label: "Next", timestamp: 8 }, explanation, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const storage = { tab: memoryStorage(), shared: memoryStorage() }
    createReadingPlaces(storage).keep(SESSION, { following: false, top: { index: 1, offset: 0 } })
    try {
      await settleReads()
      for (const first of [true, false]) {
        const mounted = mountToolGroup([], createReadingPlaces(storage))
        try {
          const page = layOutRows(mounted, { row: 500, screen: 300 })
          mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
          mounted.publish({ ...frame, blocks, pendingQuestion: undefined })
          page.place()
          const row = mounted.rows().at(-1)!.node
          row.properties.rectHeight = 500
          mounted.publish(frame)
          await settleReads()
          assert.equal(mounted.rows().at(-1)?.node, row)
          if (first) {
            assert.deepEqual(row.properties.scrolledIntoView, { block: "start", behavior: "instant" })
            page.scroll(4120)
          } else {
            assert.equal(row.properties.scrolledIntoView, undefined)
            assert.equal(page.top(), 4120)
          }
        } finally { mounted.dispose() }
      }
    } finally { store.dispose() }
  })

  test("a question without adjacent text opens at the saved row", async () => {
    const blocks = [...textBlocks(0, 8), { kind: "divider" as const, id: "divider", label: "Next", timestamp: 8 }, ask]
    const fake = fakeConnection({ windows: [{ blocks, startBlockIndex: 0, totalBlocks: blocks.length }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const mounted = mountToolGroup([], { sessionId: SESSION, following: false, top: { index: 3, offset: -20 }, open: [] })
    try {
      await settleReads()
      mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
      mounted.publish({ ...frame, blocks })
      const page = layOutRows(mounted, { row: 100, screen: 300 })
      await settleReads()
      assert.equal(page.top(), 320)
      assert.ok(mounted.rows().every(row => !row.node.properties.scrolledIntoView))
    } finally { mounted.dispose(); store.dispose() }
  })

  for (const action of ["wait", "scroll", "back", "switch"] as const) test(`late explanation after ${action}`, async () => {
    const page = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number }>()
    const fake = fakeConnection({ windows: [{ blocks: [ask], startBlockIndex: 1, totalBlocks: 2, hasBefore: true }], ranges: [page.promise] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const mounted = mountToolGroup([])
    try {
      await settleReads()
      mounted.openWaiting(SESSION, pendingQuestion.timestamp, store)
      mounted.publish({ ...frame, blocks: [ask], startBlockIndex: 1, hasBefore: true })
      await settleReads()
      assert.deepEqual(fake.anchors, ["tool:ask"])
      if (action === "scroll") mounted.viewport()!.dispatch("wheel")
      if (action === "back") mounted.readAhead(false)
      if (action === "switch") mounted.publish({ sessionId: "other", pendingQuestion: undefined })
      page.resolve({ blocks: [explanation, ask], startBlockIndex: 0 })
      await settleReads()
      mounted.publish({ blocks: [explanation, ask], startBlockIndex: 0, hasBefore: false })
      mounted.mutate()
      assert.equal(Boolean(mounted.rows()[0]!.node.properties.scrolledIntoView), action === "wait")
    } finally { mounted.dispose(); store.dispose() }
  })
})

const css = await Bun.file(new URL("../../../styles/transcript.css", import.meta.url)).text()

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
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: followTranscriptLayout hands both elements to ResizeObserver.observe, which requires a full Element, and bun test has no DOM; the fake observer records only their identity.
      const [viewport, content] = [{}, {}] as [HTMLElement, HTMLElement]
      let pins = 0
      let holds = 0
      const dispose = followTranscriptLayout(viewport, content, () => following, () => { pins += 1 }, () => { holds += 1 })
      assert.deepEqual(observed, [viewport, content])
      resize()
      assert.deepEqual([pins, holds], [1, 0], "a pinned tail has no reader row to hold")
      following = false
      resize()
      assert.deepEqual([pins, holds], [1, 1], "a reader away from the tail keeps their row through the resize")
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
