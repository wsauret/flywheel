import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../src/protocol/runtime/app-service-types.js"
import { createReadingPlaces } from "./reading-place.js"
import { memoryStorage } from "../../test-support/browser-storage-fixture.js"
import { mountToolGroup } from "../../app/transcript/render-ownership-loader-fixture.js"
import { layOutRows } from "../../app/transcript/row-layout-fixture.js"

const tool = (id: string): FrontendToolEntry => ({
  kind: "tool", id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: id },
  timestamp: 3000, status: "completed", content: "", filetype: "ts",
})

describe("a restored reading place", () => {
  const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 1000 })

  test("holds the reader's row through a layout change that lands before the first scroll", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const mounted = mountToolGroup([text("a"), text("b"), text("c")], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: [] })
    try {
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      viewport.scrollTop = 500
      const row = (id: string) => {
        const found = mounted.rows().find(entry => entry.id === id)?.node
        assert.ok(found)
        return found
      }
      row("text:a").properties.rectTop = -500
      row("text:a").properties.rectHeight = 500
      row("text:b").properties.rectHeight = 1000
      await settle()
      assert.equal(viewport.scrollTop, 500, "the saved row lands at its saved offset")
      // Content above the reader changes size, as a turn folding at rest does,
      // before the reader has scrolled at all.
      row("text:a").properties.rectHeight = 800
      row("text:b").properties.rectTop = 300
      mounted.mutate()
      assert.equal(viewport.scrollTop, 800, "the reader's row keeps its place on screen")
    } finally { mounted.dispose() }
  })

  test("keeps the reader's rows mounted and in place while a background script writes rows before and inside the window", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const mounted = mountToolGroup([text("a"), text("b"), text("c")], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: [] })
    try {
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      viewport.scrollTop = 500
      const row = (id: string) => {
        const found = mounted.rows().find(entry => entry.id === id)?.node
        assert.ok(found)
        return found
      }
      const nodes = ["text:a", "text:b", "text:c"].map(row)
      row("text:a").properties.rectTop = -500
      row("text:a").properties.rectHeight = 500
      row("text:b").properties.rectHeight = 1000
      await settle()
      assert.equal(viewport.scrollTop, 500)
      // Rows before the window move only its start.
      for (let start = 1; start <= 5; start += 1) mounted.publish({ startBlockIndex: start, hasBefore: true })
      mounted.mutate()
      assert.equal(viewport.scrollTop, 500)
      // A row above the reader pushes the reader's row down by its height.
      mounted.publish({ blocks: [text("a"), text("call"), text("b"), text("c")] })
      row("text:b").properties.rectTop = 120
      mounted.mutate()
      assert.equal(viewport.scrollTop, 620, "the reader's row keeps its place on screen")
      assert.match(mounted.text(), /call/)
      assert.deepEqual(["text:a", "text:b", "text:c"].map(row), nodes)
    } finally { mounted.dispose() }
  })

  // PI-INTERACTION-149, PI-INTERACTION-098
  test("keeps the call that the reader looks at in place when its script fails", async () => {
    const script = { ...tool("script"), name: "code", presentation: { name: "Code", detail: "const a = 1" } }
    const calls = ["first", "second", "third"].map(tool)
    const mounted = mountToolGroup([{ ...script, status: "pending" }, ...calls], { sessionId: "render-ownership", following: false, top: { index: 1, offset: 0 }, open: ["toolGroup:tool:script"] })
    try {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      const viewport = mounted.viewport()
      const group = mounted.rows()[0]?.node
      assert.ok(viewport && group)
      viewport.scrollHeight = 5000
      viewport.clientHeight = 400
      const partOf = (id: string) => {
        const part = mounted.elements().find(node => node.properties["data-find-block"] === `tool:${id}`)
        assert.ok(part)
        return part
      }
      /** Puts a part `top` below the screen's top edge while the reader is at 480. */
      const put = (node: typeof group, top: number, rectHeight: number) => {
        Object.defineProperty(node.properties, "rectTop", { configurable: true, enumerable: true, get: () => top + 480 - viewport.scrollTop })
        Object.assign(node.properties, { rectHeight, rectWidth: 100 })
      }
      const place = (tops: { readonly [id: string]: number }, rise = 0) => {
        for (const [id, top] of Object.entries(tops)) {
          partOf(id).properties.offsetTop = top + 500
          put(partOf(id), top + rise, 30)
        }
      }
      const head = mounted.elements().find(node => String(node.properties.class).includes("tool-head"))
      assert.ok(head)
      put(group, -500, 1000)
      put(head, -500, 30)
      place({ first: -40, second: -10, third: 20 })
      mounted.mutate()
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      viewport.scrollTop = 480
      scroll()
      assert.deepEqual(mounted.reading()?.top, { index: 1, offset: -500 }, "a saved place names the group by its own position")
      const second = partOf("second")
      assert.equal(mounted.elements().some(node => node.properties["data-find-block"] === "tool:script"), false)

      mounted.publish({ blocks: [{ ...script, status: "error", errorMessage: "Boom" }, ...calls] })
      assert.equal(mounted.elements().some(node => node.properties["data-find-block"] === "tool:script"), false)
      assert.equal(partOf("second"), second, "the calls stay mounted")
      place({ first: -40, second: -10, third: 20 }, 4)
      mounted.mutate()
      assert.equal(viewport.scrollTop, 480, "the call that the reader looks at keeps its place on screen")
    } finally { mounted.dispose() }
  })

  // PI-INTERACTION-062
  test("keeps the part of an opened edit that the reader looks at in place when the landed diff adds lines above it", async () => {
    const file = (path: string) => ({ id: path, path, action: "update" as const, hunks: [] })
    const edit: FrontendToolEntry = { ...tool("edit"), name: "edit", action: "file_edit", fileChangeKind: "patch", status: "pending", presentation: { name: "Edit", detail: "" }, proposedDiff: { files: [file("a.ts"), file("b.ts")] } }
    const mounted = mountToolGroup([edit], { sessionId: "render-ownership", following: false, top: { index: 0, offset: 0 }, open: ["tool:edit"] })
    try {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      const viewport = mounted.viewport()
      const row = mounted.rows()[0]?.node
      assert.ok(viewport && row)
      viewport.scrollHeight = 5000
      viewport.clientHeight = 400
      const put = (node: typeof row | undefined, top: number, rectHeight: number) => {
        assert.ok(node)
        node.properties.offsetTop = top
        node.properties.rectHeight = rectHeight
        Object.defineProperty(node.properties, "rectTop", { configurable: true, enumerable: true, get: () => top - viewport.scrollTop })
      }
      const withClass = (name: string) => mounted.elements().filter(node => String(node.properties.class).split(" ").includes(name))
      put(row, 0, 1000)
      put(withClass("tool")[0], 0, 1000)
      put(withClass("tool-head")[0], 0, 30)
      put(withClass("tool-body")[0], 30, 970)
      const [first, second] = withClass("diff-file-header")
      put(first, 40, 20)
      put(second, 140, 20)
      viewport.scrollTop = 150
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      scroll()
      put(second, 200, 20)
      mounted.mutate()
      assert.equal(viewport.scrollTop, 210, "the file that the reader looks at keeps its place on screen")
    } finally { mounted.dispose() }
  })

  test("keeps the restored row when a scroll near the tail arrives before the older page lands", async () => {
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
    const tail = [text("c"), text("d")]
    const mounted = mountToolGroup(tail, { sessionId: "render-ownership", following: false, top: { index: 0, offset: 0 }, open: [] })
    try {
      mounted.publish({ startBlockIndex: 2, hasBefore: true })
      const viewport = mounted.viewport()
      assert.ok(viewport)
      viewport.scrollHeight = 5000
      await settle()
      const scroll = viewport.properties.onScroll
      if (typeof scroll !== "function") throw new TypeError("Missing scroll handler")
      // A clamp or a stray scroll near the tail while the older page is on its way.
      viewport.scrollTop = 4990
      scroll()
      mounted.publish({ blocks: [text("a"), text("b"), ...tail], startBlockIndex: 0, hasBefore: false })
      mounted.settlePage(true)
      await settle()
      mounted.frame()
      mounted.frame()
      const rowA = mounted.rows().find(row => row.id === "text:a")?.node
      assert.ok(rowA)
      rowA.properties.rectTop = -viewport.scrollTop
      mounted.mutate()
      await settle()
      mounted.publish({ blocks: [text("a"), text("b"), ...tail, text("e")], startBlockIndex: 0, hasBefore: false })
      mounted.mutate()
      await settle()
      assert.equal(mounted.awayFromTail(), true, "the restored reader is not following the tail")
      assert.equal(viewport.scrollTop, 0, "live output leaves the reader on the restored row")
    } finally { mounted.dispose() }
  })
})

describe("a reading place across pages", () => {
  const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 1000 })
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() }
  const ROW = 100
  const SCREEN = 400

  /** The rows of blocks `start` to `start + count - 1`. */
  const blocksFrom = (start: number, count: number) => Array.from({ length: count }, (_, index) => text(`b${start + index}`))

  /** Lays the page out as a browser does, which reports each move of the offset once. */
  function layOut(mounted: ReturnType<typeof mountToolGroup>) {
    const page = layOutRows(mounted, { row: ROW, screen: SCREEN })
    let last = page.top()
    const reported = () => {
      last = page.top()
      page.reported()
    }
    return {
      ...page,
      reported,
      scroll(next: number) {
        page.scroll(next)
        last = page.top()
      },
      /** Publishes a frame and tells the transcript that it rendered. */
      async render(changes: Parameters<typeof mounted.publish>[0]) {
        mounted.publish(changes)
        page.place()
        mounted.mutate()
        await settle()
        if (page.top() !== last) reported()
        await settle()
      },
    }
  }

  const pagesOf = (shared = memoryStorage()) => ({ shared, tab: memoryStorage() })
  const window = (start: number, count: number) => ({ blocks: blocksFrom(start, count), startBlockIndex: start, hasBefore: start > 0, windowCurrent: true })

  test("every end of the page returns to the last scroll, also a second end before the restore lands and a relaunch with an empty tab", async () => {
    const browser = pagesOf()
    const first = mountToolGroup(blocksFrom(0, 30), createReadingPlaces(browser))
    try {
      const page = layOut(first)
      await page.render({ ...window(0, 30), visibleMessageCount: 8 })
      page.scroll(1230)
      assert.equal(first.awayFromTail(), true)
    } finally { first.dispose() }
    // iOS ends the page with no event, and then ends the next one while its
    // restore still waits for the older page that holds the row.
    const second = mountToolGroup(blocksFrom(20, 10), createReadingPlaces(browser))
    try {
      const page = layOut(second)
      await page.render(window(20, 10))
      assert.equal(second.pageRequests(), 1)
      page.scroll(0)
      page.scroll(600)
    } finally { second.dispose() }
    for (const tab of [browser.tab, memoryStorage()]) {
      const next = mountToolGroup(blocksFrom(0, 30), createReadingPlaces({ shared: browser.shared, tab }))
      try {
        const page = layOut(next)
        await page.render({ ...window(0, 30), visibleMessageCount: 11 })
        assert.equal(page.shows(), "text:b12-30")
        assert.deepEqual(next.reading()?.top, { index: 12, offset: -30 })
        assert.match(next.text(), /3 new messages/, "only what arrived after the reader left counts as new")
      } finally { next.dispose() }
    }
  })

  test("a chat opens at its place and with its opened rows after ten others, and one that was followed opens at the live end", async () => {
    const places = createReadingPlaces(pagesOf())
    const mounted = mountToolGroup(blocksFrom(0, 30), places)
    try {
      const page = layOut(mounted)
      await page.render({ sessionId: "chat-0", ...window(0, 30) })
      page.scroll(1230)
      for (let other = 1; other <= 10; other += 1) {
        await page.render({ sessionId: `chat-${other}`, ...window(0, 20) })
        assert.equal(mounted.awayFromTail(), false, "a chat never read opens at the live end")
        page.scroll(other * ROW)
      }
      await page.render({ sessionId: "chat-0", ...window(0, 30) })
      assert.equal(page.shows(), "text:b12-30")
      page.scroll(2600)
      await page.render({ sessionId: "chat-4", ...window(0, 20) })
      assert.equal(page.shows(), "text:b4-0")
      await page.render({ sessionId: "chat-0", ...window(0, 32) })
      assert.equal(mounted.awayFromTail(), false, "the live end replaced the older place")
    } finally { mounted.dispose() }
  })

  test("the rows opened in a chat that is not the first of a page are open before they render", async () => {
    const browser = pagesOf()
    const calls = [tool("one"), tool("two"), text("after")]
    const before = mountToolGroup(calls, createReadingPlaces(browser))
    try {
      before.toggle()
      assert.equal(before.groupOpen(), true)
    } finally { before.dispose() }
    const after = mountToolGroup([], createReadingPlaces(browser))
    try {
      after.publish({ sessionId: "other" })
      after.publish({ sessionId: "render-ownership", blocks: calls })
      assert.equal(after.groupOpen(), true)
      after.toggle()
    } finally { after.dispose() }
    const again = mountToolGroup(calls, createReadingPlaces(browser))
    try { assert.equal(again.groupOpen(), false) } finally { again.dispose() }
  })

  test("two tabs on one chat reload to their own places", async () => {
    const shared = memoryStorage()
    const tabs = [memoryStorage(), memoryStorage()]
    const open = async (tab: ReturnType<typeof memoryStorage>, use: (page: ReturnType<typeof layOut>) => void) => {
      const mounted = mountToolGroup(blocksFrom(0, 30), createReadingPlaces({ tab, shared }))
      try {
        const page = layOut(mounted)
        await page.render(window(0, 30))
        use(page)
      } finally { mounted.dispose() }
    }
    for (const [index, tab] of tabs.entries()) await open(tab, page => { page.scroll(500 + index * 1000) })
    for (const [index, tab] of tabs.entries()) await open(tab, page => { assert.equal(page.shows(), `text:b${5 + index * 10}-0`) })
  })

  test("a place deeper than the older pages reach opens through a read around it, and only a transcript that ends before it opens at the live end", async () => {
    const saved = { sessionId: "render-ownership", following: false, top: { index: 40, offset: -20 }, seenMessages: 2, open: [] }
    for (const answer of ["held", "unread", "gone"] as const) {
      const mounted = mountToolGroup(blocksFrom(5000, 1), saved)
      try {
        const page = layOut(mounted)
        await page.render(window(5000, 1))
        for (let read = 1; read <= 10; read += 1) {
          assert.equal(mounted.pageRequests(), read)
          // The page is held before it is on screen, which no read may overtake.
          mounted.settlePage(true)
          await settle()
          mounted.mutate()
          await settle()
          assert.deepEqual([mounted.pageRequests(), mounted.aroundRequests.length], [read, 0])
          await page.render(window(5000 - read, 1 + read))
        }
        assert.equal(mounted.pageRequests(), 10)
        const [around] = mounted.aroundRequests
        assert.equal(around?.index, 40)
        around.settle(answer)
        await settle()
        if (answer === "gone") {
          assert.equal(mounted.awayFromTail(), false)
          assert.equal(mounted.reading()?.following, true)
          continue
        }
        assert.deepEqual(mounted.reading(), saved)
        if (answer === "unread") {
          await page.render({ ...window(4990, 11), windowCurrent: false })
          await page.render(window(4990, 11))
          mounted.aroundRequests[1]?.settle("held")
          await settle()
        }
        await page.render({ ...window(38, 8), atTail: false, hasNewer: true })
        assert.equal(page.shows(), "text:b40-20")
        // The window ends before the live end, so its bottom is no tail.
        page.scroll(8 * ROW)
        assert.equal(mounted.reading()?.following, false)
      } finally { mounted.dispose() }
    }
  })

  test("an older page that fails gives way once to a read around the place", async () => {
    const mounted = mountToolGroup(blocksFrom(100, 10), { sessionId: "render-ownership", following: false, top: { index: 40, offset: 0 }, open: [] })
    try {
      const page = layOut(mounted)
      await page.render(window(100, 10))
      mounted.settlePage(false)
      await settle()
      mounted.mutate()
      await settle()
      assert.equal(mounted.pageRequests(), 1)
      assert.deepEqual(mounted.aroundRequests.map(request => request.index), [40])
    } finally { mounted.dispose() }
  })

  test("a reader whose place no read answers keeps it until the next window or their own scroll", async () => {
    const saved = { sessionId: "render-ownership", following: false, top: { index: 200, offset: 0 }, open: [] }
    const mounted = mountToolGroup(blocksFrom(100, 30), saved)
    try {
      const page = layOut(mounted)
      const detached = { ...window(100, 30), atTail: false, hasNewer: true }
      await page.render(detached)
      mounted.aroundRequests[0]?.settle("unread")
      await settle()
      mounted.mutate()
      await settle()
      assert.equal(mounted.aroundRequests.length, 1, "a read that failed is not asked again on each frame")
      page.scroll(900)
      assert.deepEqual(mounted.reading(), saved, "a scroll that no input made is not the reader's")
      page.viewport.dispatch("wheel")
      await page.render({ ...detached, blocks: blocksFrom(100, 8) })
      assert.equal(page.top(), 400)
      assert.deepEqual(mounted.reading(), saved, "a clamp is not the reader's scroll")
      await page.render({ ...detached, windowCurrent: false })
      await page.render(detached)
      assert.equal(mounted.aroundRequests.length, 2, "the next current window asks again")
      mounted.aroundRequests[1]?.settle("unread")
      await settle()
      page.viewport.dispatch("wheel")
      page.scroll(1250)
      assert.deepEqual(mounted.reading()?.top, { index: 112, offset: -50 })
      await page.render({ ...window(100, 31), atTail: true, hasNewer: false })
      assert.equal(page.shows(), "text:b112-50")
      page.scroll(2700)
      assert.equal(mounted.reading()?.following, true)
    } finally { mounted.dispose() }
  })

  test("a place on a block that shows no row, at the head of the window, lands on the nearest row", async () => {
    const thought: FrontendOutputBlock = { kind: "thinking", id: "hidden", content: "Hidden", status: "completed", timestamp: 1 }
    const blocks = [thought, ...blocksFrom(101, 20)]
    const mounted = mountToolGroup(blocks, { sessionId: "render-ownership", following: false, top: { index: 100, offset: -90 }, open: [] })
    try {
      const page = layOut(mounted)
      await page.render({ ...window(100, 0), blocks })
      assert.equal(page.shows(), "text:b101-90")
      assert.equal(mounted.awayFromTail(), true)
      assert.deepEqual([mounted.pageRequests(), mounted.aroundRequests.length], [0, 0])
    } finally { mounted.dispose() }
  })

  test("a layout change while a place waits moves nothing, and a row pressed meanwhile does not take the landing to the live end", async () => {
    const saved = { sessionId: "render-ownership", following: false, top: { index: 25, offset: -80 }, open: [] }
    const mounted = mountToolGroup([...blocksFrom(20, 9), tool("call")], saved)
    try {
      const page = layOut(mounted)
      const waiting = { startBlockIndex: 26, hasBefore: true, windowCurrent: true }
      await page.render({ ...waiting, blocks: [...blocksFrom(26, 9), tool("call")] })
      page.scroll(300)
      await page.render({ ...waiting, blocks: [text("inserted"), ...blocksFrom(26, 9), tool("call")] })
      mounted.resize()
      assert.equal(page.top(), 300, "no row is held before the place lands")
      const header = mounted.header()
      assert.ok(header)
      mounted.press(header)
      mounted.settlePage(true)
      await page.render({ ...window(0, 0), blocks: [...blocksFrom(0, 29), tool("call")] })
      mounted.mutate()
      await settle()
      assert.equal(page.shows(), "text:b25-80")
      assert.deepEqual(mounted.reading(), { ...saved, seenMessages: 0 })
    } finally { mounted.dispose() }
  })

  test("Return to latest, a notification, and a found row win over a place that still waits", async () => {
    const saved = { sessionId: "render-ownership", following: false, top: { index: 90, offset: 0 }, open: [] }
    for (const request of ["latest", "attend", "find"] as const) {
      const mounted = mountToolGroup(blocksFrom(20, 10), saved)
      try {
        const page = layOut(mounted)
        await page.render({ ...window(20, 10), atTail: false, hasNewer: true })
        assert.equal(mounted.aroundRequests.length, 1)
        if (request === "find") mounted.markBlock("text:b25")
        else if (request === "attend") mounted.attend()
        else {
          const click = mounted.elements().find(node => String(node.properties.class).includes("jump-latest"))?.properties.onClick
          assert.equal(typeof click, "function")
          if (typeof click === "function") click()
        }
        await settle()
        assert.equal(mounted.aroundRequests[0]?.signal.aborted, true, request)
        mounted.aroundRequests[0]?.settle("unread")
        await settle()
        assert.equal(mounted.reading()?.following, request !== "find")
        assert.notEqual(mounted.reading()?.top?.index, 90)
      } finally { mounted.dispose() }
    }
  })

  test("content that shrinks or empties for a moment moves neither the reader nor the saved place", async () => {
    const mounted = mountToolGroup(blocksFrom(0, 30), createReadingPlaces(pagesOf()))
    try {
      const page = layOut(mounted)
      await page.render(window(0, 30))
      page.scroll(2000)
      const saved = mounted.reading()
      assert.deepEqual(saved?.top, { index: 20, offset: 0 })
      // The rows below the reader go, so the browser clamps the offset.
      await page.render(window(0, 22))
      assert.equal(page.top(), 1800)
      assert.deepEqual(mounted.reading(), saved)
      assert.equal(mounted.awayFromTail(), true)
      await page.render(window(0, 30))
      assert.equal(page.top(), 2000)
      await page.render({ blocks: [], startBlockIndex: null })
      assert.deepEqual(mounted.reading(), saved)
      await page.render(window(0, 30))
      assert.equal(page.top(), 2000)
      assert.deepEqual(mounted.reading(), saved)
      // The window that comes back can hold only the live end.
      await page.render({ blocks: [], startBlockIndex: null })
      await page.render(window(22, 8))
      assert.equal(mounted.pageRequests(), 1)
      assert.deepEqual(mounted.reading(), saved)
      await page.render(window(0, 30))
      assert.equal(page.top(), 2000)
    } finally { mounted.dispose() }
  })

  test("an older page that lands under a clamped reader keeps their place and offset", async () => {
    const mounted = mountToolGroup(blocksFrom(20, 30), createReadingPlaces(pagesOf()))
    try {
      const page = layOut(mounted)
      mounted.readAhead(true)
      await page.render(window(20, 30))
      page.scroll(500)
      assert.equal(mounted.pageRequests(), 1)
      const saved = mounted.reading()
      assert.deepEqual(saved?.top, { index: 25, offset: 0 })
      await page.render(window(20, 7))
      assert.equal(page.top(), 300)
      mounted.settlePage(true)
      await page.render(window(10, 17))
      assert.deepEqual(mounted.reading(), saved)
      await page.render(window(10, 40))
      assert.equal(page.shows(), "text:b25-0")
      assert.deepEqual(mounted.reading(), saved)
    } finally { mounted.dispose() }
  })

  test("a reader a few lines above the end stays there on a reload and while scrolling up, and follows again at the end", async () => {
    const mounted = mountToolGroup(blocksFrom(0, 30), { sessionId: "render-ownership", following: false, top: { index: 25, offset: -80 }, open: [] })
    try {
      const page = layOut(mounted)
      await page.render(window(0, 30))
      assert.equal(page.top(), 2580)
      assert.deepEqual(mounted.reading()?.top, { index: 25, offset: -80 })
      for (const top of [2579, 2565]) {
        page.scroll(top)
        assert.deepEqual(mounted.reading()?.top, { index: 25, offset: 2500 - top })
      }
      page.scroll(2600)
      assert.equal(mounted.reading()?.following, true)
      page.scroll(2580)
      assert.equal(mounted.reading()?.following, true, "a following reader within a few lines of the end still follows")
    } finally { mounted.dispose() }
  })

  test("a place near the end holds until the opened rows below it have their height", async () => {
    const mounted = mountToolGroup(blocksFrom(0, 12), { sessionId: "render-ownership", following: false, top: { index: 10, offset: 0 }, open: [] })
    try {
      const page = layOut(mounted)
      await page.render(window(0, 12))
      assert.equal(mounted.awayFromTail(), true)
      assert.deepEqual(mounted.reading()?.top, { index: 10, offset: 0 })
      await page.render(window(0, 20))
      assert.equal(page.shows(), "text:b10-0")
    } finally { mounted.dispose() }
  })

  test("one scroll event writes the place once and measures no more rows in a long chat than in a short one", async () => {
    const work = async (count: number, position: number) => {
      const browser = pagesOf()
      const mounted = mountToolGroup(blocksFrom(0, count), createReadingPlaces(browser))
      try {
        const page = layOut(mounted)
        await page.render(window(0, count))
        page.scroll(position * ROW + 200)
        const before = { measures: page.measures(), writes: browser.tab.writes() }
        page.scroll(position * ROW)
        assert.equal(browser.tab.writes() - before.writes, 1)
        const measures = page.measures() - before.measures
        const writes = browser.tab.writes()
        page.reported()
        assert.equal(browser.tab.writes(), writes, "an unchanged place writes nothing")
        return measures
      } finally { mounted.dispose() }
    }
    const short = await work(40, 4)
    // Two searches, one for the reader and one for the rows on screen, each
    // take two more steps through four times as many rows.
    assert.ok(await work(160, 4) - short <= 6, "rows below the reader")
    assert.ok(await work(160, 150) - short <= 6, "rows above the reader")
  })
})