import { expect, jest, test } from "bun:test"
import { Socket } from "effect/socket"
import type { TranscriptFindRequest, TranscriptFindResult, TranscriptSearchRequest, TranscriptSearchResult } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { mountToolGroup } from "../render-ownership-loader-fixture.js"

async function settle() {
  jest.advanceTimersByTime(600)
  for (let turn = 0; turn < 8; turn++) await Promise.resolve()
}

test("Find navigates saved occurrences inside one collapsed call and follows only changed output", async () => {
  jest.useFakeTimers()
  const scans: TranscriptFindRequest[] = []
  const mounted = mountToolGroup([], undefined, true, false, undefined, { queries: {
    transcriptFind({ request }) {
      scans.push(request)
      return { blockCount: 12, openFromBlockIndex: 11, more: false, matches: request.fromBlockIndex ? [] : ["item1", "item2"].map((match, occurrence) => ({
        blockId: "tool:call#2", blockIndex: 2, occurrence, context: { before: "", match, after: "", offset: occurrence * 6 },
      })) }
    },
  } })
  try {
    const input = mounted.elements().find(node => node.tag === "input")!
    const bar = mounted.elements().find(node => node.properties.role === "search")!
    const type = (value: string) => {
      const handler = input.properties.onInput
      if (typeof handler !== "function") throw new TypeError("No search input")
      handler({ currentTarget: { value } })
    }
    const tap = (label: string) => {
      const click = mounted.elements().find(node => (node.properties["aria-label"] ?? node.children[0]?.text) === label)?.properties.onClick
      if (typeof click !== "function") throw new TypeError(`Missing ${label}`)
      click()
    }
    const press = (key: string, altKey = false) => {
      const handler = bar.properties.onKeyDown
      if (typeof handler !== "function") throw new TypeError("Missing Find keyboard control")
      handler({ key, altKey, target: input, preventDefault() {} })
    }
    tap("Each match")
    tap("Regular expression")
    type("(")
    await settle()
    expect(mounted.text()).toContain("Bad pattern")
    expect(scans).toHaveLength(0)
    press("c", true)
    type("item\\d")
    await settle()
    expect(scans).toEqual([{ pattern: "item\\d", regex: true, matchCase: true, includeThinking: true, includeContext: true, fromBlockIndex: 0 }])
    expect(mounted.text()).toContain("0/2")
    tap("Previous match")
    await settle()
    expect(mounted.watchRequests()).toEqual(["tool:call#2"])
    const tool = { kind: "tool", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "ls" }, timestamp: 1, status: "completed" } as const
    mounted.publish({ blocks: [{ ...tool, id: "other" }, { ...tool, id: "call#2", content: `${"line\n".repeat(40)}item1 item2` }], startBlockIndex: 1 })
    mounted.frame()
    mounted.mutate()
    expect(mounted.groupOpen()).toBe(true)
    expect(mounted.text()).toContain("item1 item2")
    const mark = () => mounted.elements().find(node => node.tag === "mark")
    const highlighted = () => {
      const range = mounted.highlights.get("flywheel-find")?.values().next().value
      return range?.startContainer?.textContent.slice(range.startOffset, range.endOffset)
    }
    expect(highlighted()).toBe("item2")
    expect(mark()).toBeUndefined()
    expect(mounted.text()).toContain("2/2")
    press("Enter")
    await settle()
    mounted.mutate()
    expect(highlighted()).toBe("item1")
    expect(mark()).toBeUndefined()
    mounted.transcriptChange({ kind: "deltas", replaced: [], structural: false, streamingChanged: true })
    mounted.transcriptChange({ kind: "status" })
    await settle()
    expect(scans.map(scan => scan.fromBlockIndex)).toEqual([0, 11])
    expect(mounted.text()).toContain("1/2")
    expect(mounted.elements().includes(input)).toBe(true)
    type("")
    expect(highlighted()).toBeUndefined()
    mounted.toggle()
    expect(mounted.groupOpen()).toBe(false)
    const command = { ...tool, id: "call#2", content: "line", contentOmittedLines: 1 }
    mounted.publish({ blocks: [{ ...tool, id: "other", content: "other output" }, command] })
    expect(mounted.groupOpen()).toBe(false)
    type("item\\d")
    await settle()
    tap("Next match")
    await settle()
    mounted.mutate()
    expect(mounted.groupOpen()).toBe(true)
    expect(mounted.hydrationRequests).toEqual(["call#2"])
    expect(mark()?.children[0]?.text).toBe("item1")
    expect(mark()?.properties.scrolledIntoView).toEqual({ block: "center", behavior: "instant" })
    const body = mounted.elements().find(node => node.tag === "pre")
    expect(body).toBeDefined()
    mounted.mutate()
    mounted.publish({ bodies: { "call#2": { blockId: "tool:call#2", content: "line\nitem1 item2" } } })
    mounted.mutate()
    expect(mounted.elements().includes(body!)).toBe(true)
    expect(highlighted()).toBe("item1")
    expect(mounted.text()).not.toContain("other output")
    expect(mark()).toBeUndefined()
  } finally { mounted.dispose(); jest.useRealTimers() }
})

type FindBarMount = ReturnType<typeof mountToolGroup>
function controls(mounted: FindBarMount) {
  const named = (label: string) => mounted.elements().find(node => (node.properties["aria-label"] ?? node.children[0]?.text) === label)
  const run = (handler: unknown, event?: { readonly [name: string]: unknown }) => {
    if (typeof handler !== "function") throw new TypeError("Missing Find control")
    handler(event)
  }
  const input = mounted.elements().find(node => node.tag === "input")!
  return {
    input,
    named,
    tap: (label: string) => run(named(label)?.properties.onClick),
    type: (value: string) => run(input.properties.onInput, { currentTarget: { value } }),
    press: (key: string, held: { readonly [name: string]: unknown } = {}) => run(mounted.elements().find(node => node.properties.role === "search")!.properties.onKeyDown, { key, target: input, preventDefault() {}, ...held }),
    count: () => mounted.elements().find(node => node.properties.class === "find-count")!.textContent,
    list: () => mounted.elements().find(node => node.properties.role === "listbox"),
    rows: () => mounted.elements().filter(node => node.properties.role === "option"),
    active: () => mounted.elements().find(node => node.properties.role === "option" && node.properties["aria-selected"] === true)?.textContent,
    click(row: FindBarNode, pressed: FindBarNode = row) {
      run(pressed.properties.onPointerDown, { preventDefault() {} })
      run(row.properties.onClick)
    },
  }
}
/** Compares nodes by identity, so a failure prints no tree. */
const same = (nodes: readonly FindBarNode[], expected: readonly FindBarNode[]) => nodes.length === expected.length && nodes.every((node, index) => node === expected[index])
type FindBarNode = ReturnType<FindBarMount["elements"]>[number]

test("Alt+C and Alt+R switch their options where Option types another character, and follow the letters of the layout", () => {
  const mounted = mountToolGroup([], undefined, true, false, undefined, { queries: {} })
  const bar = controls(mounted)
  const on = () => ["Match case", "Regular expression"].map(label => bar.named(label)?.properties["aria-pressed"])
  try {
    bar.press("ç", { code: "KeyC", altKey: true })
    expect(on()).toEqual([true, false])
    bar.press("\u00ae", { code: "KeyR", altKey: true })
    expect(on()).toEqual([true, true])
    // Dvorak types j with the C key and c with the I key.
    bar.press("j", { code: "KeyC", altKey: true })
    expect(on()).toEqual([true, true])
    bar.press("c", { code: "KeyI", altKey: true })
    expect(on()).toEqual([false, true])
    // Windows can report AltGr as Ctrl+Alt, and it types letters such as ć.
    bar.press("ć", { code: "KeyC", altKey: true, ctrlKey: true })
    bar.press("ç", { code: "KeyC", altKey: true, metaKey: true })
    expect(on()).toEqual([false, true])
  } finally { mounted.dispose() }
})

test("each match keeps its count and mark until a changed search answers, and steps nowhere meanwhile", async () => {
  jest.useFakeTimers()
  const answers: PromiseWithResolvers<TranscriptFindResult>[] = []
  const found = (...matches: string[]): TranscriptFindResult => ({ blockCount: 12, openFromBlockIndex: 11, more: false, matches: matches.map((match, occurrence) => ({
    blockId: "tool:call#2", blockIndex: 2, occurrence, context: { before: "", match, after: "", offset: occurrence * 6 },
  })) })
  const tool = { kind: "tool", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "ls" }, timestamp: 1, status: "completed" } as const
  const mounted = mountToolGroup([{ ...tool, id: "other" }, { ...tool, id: "call#2", content: "item1 item2" }], undefined, true, false, undefined, { queries: {
    transcriptFind() { const answer = Promise.withResolvers<TranscriptFindResult>(); answers.push(answer); return answer.promise },
  } })
  const bar = controls(mounted)
  const marked = () => { mounted.mutate(); return mounted.highlights.has("flywheel-find") }
  try {
    bar.tap("Each match")
    bar.type("item")
    await settle()
    answers[0]!.resolve(found("item1", "item2"))
    await settle()
    bar.press("Enter")
    await settle()
    expect(bar.count()).toBe("1/2")
    expect(marked()).toBe(true)
    // New output whose rescan fails keeps the count, and the reader tries again by itself.
    mounted.transcriptChange({ kind: "status" })
    await settle()
    answers[1]!.reject(new Error("Too many finds are running"))
    await settle()
    expect(bar.count()).toBe("1/2")
    jest.advanceTimersByTime(10_000)
    await settle()
    expect(answers).toHaveLength(3)
    answers[2]!.resolve(found("item1", "item2"))
    await settle()
    // Show thinking asks again for the same words, so the match stays the current one.
    mounted.publish({ settings: undefined })
    expect(bar.count()).toBe("Updating…")
    expect(marked()).toBe(true)
    await settle()
    answers[3]!.resolve(found("item1", "item2"))
    await settle()
    expect(bar.count()).toBe("1/2")
    // Other words: the answer for the first change comes late and never shows.
    bar.type("item2")
    expect(bar.count()).toBe("Updating…")
    expect(marked()).toBe(true)
    expect(bar.named("Next match")?.properties["aria-disabled"]).toBe(true)
    const landed = mounted.watchRequests().length
    bar.press("Enter")
    bar.tap("Next match")
    await settle()
    expect(mounted.watchRequests()).toHaveLength(landed)
    bar.type("item3")
    await settle()
    answers[4]!.resolve(found("item2"))
    await settle()
    expect(bar.count()).toBe("Updating…")
    // The connection explains this loss, and the transcript that the next lane reads asks again.
    answers[5]!.reject(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) }))
    await settle()
    expect(bar.count()).toBe("Updating…")
    expect(marked()).toBe(true)
    bar.press("Enter")
    expect(mounted.watchRequests()).toHaveLength(landed)
    mounted.transcriptChange({ kind: "window", reason: "install", adopted: [] })
    await settle()
    expect(answers).toHaveLength(7)
    answers[6]!.reject(new Error("The find pattern took too long to match"))
    await settle()
    expect(bar.count()).toBe("Find failed")
    expect(marked()).toBe(false)
    bar.tap("Retry")
    await settle()
    answers[7]!.resolve(found("item3"))
    await settle()
    expect(bar.count()).toBe("0/1")
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("ranked matches stay in place until the changed search answers, and none of them opens meanwhile", async () => {
  jest.useFakeTimers()
  const searches: { readonly request: TranscriptSearchRequest; readonly answer: PromiseWithResolvers<TranscriptSearchResult> }[] = []
  const hits = (...ids: string[]): TranscriptSearchResult => ({ total: 5, page: 1, pageSize: 3, hits: ids.map(id => ({ sessionId: "s1", sessionTitle: "Other chat", entryId: id, role: "user" as const, snippet: id })) })
  const mounted = mountToolGroup([], undefined, true, false, undefined, { queries: {
    transcriptSearch({ request }) { const answer = Promise.withResolvers<TranscriptSearchResult>(); searches.push({ request, answer }); return answer.promise },
  } })
  const bar = controls(mounted)
  const alerts = () => mounted.elements().filter(node => node.properties.role === "alert").map(node => node.textContent)
  const answer = async (result: TranscriptSearchResult) => { searches.at(-1)!.answer.resolve(result); await settle() }
  try {
    bar.type("ka")
    await settle()
    await answer(hits("a", "b", "c"))
    bar.press("ArrowDown")
    await settle()
    expect(bar.count()).toBe("2 of 5")
    const [list, rows] = [bar.list()!, bar.rows()]
    const opened = mounted.watchRequests().length

    for (const change of [() => bar.type("kaf"), () => bar.tap("All sessions")]) {
      change()
      expect(bar.list() === list).toBe(true)
      expect(same(bar.rows(), rows)).toBe(true)
      expect(bar.count()).toBe("Updating…")
      expect(list.properties["aria-busy"]).toBe(true)
      expect(mounted.text()).not.toContain("Other chat")
      await settle()
      bar.press("Enter")
      bar.press("ArrowDown")
      bar.click(rows[2]!)
      bar.tap("More")
      await settle()
    }
    expect(mounted.watchRequests()).toHaveLength(opened)
    expect(searches.map(({ request }) => [request.query, request.page, request.sessionId === undefined])).toEqual([["ka", 1, false], ["kaf", 1, false], ["kaf", 1, true]])
    // The first change answers late and never shows.
    searches[1]!.answer.resolve(hits("late"))
    await settle()
    expect(same(bar.rows(), rows)).toBe(true)
    await answer(hits("a", "b", "c"))
    expect(bar.list() === list).toBe(true)
    expect(same(bar.rows(), rows)).toBe(true)
    expect(bar.count()).toBe("2 of 5")
    expect(mounted.text()).toContain("Other chat")

    bar.tap("More")
    await settle()
    searches.at(-1)!.answer.reject(new Error("the read timed out"))
    await settle()
    expect(same(bar.rows(), rows)).toBe(true)
    expect(alerts()).toEqual(["Not updated: the read timed out"])
    expect(mounted.elements().filter(node => node.tag === "button" && node.textContent === "Retry")).toHaveLength(1)
    // More asks for the page that failed, as Retry does.
    for (const again of ["More", "Retry"]) {
      const asked = searches.length
      bar.tap(again)
      await settle()
      expect(searches.slice(asked).map(({ request }) => request.page)).toEqual([2])
      if (again === "More") searches.at(-1)!.answer.reject(new Error("the read timed out"))
      await settle()
    }
    await answer({ ...hits("d", "a"), page: 2 })
    expect(alerts()).toEqual([])
    expect(same(bar.rows().slice(0, 3), rows)).toBe(true)
    expect(bar.rows()).toHaveLength(5)
    expect(bar.named("More")).toBeUndefined()

    // A letter typed and taken back asks for the same search, so its pages and the chosen hit stay and nothing is read.
    bar.press("ArrowUp")
    bar.press("ArrowUp")
    await settle()
    const [paged, chosen, reads] = [bar.rows(), bar.active(), searches.length]
    expect(bar.count()).toBe("5 of 5")
    const landings = mounted.watchRequests().length
    bar.type("kafk")
    expect(bar.count()).toBe("Updating…")
    bar.press("Enter")
    bar.type("kaf")
    await settle()
    expect(searches).toHaveLength(reads)
    expect(same(bar.rows(), paged)).toBe(true)
    expect(bar.active()).toBe(chosen)
    expect(bar.count()).toBe("5 of 5")
    expect(mounted.watchRequests()).toHaveLength(landings)

    // A press that went down on a row which the answer took away opens nothing.
    bar.type("kafk")
    await settle()
    const pressed = bar.rows()[2]!
    await answer(hits("x", "y"))
    bar.click(bar.rows()[1]!, pressed)
    await settle()
    expect(mounted.watchRequests()).toHaveLength(landings)
    expect(bar.active()).toContain("x")

    bar.type("kafka")
    await settle()
    searches.at(-1)!.answer.reject(new Error("no index"))
    await settle()
    expect(bar.rows()).toHaveLength(0)
    expect(mounted.text()).toContain("Could not read matches: no index")
    bar.type("")
    expect(mounted.text()).not.toContain("no index")
    expect(bar.count()).toBe("")
    // A cleared search starts again at its first page.
    bar.type("kafka")
    expect(bar.rows()).toHaveLength(0)
    await settle()
    expect(searches.at(-1)!.request.page).toBe(1)
    await answer(hits("a"))
    expect(bar.rows()).toHaveLength(1)
  } finally { mounted.dispose(); jest.useRealTimers() }
})
