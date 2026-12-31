import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { captureReaderAnchor, createOlderPageScroll, createReadingRestore, preserveReaderAnchor, settleReaderExpansionMutation, survivingReaderAnchor, type ReaderAnchorRect, type ReaderExpansionState } from "../transcript-scroll.js"

const following: ReaderExpansionState = { pending: false, following: true }

describe("reader expansion scroll ownership", () => {
  test("scrolls back by the height lost above the reader's anchor", () => {
    assert.equal(preserveReaderAnchor(300, 40, 110), 230)
  })

  test("leaves native scroll movement alone and consumes a real layout correction once", () => {
    const writes: ScrollToOptions[] = []
    const viewport = {
      scrollTop: 6071,
      scrollStart: 0,
      scrollHeight: 20000,
      clientHeight: 800,
      scrollTo: (options: ScrollToOptions) => { writes.push(options) },
      getBoundingClientRect: () => ({ top: 0 }),
    }
    let rowTop = -5829
    const row = { isConnected: true, getBoundingClientRect: () => ({ top: rowTop }) }
    const anchor = captureReaderAnchor(viewport, row)

    viewport.scrollTop = 6048
    rowTop = -5806
    anchor.reconcile()
    assert.deepEqual(writes, [], "movement between a scroll event and a transcript mutation must not cancel momentum")

    rowTop = -5606
    anchor.reconcile()
    assert.deepEqual(writes, [{ top: 6248, behavior: "instant" }], "content inserted above the row preserves the reader's place")
    viewport.scrollTop = 6248
    rowTop = -5806
    anchor.reconcile()
    assert.equal(writes.length, 1, "the same layout change cannot scroll the reader twice")

    row.isConnected = false
    rowTop = 0
    anchor.reconcile()
    assert.equal(writes.length, 1, "a removed row no longer owns the viewport")
  })

  test("corrects from the reader's position when removed content clamped the scroll offset", () => {
    const writes: ScrollToOptions[] = []
    const viewport = {
      scrollTop: 30400,
      scrollStart: 0,
      scrollHeight: 32000,
      clientHeight: 800,
      scrollTo: (options: ScrollToOptions) => { writes.push(options) },
      getBoundingClientRect: () => ({ top: 0 }),
    }
    let rowTop = -400
    const row = { isConnected: true, getBoundingClientRect: () => ({ top: rowTop }) }
    const anchor = captureReaderAnchor(viewport, row)

    // Everything above the reader's row is gone, so the browser has already
    // clamped the offset to the new maximum before the mutation is seen.
    viewport.scrollHeight = 2000
    viewport.scrollTop = 1200
    rowTop = -1200
    anchor.reconcile()
    assert.deepEqual(writes, [{ top: 400, behavior: "instant" }], "the reader stays 400px into their row instead of landing on its top")
  })

  test("returns a clamped reader to their offset as the content grows back, unless the reader moved", () => {
    let height = 32000
    let scrollTop = 30400
    const viewport = {
      get scrollTop() { return scrollTop },
      scrollStart: 0,
      get scrollHeight() { return height },
      clientHeight: 800,
      scrollTo(options: ScrollToOptions) { scrollTop = Math.min(options.top ?? 0, height - 800) },
      getBoundingClientRect: () => ({ top: 0 }),
    }
    const shrink = (next: number) => { height = next; scrollTop = Math.min(scrollTop, height - 800) }
    const row = { isConnected: true, getBoundingClientRect: () => ({ top: 30000 - scrollTop }) }
    const anchor = captureReaderAnchor(viewport, row)
    const clamped = () => anchor.clamped
    assert.equal(clamped(), false)
    shrink(30500)
    assert.equal(clamped(), true)
    anchor.reconcile()
    height = 30800
    anchor.reconcile()
    assert.equal(viewport.scrollTop, 30000)
    assert.equal(clamped(), true)
    height = 32000
    anchor.reconcile()
    assert.equal(viewport.scrollTop, 30400)
    assert.equal(clamped(), false)
    shrink(30500)
    assert.equal(clamped(), true)
    scrollTop -= 100
    assert.equal(clamped(), false, "an offset above the end is the reader's own")
    scrollTop = height - 800
    assert.equal(clamped(), false, "a reader who left the clamp has a new offset, also back at the end")
    const restored = captureReaderAnchor(viewport, row, 30400)
    assert.equal(restored.clamped, true)
    height = 32000
    restored.reconcile()
    assert.equal(viewport.scrollTop, 30400, "a restore that found too little content lands once it is there")
    scrollTop = height - 800 + 30
    const bounced = captureReaderAnchor(viewport, row)
    scrollTop = height - 800
    assert.equal(bounced.clamped, false, "the return from a bounce past the end is no clamp")
    scrollTop = 1000.6
    const rounded = captureReaderAnchor(viewport, row)
    scrollTop = 1000
    height = 1800
    assert.equal(rounded.clamped, false, "less than a pixel is the browser's rounding")
    assert.equal(captureReaderAnchor(viewport, row, 1000.6).clamped, false)
  })

  test("falls forward and then backward when its anchor row disappears", () => {
    const previous = ["a", "b", "c", "d"]
    assert.equal(survivingReaderAnchor(previous, ["a", "c", "d"], "b"), "c")
    assert.equal(survivingReaderAnchor(previous, ["a"], "b"), "a")
    assert.equal(survivingReaderAnchor(previous, [], "b"), undefined)
  })

  test("holds one paging operation through tail output and restores after a regrouped prepend", async () => {
    let blockIds = ["tool:c", "tool:d"]
    let rows: ReaderAnchorRect[] = [
      { id: "toolGroup:tool:c", top: 12, bottom: 72 },
      { id: "text:later", top: 74, bottom: 134 },
    ]
    let scrollTop = 36
    const writes: number[] = []
    let resolve!: (loaded: boolean) => void
    let loads = 0
    let measurements = 0
    const paging = createOlderPageScroll({
      viewport: {
        get scrollTop() { return scrollTop },
        top: () => 0,
        *rows() {
          for (const row of rows) {
            measurements += 1
            yield row
          }
        },
        scrollTo: (top) => {
          writes.push(top)
          const delta = top - scrollTop
          rows = rows.map(row => ({ ...row, top: row.top - delta, bottom: row.bottom - delta }))
          scrollTop = top
        },
      },
      sessionId: () => "session-a",
      blockIds: () => blockIds,
      loadOlder: () => {
        loads += 1
        return new Promise<boolean>((done) => { resolve = done })
      },
    })

    paging.onScroll(true, () => undefined)
    paging.onScroll(true, () => undefined)
    assert.equal(loads, 1)

    blockIds = ["tool:c", "tool:d", "text:new"]
    rows = [...rows, { id: "text:new", top: 136, bottom: 196 }]
    assert.equal(paging.reconcile(), false)
    paging.onScroll(true, () => undefined)
    assert.equal(loads, 1, "live output does not release the older-page operation")
    resolve(true)
    await Promise.resolve()

    scrollTop = 136
    rows = rows.map(row => ({ ...row, top: row.top - 100, bottom: row.bottom - 100 }))
    measurements = 0
    paging.onScroll(false, () => ({ id: "text:later", top: -26, bottom: 34 }))
    assert.equal(measurements, 0, "refresh reuses the scroll's own reader measurement and reads no rows")
    blockIds = ["tool:a", "tool:b", "tool:c", "tool:d", "text:new"]
    rows = [
      { id: "toolGroup:tool:a", top: -100, bottom: 310 },
      { id: "text:later", top: 312, bottom: 372 },
      { id: "text:new", top: 374, bottom: 434 },
    ]
    assert.equal(paging.reconcile(), true)
    assert.equal(scrollTop, 474, "the pending request respects scrolling after it started")

    paging.onScroll(true, () => undefined)
    assert.equal(loads, 2, "the next paging gesture is available")
    let contentTop = scrollTop - 26
    const reader = captureReaderAnchor({
      get scrollTop() { return scrollTop },
      scrollStart: 0,
      scrollHeight: 10000,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 0 }),
      scrollTo: (options) => { writes.push(options.top ?? 0) },
    }, {
      isConnected: true,
      getBoundingClientRect: () => ({ top: contentTop - scrollTop }),
    })
    blockIds = ["text:older", ...blockIds]
    contentTop += 400
    // The hidden group and the tail also resize. Only the first visible row moves by 400px.
    rows = [
      { id: "toolGroup:tool:a", top: -88, bottom: 372 },
      { id: "text:later", top: 374, bottom: 454 },
      { id: "text:new", top: 456, bottom: 516 },
    ]
    assert.equal(paging.reconcile(), true, "the pager owns the prepended layout correction")
    reader.rebase()
    reader.reconcile()
    assert.deepEqual(writes, [474, 874], "paging and reader anchoring consume each prepend only once")
  })

  test("releases paging ownership when no older page loads", async () => {
    let resolve!: (loaded: boolean) => void
    let loads = 0
    const paging = createOlderPageScroll({
      viewport: {
        scrollTop: 0,
        top: () => 0,
        rows: () => [{ id: "text:c", top: 0, bottom: 60 }],
        scrollTo: () => undefined,
      },
      sessionId: () => "session-a",
      blockIds: () => ["text:c"],
      loadOlder: () => {
        loads += 1
        return new Promise<boolean>((done) => { resolve = done })
      },
    })

    paging.onScroll(true, () => undefined)
    resolve(false)
    await Promise.resolve()
    paging.onScroll(true, () => undefined)
    assert.equal(loads, 2)
  })

  test("reads a restore's older pages back only as each page renders", async () => {
    // The client paints a committed page a frame after the request settles,
    // so the settlement must not read as the page being on screen.
    const savedIndex = 3
    let rendered = { start: 211, blocks: { length: 120 } }
    const requests: ((loaded: boolean) => void)[] = []
    let loads = 0
    let settled = false
    let landed = false
    const restore = createReadingRestore({
      pages: 10,
      window: () => rendered,
      land: () => {
        if (savedIndex < rendered.start) return "before"
        landed = true
        return "landed"
      },
      loadOlder: () => {
        loads += 1
        // The store holds the whole history after two pages and has nothing older to read.
        return loads <= 2 ? new Promise<boolean>((done) => { requests.push(done) }) : Promise.resolve(false)
      },
      loadNewer: async () => assert.fail("the place is not below the window"),
      loadAround: async () => assert.fail("the older pages reach the place"),
      retry: (): void => { restore.attempt() },
      settleAtTail: () => { settled = true },
    })
    restore.attempt()
    assert.equal(loads, 1)
    requests.shift()!(true)
    await Promise.resolve()
    restore.attempt()
    assert.equal(loads, 1, "a settled page that has not rendered is not read again")

    rendered = { start: 92, blocks: { length: 239 } }
    restore.attempt()
    assert.equal(loads, 2, "the rendered page moves the restore one page further back")
    requests.shift()!(true)
    await Promise.resolve()
    restore.attempt()
    assert.equal(settled, false, "the last page's settlement does not send the reader to the tail")
    assert.equal(loads, 2)

    rendered = { start: 0, blocks: { length: 331 } }
    restore.attempt()
    assert.equal(landed, true, "the saved place lands once its page renders")
    assert.equal(settled, false)
  })

  test("reads around a restore's place once older pages cannot reach it, and settles at the tail only when the transcript ends before it", async () => {
    for (const [answer, settles] of [["held", false], ["gone", true], ["unread", false]] as const) {
      let rendered = { start: 400, blocks: { length: 100 } }
      let loads = 0
      let arounds = 0
      let settled = 0
      let landed = 0
      const restore = createReadingRestore({
        pages: 2,
        window: () => rendered,
        land: () => {
          if (rendered.start > 20) return "before"
          landed += 1
          return "landed"
        },
        loadOlder: async () => {
          loads += 1
          rendered = { start: rendered.start - 100, blocks: { length: rendered.blocks.length + 100 } }
          return true
        },
        loadNewer: async () => assert.fail("the place is not below the window"),
        loadAround: async () => {
          arounds += 1
          if (answer === "held") rendered = { start: 10, blocks: { length: 100 } }
          return answer
        },
        retry: (): void => { restore.attempt() },
        settleAtTail: () => { settled += 1 },
      })
      for (let frame = 0; frame < 6; frame += 1) {
        restore.attempt()
        await Promise.resolve()
      }
      assert.equal(loads, 2)
      assert.equal(settled > 0, settles, answer)
      assert.equal(landed > 0, answer === "held")
      assert.equal(restore.unanswered, answer === "unread")
      if (answer !== "unread") continue
      assert.equal(arounds, 1, "a read that failed is not asked again on each frame")
      restore.renew()
      for (let frame = 0; frame < 3; frame += 1) {
        restore.attempt()
        await Promise.resolve()
      }
      assert.equal(arounds, 2, "the next window asks again")
    }
  })

  test("an answer that arrives after the window changed counts for nothing", async () => {
    const answers: ((answer: "held" | "gone" | "unread") => void)[] = []
    const restore = createReadingRestore({
      pages: 0,
      window: () => ({ start: 100, blocks: { length: 10 } }),
      land: () => "before",
      loadOlder: async () => assert.fail("no page is left"),
      loadNewer: async () => assert.fail("no page is left"),
      loadAround: () => new Promise((answer) => { answers.push(answer) }),
      retry: () => assert.fail("no page is left"),
      settleAtTail: () => assert.fail("only the current window can say that the place is gone"),
    })
    restore.attempt()
    restore.renew()
    restore.attempt()
    answers[0]?.("gone")
    await Promise.resolve()
    assert.equal(restore.unanswered, false)
    answers[1]?.("unread")
    await Promise.resolve()
    assert.equal(restore.unanswered, true)
  })

  test("holds position from an incomplete open through hydration and later live growth", () => {
    const opened = settleReaderExpansionMutation(following, { action: "open", pending: true }, true, true)
    assert.deepEqual(opened, { pending: true, following: false, consumed: true })

    const hydrated = settleReaderExpansionMutation(opened, undefined, false, false)
    assert.deepEqual(hydrated, { pending: false, following: false, consumed: true })

    const liveGrowth = settleReaderExpansionMutation(hydrated, undefined, false, false)
    assert.deepEqual(liveGrowth, { pending: false, following: false, consumed: false })
  })

  test("a collapse restores tail following after a pending expansion", () => {
    const pending: ReaderExpansionState = { pending: true, following: false }
    assert.deepEqual(
      settleReaderExpansionMutation(pending, { action: "close" }, false, true),
      { pending: false, following: true, consumed: true },
    )
  })

  test("a complete disclosure keeps following when it settles at the tail", () => {
    assert.deepEqual(
      settleReaderExpansionMutation(following, { action: "open", pending: false }, false, true),
      { pending: false, following: true, consumed: true },
    )
  })
})
