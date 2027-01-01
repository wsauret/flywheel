/** @jsxImportSource @opentui/solid */
/** The terminal view of what a chat sends (PI-INTERACTION-253). reader.test.ts proves what the runtime answers. */
import { afterEach, expect, it } from "bun:test"
import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { createRoot, createSignal } from "solid-js"
import { CONTEXT_GROUP_TITLES, CONTEXT_NOTES, type ContextRequest, type ContextText, type ContextView } from "../../../../src/protocol/modules/context-view.js"
import type { RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { createOverlayLayers } from "../../../../src/tui/components/modal-stack.js"
import { OverlayHost, OverlayScope } from "../../../../src/tui/components/modal/modal.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { ToastProvider } from "../../../../src/tui/context/toast.js"
import type { SettingsDestination } from "../../../../src/tui/modals/settings/settings-destination.js"
import { createContextViewSurface } from "../../../../src/tui/modules/context-view/surface.js"
import { BOLD } from "../../../../src/tui/terminal/text-attributes.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { recordedQuery, runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { testRender } from "../../../helpers/tui-render.js"

const theme = resolveTheme(flywheelTheme, "dark")
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

// The view names the year of a time only outside the current year.
const YEAR = new Date().getFullYear()

const REQUEST: ContextRequest = {
  requestId: "r1", model: "gpt-5.5", sentAt: new Date(YEAR, 11, 24, 9, 5).getTime(), total: 23_457, exact: true,
  groups: [
    { id: "system", parts: [
      { id: "section:logging", name: "Logging", tokens: 457, section: { switch: "logging" } },
      { id: "section:tools", name: "Tool rules", tokens: 5_000, section: { because: "Calls fail without it." } },
    ] },
    { id: "tools", parts: [{ id: "tool:bash", name: "bash", tokens: 9_000 }] },
    { id: "added", parts: [{ id: "engine:0", name: "engine: context", tokens: null, missing: { extent: "all", reason: "The record holds the name and not the text." } }] },
    { id: "conversation", parts: [{ id: "message:0", name: "You", tokens: 9_000 }] },
  ],
}
const TITLE: ContextRequest = {
  requestId: "t1", purpose: "session-title", model: "gpt-6-mini", sentAt: new Date(YEAR, 11, 24, 9, 4).getTime(), total: 300, exact: true,
  groups: [{ id: "conversation", parts: [{ id: "message:0", name: "You", tokens: 300 }] }],
}
const VIEW: ContextView = {
  reading: 23_457, resetSince: false, request: REQUEST,
  own: [{ requestId: "t1", purpose: "session-title", model: TITLE.model, sentAt: TITLE.sentAt, tokens: 300 }],
}

async function openView(options: {
  readonly view?: ContextView | (() => ContextView)
  readonly text?: (part: string, offset: number, requestId: string) => ContextText | Promise<ContextText>
  readonly own?: () => ContextRequest | Promise<ContextRequest>
  readonly width?: number
  readonly height?: number
} = {}) {
  let answer: () => ContextView | Promise<ContextView> = () => typeof options.view === "function" ? options.view() : options.view ?? VIEW
  const queries: RuntimeQuery[] = []
  const destinations: SettingsDestination[] = []
  const layers = createOverlayLayers()
  const modal = layers.dialog
  const lanes = fakeLanes()
  const [header, setHeader] = createSignal(VIEW.reading)
  const [front, setFront] = createSignal<string | undefined>("chat")
  const { open, dispose } = createRoot((release) => ({ dispose: release, open: createContextViewSurface({
    modal, foregroundId: front, contextTokens: header, onLane: lanes.onLane,
    navigate: { openSettings: async (destination) => { destinations.push(destination) }, openSurface: () => {}, navigateSession: () => {} },
    client: { query: recordedQuery((query) => { queries.push(query) }, runtimeQuery({
      "context.request": async ({ requestId }) => requestId === undefined ? answer() : { ...VIEW, own: [], request: await (options.own?.() ?? TITLE) },
      "context.text": ({ part, offset, requestId }) => options.text?.(part, offset, requestId) ?? { text: `text of ${part}`, next: null },
    })) },
  }) }))
  expect(queries, "nothing is read before the view opens").toEqual([])
  open()
  const result = await testRender(() => <ThemeProvider mode="dark"><ToastProvider><OverlayScope layers={layers}><OverlayHost clipboard={{ copy: async () => "clipboard", readImage: async () => null }} /></OverlayScope></ToastProvider></ThemeProvider>, { width: options.width ?? 100, height: options.height ?? 40 })
  cleanups.push(() => { result.renderer.destroy(); dispose() })
  const settle = async () => { for (let turn = 0; turn < 8; turn++) await Promise.resolve(); await result.flush() }
  await settle()
  const lines = () => result.captureCharFrame().split("\n")
  const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
  return {
    modal, lanes, queries, destinations, lines, settle, setHeader, setFront, open,
    frame: () => lines().join("\n"),
    /** The text of the frame without its borders and wraps. */
    words: () => lines().map((line) => line.replace(/[│╭╮╰╯─]/g, "").trim()).filter(Boolean).join(" "),
    row: (text: string) => lines().find((line) => line.includes(text)) ?? "",
    answerWith(next: typeof answer) { answer = next },
    key: async (...names: readonly string[]) => { for (const name of names) { modal.input({ name }); await settle() } },
    press: async (text: string) => {
      const y = lines().findIndex((line) => line.includes(text))
      if (y < 0) throw new Error(`not on screen: ${text}`)
      const x = lines()[y]?.indexOf(text) ?? 0
      await result.mockMouse.pressDown(x, y)
      await result.mockMouse.release(x, y)
      await settle()
    },
    span: (text: string) => result.captureSpans().lines.flatMap(({ spans }) => spans).find((span) => span.text.includes(text)),
    list: () => {
      const found = descendants(result.renderer.root).find((node) => node instanceof ScrollBoxRenderable)
      if (!(found instanceof ScrollBoxRenderable)) throw new TypeError("the view has no list")
      return found
    },
  }
}

it("heads with the model, the time and the header's number, and starts with its groups closed after one read", async () => {
  const view = await openView()
  expect(view.queries).toEqual([{ type: "context.request", sessionId: "chat" }])
  expect(view.words()).toContain("gpt-5.5 · Dec 24, 09:05 · 23,457 tokens")
  expect(view.words()).toContain(CONTEXT_NOTES.estimates)
  const rows = view.lines().filter((line) => line.includes("▸")).map((line) => line.replace(/[│›▸]/g, "").trim().replace(/ {2,}/g, " "))
  expect(rows).toEqual([
    `${CONTEXT_GROUP_TITLES.system} 5,457 23%`, `${CONTEXT_GROUP_TITLES.tools} 9,000 38%`, `${CONTEXT_GROUP_TITLES.added} size not recorded`,
    `${CONTEXT_GROUP_TITLES.conversation} 9,000 38%`, "Title · Dec 24, 09:04 300",
  ])
  expect(view.lines().findIndex((line) => line.includes("Sent by Flywheel"))).toBeGreaterThan(view.lines().findIndex((line) => line.includes(CONTEXT_GROUP_TITLES.conversation)))
  expect(view.span(CONTEXT_GROUP_TITLES.system)).toMatchObject({ fg: theme.primary, attributes: BOLD })
  expect(view.span(CONTEXT_GROUP_TITLES.tools)?.fg).toEqual(theme.text)
})

it("reads a text only when its row opens, and once", async () => {
  const view = await openView()
  await view.key("return")
  expect(view.row("Logging")).toMatch(/▸ Logging +457 +2%/)
  expect(view.queries).toHaveLength(1)
  await view.key("down", "down", "return")
  expect(view.queries.slice(1)).toEqual([{ type: "context.text", sessionId: "chat", requestId: "r1", part: "section:tools", offset: 0 }])
  expect(view.words()).toContain("No switch. Calls fail without it. text of section:tools")
  expect(view.span("text of section:tools")?.fg).toEqual(theme.text)
  expect(view.span("No switch.")?.fg).toEqual(theme.textMuted)
  await view.key("return")
  expect(view.frame()).not.toContain("text of section:tools")
  await view.key("return")
  expect(view.frame()).toContain("text of section:tools")
  expect(view.queries).toHaveLength(2)
})

it("names the switch of a section and opens it, by key and by press", async () => {
  const view = await openView()
  await view.key("return", "down", "return")
  expect(view.words()).toContain("Turned off by the switch Logging.")
  await view.key("s")
  await view.press("Open the switch")
  expect(view.destinations).toEqual(Array.from({ length: 2 }, () => ({ kind: "prompt-section", section: "logging" })))
  await view.key("down", "s")
  expect(view.destinations, "a section without a switch opens none").toHaveLength(2)
  await view.press("Open the switch")
  expect(view.destinations, "a press opens the switch of its own section").toHaveLength(3)
  expect(view.row("Logging")).toContain("›")
})

it("says why a text was not kept and reads nothing for it", async () => {
  const view = await openView()
  await view.press(CONTEXT_GROUP_TITLES.added)
  await view.press("engine: context")
  expect(view.words()).toContain("The record holds the name and not the text.")
  expect(view.queries).toHaveLength(1)
})

it("gives a long text page by page, scrolls it, and keeps the rows in place", async () => {
  const page = (name: string) => Array.from({ length: 60 }, (_, index) => `${name} line ${index}`).join("\n")
  const view = await openView({ height: 30, text: (_part, offset) => offset === 0 ? { text: page("first"), next: 700 } : { text: `\n${page("second")}`, next: null } })
  await view.press(CONTEXT_GROUP_TITLES.tools)
  await view.key("down", "return")
  expect(view.frame()).toContain("first line 0")
  expect(view.frame()).not.toContain("first line 59")
  await view.key("pagedown")
  expect(view.list().scrollTop).toBeGreaterThan(5)
  expect(view.frame()).not.toContain("first line 0\u0020")
  await view.key("down")
  expect(view.row("Show more")).toContain("›")
  const top = view.list().scrollTop
  await view.key("return")
  expect(view.queries.at(-1)).toMatchObject({ type: "context.text", offset: 700 })
  expect(view.frame()).toContain("first line 59")
  expect(view.list().scrollTop).toBe(top)
  expect(view.frame()).not.toContain("Show more")
  await view.key("pagedown", "pagedown", "pagedown", "pagedown", "pagedown")
  expect(view.frame()).toContain("second line 59")
})

it("holds the reader's place when a text arrives above it (PI-INTERACTION-098)", async () => {
  const slow = Promise.withResolvers<ContextText>()
  const lines = (name: string) => Array.from({ length: 60 }, (_, index) => `${name} line ${index}`).join("\n")
  const view = await openView({ height: 30, text: (part) => part === "section:logging" ? slow.promise : { text: lines("rules"), next: null } })
  await view.key("return", "down", "return", "down", "down", "return", "pagedown")
  const reading = view.lines()
  expect(reading.join("\n")).toContain("rules line 20")
  slow.resolve({ text: lines("logging"), next: null })
  await view.settle()
  expect(view.lines().filter((line) => line.includes("line")).map((line) => line.slice(0, 40))).toEqual(reading.filter((line) => line.includes("line")).map((line) => line.slice(0, 40)))
})

it("takes the selection along when a page key leaves its row, so the next key acts on screen", async () => {
  const parts = Array.from({ length: 200 }, (_, index) => ({ id: `message:${index}`, name: `Message ${index}`, tokens: 100 }))
  const view = await openView({ view: { ...VIEW, own: [], request: { ...REQUEST, total: 20_000, groups: [{ id: "conversation", parts }] } } })
  const selected = () => view.lines().filter((line) => line.includes("›"))
  await view.key("return", "pagedown", "pagedown", "pagedown", "pagedown", "pagedown")
  const top = view.list().scrollTop
  expect(top).toBeGreaterThan(100)
  const first = view.lines().find((line) => line.includes("Message"))
  expect(selected()).toEqual([first ?? ""])
  await view.key("down")
  expect(view.list().scrollTop, "the list stays where the reader paged to").toBe(top)
  expect(selected()).toHaveLength(1)
  expect(selected()).not.toEqual([first ?? ""])
})

it("selects the row whose open text fills the screen after a page key", async () => {
  const view = await openView({ height: 24, text: (part) => ({ text: Array.from({ length: 60 }, (_, index) => `${part} line ${index}`).join("\n"), next: null }) })
  await view.key("return", "down", "return", "down", "return", "up")
  expect(view.row("Logging")).toContain("› ▾")
  for (let page = 0; page < 20 && (view.frame().includes("section:logging") || view.frame().includes("▾")); page++) await view.key("pagedown")
  expect(view.frame()).toContain("section:tools line")
  await view.key("return")
  expect(view.row("Tool rules")).toContain("› ▸")
})

it("comes back to the same place after another view covered it", async () => {
  const view = await openView({ height: 24, text: () => ({ text: Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n"), next: null }) })
  await view.key("return", "down", "return", "pagedown")
  const reading = view.lines()
  expect(view.list().scrollTop).toBeGreaterThan(5)
  const queries = view.queries.length
  const cover = view.modal.push(() => <text>the switches</text>)
  await view.settle()
  expect(view.frame()).toContain("the switches")
  cover.close()
  await view.settle()
  expect(view.lines()).toEqual(reading)
  await view.key("down", "up")
  expect(view.row("Logging")).toContain("› ▾")
  expect(view.queries).toHaveLength(queries)
})

it("changes nothing under the reader when the chat sends another request, and one line offers it", async () => {
  const view = await openView()
  await view.key("return", "down", "return")
  const before = view.lines()
  view.setHeader(40_000)
  await view.settle()
  expect(view.queries.filter(({ type }) => type === "context.request")).toHaveLength(1)
  const changed = view.lines().filter((line, index) => line !== before[index])
  expect(changed).toHaveLength(1)
  expect(changed[0]).toContain(CONTEXT_NOTES.moved)
  expect(changed[0]).toContain("Show the latest request")

  const newer = Promise.withResolvers<ContextView>()
  view.answerWith(() => newer.promise)
  await view.key("r", "r")
  expect(view.queries.filter(({ type }) => type === "context.request")).toHaveLength(2)
  expect(view.frame()).toContain("text of section:logging")
  newer.resolve({ ...VIEW, reading: 40_000, request: { ...REQUEST, requestId: "r2", total: 40_000 } })
  await view.settle()
  expect(view.words()).toContain("40,000 tokens")
  expect(view.frame()).not.toContain(CONTEXT_NOTES.moved)
  expect(view.row("Logging")).toContain("› ▾")
})

const newerView = (requestId: string, total: number): ContextView => ({ ...VIEW, reading: total, request: { ...REQUEST, requestId, total } })
const numbered = (name: string) => Array.from({ length: 60 }, (_, index) => `${name} line ${index}`).join("\n")

it("keeps the open rows, their nodes, the place and the old text until the text of the newer request arrives", async () => {
  const texts = new Map<string, PromiseWithResolvers<ContextText>>()
  const view = await openView({ height: 30, text: (_part, offset, requestId) => {
    if (requestId === "r1") return { text: numbered("old"), next: 700 }
    const answer = Promise.withResolvers<ContextText>()
    texts.set(`${requestId}@${offset}`, answer)
    return answer.promise
  } })
  await view.key("return", "down", "down", "return", "pagedown")
  const nodes = view.list().getChildren()
  const top = view.list().scrollTop
  expect(top).toBeGreaterThan(5)
  const read = () => view.lines().filter((line) => line.includes("line "))
  const reading = read()

  view.answerWith(() => newerView("r2", 40_000))
  await view.key("r")
  expect(view.words()).toContain("40,000 tokens")
  expect(read(), "the old text stays in its place").toEqual(reading)
  expect(view.list().scrollTop).toBe(top)
  expect(view.list().getChildren()).toEqual(nodes)
  expect(view.frame()).toContain("Updating...")
  expect(view.queries.at(-1)).toEqual({ type: "context.text", sessionId: "chat", requestId: "r2", part: "section:tools", offset: 0 })

  // "Show more" would add a page of one request to the text of another.
  const queries = view.queries.length
  await view.key("down", "return")
  expect(view.row("Show more")).toContain("›")
  expect(view.queries).toHaveLength(queries)

  view.answerWith(() => newerView("r3", 50_000))
  await view.key("r")
  texts.get("r2@0")?.resolve({ text: numbered("second"), next: null })
  await view.settle()
  expect(view.frame(), "a text of an older request is dropped").not.toContain("second line")
  expect(view.frame()).toContain("old line")
  texts.get("r3@0")?.resolve({ text: numbered("third"), next: null })
  await view.settle()
  expect(view.frame()).toContain("third line")
  expect(view.frame()).not.toContain("old line")
  expect(view.frame()).not.toContain("Updating...")
  expect(view.list().getChildren().every((node) => nodes.includes(node)), "the text changes in its own node").toBe(true)
})

it("takes the old text away when the text of the newer request cannot be read, and offers another try", async () => {
  let fail = true
  const view = await openView({ text: (_part, _offset, requestId) => {
    if (requestId === "r2" && fail) throw new Error("The record is gone.")
    return { text: `text of ${requestId}`, next: null }
  } })
  await view.key("return", "down", "return")
  expect(view.frame()).toContain("text of r1")
  view.answerWith(() => newerView("r2", 40_000))
  await view.key("r")
  expect(view.words()).toContain("Could not read the text: The record is gone.")
  expect(view.frame()).not.toContain("text of r1")
  fail = false
  await view.key("down", "return")
  expect(view.frame()).toContain("text of r2")
})

it("reads nothing again on a new connection, because only the person asks for a newer request", async () => {
  const view = await openView()
  await view.key("return", "down", "return")
  const [before, queries] = [view.lines(), view.queries.length]
  view.answerWith(() => newerView("r2", 40_000))
  view.lanes.open()
  await view.settle()
  expect(view.queries).toHaveLength(queries)
  expect(view.lines()).toEqual(before)
})

it("says that nothing was sent yet, and offers the first request once it left", async () => {
  const view = await openView({ view: { reading: 0, resetSince: false, request: null, own: [] } })
  view.setHeader(0)
  await view.settle()
  expect(view.words()).toContain(CONTEXT_NOTES.nothingSent)
  expect(view.lines().filter((line) => /[│╭╰]/.test(line)).length, "a small frame for one sentence").toBeLessThan(12)
  expect(view.words()).not.toContain(CONTEXT_NOTES.estimates)
  expect(view.words()).not.toContain(CONTEXT_NOTES.moved)
  view.setHeader(23_457)
  view.answerWith(() => VIEW)
  await view.settle()
  await view.key("r")
  expect(view.words()).toContain("gpt-5.5 · ")
})

it("says that the context was reset and that a rebuilt text is not exact", async () => {
  const view = await openView({ view: { ...VIEW, resetSince: true, request: { ...REQUEST, exact: false } } })
  expect(view.words()).toContain(CONTEXT_NOTES.reset)
  expect(view.words()).toContain(CONTEXT_NOTES.inexact)
})

it("opens a request that Flywheel sent by itself with its own model, time, and parts", async () => {
  const view = await openView()
  await view.press("Title · ")
  expect(view.queries.at(-1)).toEqual({ type: "context.request", sessionId: "chat", requestId: "t1" })
  expect(view.words()).toContain("gpt-6-mini · Dec 24, 09:04 · 300 tokens")
  await view.key("down", "return", "down", "return")
  expect(view.queries.at(-1)).toMatchObject({ type: "context.text", requestId: "t1", part: "message:0" })
})

it("offers another try after a failed read, for the view and for a text", async () => {
  let fail = true
  const view = await openView({ text: () => { if (fail) throw new Error("The connection closed."); return { text: "the text", next: null } } })
  await view.press(CONTEXT_GROUP_TITLES.tools)
  await view.key("down", "return")
  expect(view.words()).toContain("Could not read the text: The connection closed.")
  expect(view.span("Could not read the text")?.fg).toEqual(theme.error)
  fail = false
  await view.key("down", "return")
  expect(view.frame()).toContain("the text")

  view.answerWith(() => { throw new Error("The project is closed.") })
  await view.key("r")
  expect(view.words()).toContain("Not updated: The project is closed. · r retry")
  expect(view.frame(), "the earlier reading stays").toContain("the text")
  view.answerWith(() => VIEW)
  await view.key("r")
  expect(view.words()).not.toContain("The project is closed.")
})

it.each([
  { what: "the text", row: "▾ bash", open: ["down", "return", "down", "return"], content: "text of the part" },
  { what: "the request", row: "▾ Title", open: ["down", "down", "down", "down", "return"], content: "gpt-6-mini" },
])("draws a late and a failed first read of $what under its row as every modal does, and reads again by key and by press", async ({ what, row, open, content }) => {
  const reads: { readonly resolve: () => void; readonly reject: (cause: Error) => void }[] = []
  const late = <Value,>(value: Value): Promise<Value> => {
    const { promise, resolve, reject } = Promise.withResolvers<Value>()
    reads.push({ resolve: () => { resolve(value) }, reject })
    return promise
  }
  const view = await openView({ text: () => late({ text: "text of the part", next: null }), own: () => late(TITLE) })
  const fail = async () => { reads.at(-1)?.reject(new Error("The record is locked.")); await view.settle() }
  await view.key(...open, "down")
  expect(view.row(`Loading ${what}...`)).toContain("›")
  await view.key("return")
  expect(view.row(row), "Enter on the line that waits leaves its row open").not.toBe("")
  expect(reads).toHaveLength(1)

  await fail()
  expect(view.words()).toContain(`Could not read ${what}: The record is locked.`)
  expect(view.span(`Could not read ${what}`)?.fg).toEqual(theme.error)
  expect(view.frame()).toContain("Retry enter")
  await view.key("up")
  expect(view.frame(), "the key is named only where it retries").not.toContain("Retry enter")
  await view.key("down", "return", "return")
  expect(reads).toHaveLength(2)
  expect(view.row(`Loading ${what}...`)).toContain("›")

  await fail()
  await view.key("up")
  await view.press("Retry")
  expect(reads).toHaveLength(3)
  expect(view.row(`Loading ${what}...`)).toContain("›")
  reads.at(-1)?.resolve()
  await view.settle()
  expect(view.words()).toContain(content)
  expect(view.words()).not.toMatch(/Loading|Could not read|Retry/)
})

it("keeps the pages that it read when the next page fails, and reads that page again", async () => {
  let fail = true
  const view = await openView({ text: (_part, offset) => {
    if (offset === 0) return { text: "first page", next: 1 }
    if (fail) throw new Error("The record is locked.")
    return { text: " last page", next: null }
  } })
  await view.key("return", "down", "return", "down", "return")
  expect(view.words()).toContain("first page")
  expect(view.words()).toContain("Could not read the rest of the text: The record is locked.")
  expect(view.frame()).toContain("Retry enter")
  fail = false
  await view.key("return")
  expect(view.words()).toContain("first page last page")
  expect(view.queries.filter(({ type }) => type === "context.text").map((query) => "offset" in query && query.offset)).toEqual([0, 1, 1])
})

it("gives the whole reason of a failed first read, and keeps the way to try again inside the frame", async () => {
  const reason = "The runtime didn't respond within 12s - it may be busy or starting up. Try again in a moment."
  const view = await openView({ width: 80, height: 24, view: () => { throw new Error(reason) } })
  const button = () => view.lines().find((line) => /Retry r/.test(line))
  expect(view.words()).toContain(`Could not read the request: ${reason}`)
  expect(view.span("Could not read the request")?.fg).toEqual(theme.error)
  expect(button()).toMatch(/Retry r .*│/)
  view.answerWith(() => VIEW)
  await view.press("Retry r")
  expect(view.words()).toContain("23,457 tokens")

  const rows = view.lines()
  view.answerWith(() => { throw new Error(reason) })
  await view.key("r")
  expect(view.lines().filter((line, index) => line !== rows[index]), "a failed refresh changes the border alone").toHaveLength(1)
  expect(view.row("Not updated: ")).toMatch(/╭.* · r retry .*╮/)
})

it("closes with its chat and on escape", async () => {
  const view = await openView()
  view.setFront("another-chat")
  await view.settle()
  expect(view.modal.stack).toHaveLength(0)
  view.open()
  await view.settle()
  await view.key("escape")
  expect(view.modal.stack).toHaveLength(0)
})

it.each([[40, 24], [80, 24]])("keeps the frame, the offer and every key on a %sx%s screen", async (width, height) => {
  const view = await openView({ width, height, view: { ...VIEW, resetSince: true } })
  await view.key("return")
  view.setHeader(1)
  await view.settle()
  const words = view.words()
  for (const shown of ["23,457 tokens", CONTEXT_NOTES.moved, "Show the latest request", "↑↓ select", "enter open/close", "pageup/pagedown text", "esc close"]) expect(words).toContain(shown)
  expect(view.frame()).toContain("╭")
  expect(view.frame()).toContain("╰")
  expect(view.row(CONTEXT_GROUP_TITLES.system)).toContain("23%")
})

it("keeps the row above open when the last page takes away the line that Enter was on", async () => {
  const last = Promise.withResolvers<ContextText>()
  const view = await openView({ text: (_part, offset) => offset === 0 ? { text: "first page", next: 1 } : last.promise })
  await view.key("return", "down", "return", "down", "return")
  expect(view.words()).toContain("first page")
  last.resolve({ text: " last page", next: null })
  await view.settle()
  await view.key("return")
  expect(view.words()).toContain("last page")
  await view.key("return")
  expect(view.words()).not.toContain("last page")
})

it.each([
  // The long text puts the row out of view, where only the key can reach its switch.
  { by: "key", text: Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n") },
  { by: "press", text: "first page" },
])("only confirms and shows the section by the first $by for its switch, after the last page takes away the highlighted line", async ({ by, text }) => {
  const last = Promise.withResolvers<ContextText>()
  const view = await openView({ height: 30, text: (_part, offset) => offset === 0 ? { text, next: 1 } : last.promise })
  await view.key("return", "down", "return", "down", "return")
  last.resolve({ text: " last page", next: null })
  await view.settle()
  expect(view.frame().includes("▾ Logging")).toBe(by === "press")
  const openSwitch = () => by === "key" ? view.key("s") : view.press("Open the switch")
  await openSwitch()
  expect(view.destinations).toEqual([])
  expect(view.row("▾ Logging")).toContain("›")
  await openSwitch()
  expect(view.destinations).toEqual([{ kind: "prompt-section", section: "logging" }])
})
