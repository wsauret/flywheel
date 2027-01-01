/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import { createSignal } from "solid-js"
import { testRender } from "../../../../helpers/tui-render.js"
import type { SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { SessionPreviewAppService } from "../../../../../src/tui/modals/session-picker/use-session-preview.js"
import type { HydratedOutputRange, OutputRangeRequest } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { session as catalogSession } from "../../hooks/_session-modal-fixtures.js"
import type { KnownProjectState } from "../../../../../src/protocol/rpc/account-feed.js"
import { feedChat, feedChatOf, feedProject } from "../../../../helpers/feed-projects.js"
import type { PickerRow, PickerSessionRow } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { scrollFrameHook } from "../../../../helpers/scroll-frame-hook.js"
import { viewerSurface } from "../../child-viewer/_child-session-viewer-fixtures.js"
import { detailView } from "../../../../helpers/runtime-views.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { accountFeed, ALPHA, BETA, chatLine, handed, terminals, waitUntil, whole } from "../../shell/terminal/_terminal-shell-fixtures.js"

const terminal = terminals()

const project = feedProject("project", [])

function pickerRow(row: SessionCatalogRow): PickerSessionRow {
  return { kind: "session", id: row.id, group: "Recent", lastActiveAt: 0, chat: feedChatOf(row), project, catalog: row }
}

function descendants(node: Renderable): Renderable[] {
  return [node, ...node.getChildren().flatMap(descendants)]
}

/** The lines of text above the frame that names the chat. */
function factLines(frame: string): string[] {
  const lines = frame.split("\n")
  return lines.slice(0, lines.findIndex((line) => line.includes("Preview"))).map((line) => line.trim()).filter(Boolean)
}

type ReadingPaneProps = Parameters<typeof import("../../../../../src/tui/modals/session-picker/session-reading-pane.js").SessionReadingPane>[0]

/** The pane of a row, with a list that reaches no chat unless `client` answers. */
async function readingPane() {
  const [{ SessionReadingPane }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-reading-pane.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  return function Pane(props: Pick<ReadingPaneProps, "row" | "width" | "height"> & Partial<Pick<ReadingPaneProps, "frontProject" | "compact" | "onFollowLink">> & {
    readonly now?: number
    readonly client?: SessionPreviewAppService
    readonly onOpen?: ReadingPaneProps["list"]["openFromPreview"]
  }) {
    const list: ReadingPaneProps["list"] = {
      previewClient: () => { const { client } = props; return client && (() => client) },
      openFromPreview: (row, open) => { props.onOpen?.(row, open) },
      onPreviewRetry: () => {},
      pickerNow: () => props.now ?? 0,
    }
    return <ThemeProvider mode="dark"><TickPoolProvider>
      <SessionReadingPane list={list} row={props.row} frontProject={props.frontProject ?? project.id} width={props.width} height={props.height} compact={props.compact ?? false}
        showThinking={false} diffColors={() => "theme"} onMessagesOf={() => {}} onFollowLink={(id, uri) => { props.onFollowLink?.(id, uri) }} />
    </TickPoolProvider></ThemeProvider>
  }
}

const answers = (blocks: readonly AnyBlock[]): SessionPreviewAppService => ({
  query: async ({ request }) => hydrateDerivedOutputRange({ ...indexOutputBlocks(blocks), consistencyToken: "v1" }, request),
  onLane: fakeLanes().onLane,
})

/** The frame of a chat's pane once its first read answered. */
async function paneFrame(row: PickerRow, client: SessionPreviewAppService): Promise<string> {
  const Pane = await readingPane()
  const rendered = await testRender(() => <Pane row={row} client={client} width={76} height={14} />, { width: 76, height: 14 })
  try {
    for (let i = 0; i < 4; i++) { await Bun.sleep(1); await rendered.flush() }
    return rendered.captureCharFrame()
  } finally {
    rendered.renderer.destroy()
  }
}

describe("SessionPreviewPane", () => {
  it("keeps the mounted preview, its open rows, and the reading place through a resize, a catalog replacement, and a break", async () => {
    const Pane = await readingPane()
    const lanes = fakeLanes()
    const selected = catalogSession({ id: "a" })
    const [row, setRow] = createSignal(pickerRow(selected))
    const [width, setWidth] = createSignal(119)
    const calls: { request: OutputRangeRequest; resolve: (range: HydratedOutputRange) => void; reject: (error: Error) => void }[] = []
    const held: AnyBlock[] = [
      { kind: "text", id: "intro", timestamp: 0, content: "earlier content" },
      { kind: "text", id: "reading", timestamp: 1, content: Array.from({ length: 100 }, (_, i) => `reading line ${i} ${"detail ".repeat(15)}`).join("\n") },
      { kind: "tool", id: "visible-tool", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "resident-tool" }, status: "completed", timestamp: 2, content: "disclosed tool output" },
      { kind: "tool", id: "second-tool", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "second command" }, status: "completed", timestamp: 2 },
      { kind: "text", id: "separator", timestamp: 3, content: "before received message" },
      { kind: "userMessage", id: "received", content: "received message body", timestamp: 4, pending: false, injected: false,
        from: { sessionId: "sender", name: "Sender", relation: "sibling" } },
      { kind: "tool", id: "lookup", name: "read", action: "file_read", presentation: { name: "Read", detail: "main.ts" }, status: "completed", timestamp: 5 },
    ]
    const range = (blocks: readonly AnyBlock[], request: OutputRangeRequest) => hydrateDerivedOutputRange({ ...indexOutputBlocks(blocks), consistencyToken: "v1" }, request)
    const client: SessionPreviewAppService = { query: ({ request }) => new Promise<HydratedOutputRange>((resolve, reject) => calls.push({ request, resolve, reject })), onLane: lanes.onLane }
    const rendered = await testRender(() => <Pane row={row()} client={client} width={width()} height={24} />, { width: 120, height: 24 })
    try {
      await rendered.renderOnce()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      const initial = calls[0]
      if (!initial) throw new Error("missing initial acquisition")
      initial.resolve(await range(held, initial.request))
      await Promise.resolve()
      await rendered.renderOnce()
      const scrollers = descendants(rendered.renderer.root).filter(node => node instanceof ScrollBoxRenderable)
      expect(scrollers).toHaveLength(1)
      const preview = scrollers[0]
      if (!preview) throw new Error("missing preview scroller")
      const update = scrollFrameHook(preview)
      const paint = async () => {
        await rendered.renderOnce()
        update(16)
        await rendered.renderOnce()
      }
      await paint()
      const openGroup = async (heading: string) => {
        const lines = rendered.captureCharFrame().split("\n")
        const y = lines.findIndex(line => line.includes(heading))
        const line = lines[y]
        if (!line) throw new Error(`Missing ${heading}\n${lines.join("\n")}`)
        await rendered.mockMouse.click(line.indexOf(heading) + 1, y)
        await paint()
      }
      const closedGroup = rendered.captureCharFrame()
      expect(closedGroup).toContain("Ran 2 commands ▸")
      expect(closedGroup).not.toContain("resident-tool")
      expect(closedGroup).not.toContain("second command")
      await openGroup("Ran 2 commands")
      const textNodes = descendants(preview).filter(node => node instanceof TextRenderable)
      const tool = textNodes.find(node => node.plainText.includes("resident-tool"))
      if (!tool) throw new Error("missing visible tool")
      const frameRows = rendered.captureCharFrame().split("\n")
      const toolLine = frameRows.findIndex(line => line.includes("resident-tool"))
      const toolText = frameRows[toolLine]
      if (toolText === undefined) throw new Error(`tool is not visible: offset=${preview.scrollTop}, content=${preview.content.height}, viewport=${preview.viewport.height}\n${rendered.captureCharFrame()}`)
      await rendered.mockMouse.click(toolText.indexOf("resident-tool") + 1, toolLine)
      await paint()
      expect(tool.plainText).toContain("▾")
      preview.scrollTo(21)
      await paint()
      const readingOffset = preview.scrollTop
      expect(readingOffset).toBeGreaterThan(0)
      for (const columns of [50, 119]) {
        setWidth(columns)
        await paint()
        const current = descendants(rendered.renderer.root)
        expect(scrollers.every(node => current.includes(node))).toBe(true)
        expect(current.includes(tool)).toBe(true)
        if (columns === 119) expect(preview.scrollTop).toBe(readingOffset)
        else expect(preview.scrollTop).toBeGreaterThan(readingOffset)
        expect(rendered.captureCharFrame()).toContain("reading line 9")
      }
      setRow(pickerRow({ ...selected, title: "updated" }))
      await paint()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      expect(calls).toHaveLength(1)
      lanes.open()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      calls[1]?.reject(new Error("recovery failed"))
      await Promise.resolve()
      await Promise.resolve()
      await paint()
      expect(descendants(rendered.renderer.root).includes(preview)).toBe(true)
      expect(rendered.captureCharFrame()).toContain("Preview · project · Not updated: recovery failed · ctrl+f retry")
      expect(rendered.captureCharFrame()).toContain("reading line 9")
      expect(preview.scrollTop).toBe(readingOffset)
      lanes.open()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      const recovery = calls[2]
      if (!recovery) throw new Error("missing recovery acquisition")
      expect(recovery.request.anchor.kind).toBe("residentSpan")
      const newer: AnyBlock[] = Array.from({ length: 100 }, (_, i) => ({ kind: "text", id: `new-${i}`, timestamp: i + 3, content: `new output ${i}` }))
      const older: AnyBlock[] = Array.from({ length: 50 }, (_, i) => ({ kind: "text", id: `older-${i}`, timestamp: i, content: `older output ${i}` }))
      recovery.resolve(await range([...older, ...held, ...newer], recovery.request))
      await Promise.resolve()
      await paint()
      expect(descendants(rendered.renderer.root).includes(tool)).toBe(true)
      expect(tool.plainText).toContain("▾")
      expect(preview.scrollTop).toBeLessThan(readingOffset)
      expect(rendered.captureCharFrame()).toContain("reading line 9")
      const rebasedOffset = preview.scrollTop - readingOffset
      preview.scrollTo(201 + rebasedOffset)
      await paint()
      expect(rendered.captureCharFrame()).toContain("resident-tool ▾")
      await openGroup("1 read, 1 tool")
      const received = descendants(preview).find(node => node instanceof TextRenderable && node.plainText.includes("Message from"))
      if (!received) throw new Error("missing received message row")
      preview.scrollTo(preview.scrollTop + received.y - preview.viewport.y)
      await paint()
      const receivedOffset = received.y - preview.viewport.y
      lanes.open()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      const receivedRecovery = calls[3]
      if (!receivedRecovery) throw new Error("missing received message recovery")
      const receivedAnchor = receivedRecovery.request.anchor
      if (receivedAnchor.kind !== "residentSpan") throw new Error("expected received message protection")
      expect(receivedAnchor.blockIds).toContain("userMessage:received")
      const tail = await range([...older, ...held, ...newer], { ...receivedRecovery.request, anchor: { kind: "tail" } })
      if (tail.kind !== "ok") throw new Error("expected tail history")
      expect(tail.blocks.some(block => block.kind === "userMessage" && block.id === "received")).toBe(false)
      receivedRecovery.resolve(await range([...older, ...held, ...newer], receivedRecovery.request))
      await Promise.resolve()
      await paint()
      expect(descendants(preview).includes(received)).toBe(true)
      expect(received.y - preview.viewport.y).toBe(receivedOffset)
      expect(rendered.captureCharFrame()).toContain("Message from")
      setRow(pickerRow(catalogSession({ id: "b" })))
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).not.toContain("reading line")
      expect(rendered.captureCharFrame()).not.toContain("disclosed tool output")
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      const other = calls[4]
      if (!other) throw new Error("missing new subject acquisition")
      other.resolve(await range(held.filter(block => block.kind === "tool" && block.id === "visible-tool"), other.request))
      await Promise.resolve()
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).not.toContain("Ran a command")
      expect(rendered.captureCharFrame()).toContain("resident-tool ▸")
      expect(descendants(rendered.renderer.root).includes(tool)).toBe(false)
    } finally {
      rendered.renderer.destroy()
    }
  })

  /** A pane whose reads wait for the test, over chats that end in a card after `lines` lines of their own. */
  async function heldPane(first: PickerRow) {
    const Pane = await readingPane()
    const lanes = fakeLanes()
    const calls: { readonly sessionId: string; readonly request: OutputRangeRequest; readonly resolve: (range: HydratedOutputRange) => void; readonly reject: (error: Error) => void }[] = []
    const client: SessionPreviewAppService = { onLane: lanes.onLane, query: ({ sessionId, request }) => new Promise((resolve, reject) => { calls.push({ sessionId, request, resolve, reject }) }) }
    const [row, setRow] = createSignal(first)
    const [reached, setReached] = createSignal<SessionPreviewAppService | undefined>(client)
    const opened: string[] = []
    const rendered = await testRender(() => <Pane row={row()} client={reached()} width={100} height={24} onOpen={({ chat }) => { opened.push(chat.id) }} />, { width: 100, height: 24 })
    const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) { await Bun.sleep(1); await rendered.flush() } }
    const press = async (label: string): Promise<void> => {
      const lines = rendered.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes(label))
      await rendered.mockMouse.click((lines[y] ?? "").indexOf(label) + 1, y)
      await settle()
    }
    await settle()
    return { lanes, calls, opened, setRow, settle, press, frame: () => rendered.captureCharFrame(),
      scroller: () => descendants(rendered.renderer.root).find((node) => node instanceof ScrollBoxRenderable),
      setReachable: (reachable: boolean) => { setReached(reachable ? client : undefined) },
      async answer(index: number, lines = 60): Promise<void> {
        const call = calls.at(index)
        if (call === undefined) throw new Error(`missing read ${index}`)
        const blocks: AnyBlock[] = [
          ...Array.from({ length: lines }, (_, i): AnyBlock => ({ kind: "text", id: `${call.sessionId}-${i}`, timestamp: i, content: `${call.sessionId} line ${i}` })),
          { kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "tool-7", status: "completed", label: "Explorer", description: "Trace", model: "model high",
            totalToolCount: 1, duration: 7_000, children: [], timestamp: 61, linkUri: "flywheel://session/child" },
        ]
        call.resolve(await hydrateDerivedOutputRange({ ...indexOutputBlocks(blocks), consistencyToken: "v1" }, call.request))
        await settle()
      },
      [Symbol.dispose]: () => { rendered.renderer.destroy() } }
  }
  const titled = (id: string) => pickerRow(catalogSession({ id, title: `Chat ${id}` }))
  /** The transcript and the heading, without the two lines that say what opens. */
  const wordsOf = (frame: string): string[] => frame.split("\n").filter((line) => !line.startsWith("╭") && !line.includes("esc to close"))

  it("keeps the chat before under its own name until the messages of the chat under the cursor arrive, and opens nothing from it", async () => {
    using t = await heldPane(titled("a"))
    await t.answer(0)
    const [scroller, before] = [t.scroller(), wordsOf(t.frame())]
    expect(t.frame()).toContain("Chat a")

    t.setRow(titled("b"))
    await t.settle()
    expect(wordsOf(t.frame())).toEqual(before)
    expect(t.frame()).toContain("Preview · project · opening Chat b")
    expect(t.frame()).toContain("│  enter to open Chat b, esc to close ")
    expect(t.scroller() === scroller).toBe(true)
    await t.press("Trace")
    expect(t.opened).toEqual([])

    // A second change drops the answer of the first.
    t.setRow(titled("c"))
    await t.settle()
    await t.answer(1)
    expect(wordsOf(t.frame())).toEqual(before)
    expect(t.frame()).toContain("opening Chat c")
    await t.answer(2)
    expect(t.calls.map(({ sessionId, request }) => [sessionId, request.anchor.kind])).toEqual([["a", "tail"], ["b", "tail"], ["c", "tail"]])
    expect(t.frame()).toContain("c line 59")
    expect(t.frame()).toContain("Chat c")
    expect(t.frame()).not.toMatch(/Chat a|a line|opening/)
    // The row still answers an earlier search than the typed one.
    t.setRow({ ...titled("c"), waits: true })
    await t.press("Trace")
    expect(t.frame()).toContain("│  esc to close ")
    expect(t.opened).toEqual([])
    t.setRow(titled("c"))
    await t.press("Trace")
    expect(t.opened).toEqual(["c"])
  })

  it("takes the chat before away when the chat under the cursor cannot be read, says why, and reads it again on Retry", async () => {
    using t = await heldPane(titled("a"))
    await t.answer(0)
    t.setRow(titled("b"))
    await t.settle()
    t.calls[1]?.reject(new Error("no tree"))
    await t.settle()
    expect(t.frame()).toContain("Could not read the messages: no tree")
    expect(t.frame()).toContain("Preview · project · unavailable")
    expect(t.frame()).toContain("Chat b")
    expect(t.frame()).not.toContain("a line")
    await t.press("Retry")
    expect(t.frame()).toContain("Loading the messages")
    await t.answer(2)
    expect(t.frame()).toContain("b line 59")
  })

  it("keeps the rows of a chat that a reread answers with the same messages", async () => {
    using t = await heldPane(titled("a"))
    await t.answer(0, 3)
    const nodes = descendants(t.scroller()!)
    t.lanes.open()
    await Bun.sleep(160)
    expect(t.calls).toHaveLength(2)
    await t.answer(1, 3)
    const after = descendants(t.scroller()!)
    expect(after.length === nodes.length && after.every((node, i) => node === nodes[i])).toBe(true)
  })

  it("keeps the facts of the row before until the first messages arrive", async () => {
    using t = await heldPane({ kind: "new", id: "new", project })
    expect(t.frame()).toContain("Starts a session in project.")
    t.setRow(titled("a"))
    await t.settle()
    expect(t.frame()).toContain("Starts a session in project.")
    expect(t.frame()).toContain("opening Chat a")
    expect(t.frame()).toContain("│  enter to open Chat a, esc to close ")
    await t.answer(0)
    expect(t.frame()).toContain("│  enter to open, esc to close ")
    expect(t.frame()).toContain("a line 59")
    expect(t.frame()).not.toContain("Starts a session")
  })

  it("keeps the messages and the reading place of a chat whose project cannot be reached, and reads again in place once it can", async () => {
    using t = await heldPane(titled("a"))
    await t.answer(0)
    const scroller = t.scroller()
    if (!(scroller instanceof ScrollBoxRenderable)) throw new TypeError("missing the messages")
    scroller.scrollTo(3)
    await t.settle()
    const before = wordsOf(t.frame())
    t.setReachable(false)
    await t.settle()
    t.lanes.open()
    await Bun.sleep(160)
    expect(t.frame()).toContain("Preview · project · out of date")
    expect(wordsOf(t.frame())).toEqual(before)
    expect(t.scroller() === scroller).toBe(true)
    expect(t.calls).toHaveLength(1)

    t.setReachable(true)
    await t.settle()
    expect(wordsOf(t.frame())).toEqual(before)
    expect(t.calls[1]?.request.anchor.kind).toBe("residentSpan")
    await t.answer(1)
    // The answer can hold other rows above and below, which only the scrollbar shows.
    const words = (lines: readonly string[]) => lines.map((line) => line.replaceAll(/[▀▄█]/g, "").trimEnd())
    expect(words(wordsOf(t.frame()))).toEqual(words(before))
    expect(t.scroller() === scroller).toBe(true)
    expect(t.frame()).not.toContain("out of date")

    // A chat that was never read has only the facts of its project.
    t.setReachable(false)
    t.setRow(titled("b"))
    await t.settle()
    expect(t.frame()).toContain("Opening this session starts project.")
    expect(t.frame()).not.toContain("a line")
    expect(t.calls).toHaveLength(2)
  })

  it("shows what the feed knows of a chat whose project a read would start, and what Enter does there, and reads nothing", async () => {
    const Pane = await readingPane()
    const lastActiveAt = new Date(2026, 11, 8, 12).getTime()
    const chat = feedChat("zone", { title: "Zone pick", lastActiveAt, question: { openedAt: lastActiveAt, line: "Which zone?" } })
    const at = (state: KnownProjectState): PickerRow[] => {
      const data = feedProject("data", [chat], { state })
      return [{ kind: "session", id: "zone", group: "Needs you", lastActiveAt, chat, project: data }, { kind: "new", id: "new", project: data }]
    }
    const [rows, setRows] = createSignal(at({ kind: "asleep" }))
    const [cursor, setCursor] = createSignal(0)
    const [now, setNow] = createSignal(lastActiveAt)
    const rendered = await testRender(() => <Pane row={rows()[cursor()]!} frontProject="a" now={now()} width={124} height={40} />, { width: 124, height: 40 })
    const pane = async () => {
      await rendered.flush()
      return factLines(rendered.captureCharFrame())
    }
    try {
      expect(await pane()).toContain("Last active now")
      setNow(lastActiveAt + 100 * 60_000)
      expect(await pane()).toEqual(["data · asleep", "/work/data", "Zone pick", "Last active 2h ago", "Opening this session starts data.", "Waits for your answer: Which zone?"])
      setNow(new Date(2026, 11, 28, 12).getTime())
      expect(await pane()).toContain("Last active Dec 8")
      setCursor(1)
      expect(await pane()).toEqual(["data · asleep", "/work/data", "Starts a session in data."])
      setRows(at({ kind: "failed", error: "The folder /work/data is gone. Restore it, or remove the project from the list with ctrl+d." }))
      expect((await pane()).join(" ")).toContain("Could not open: The folder /work/data is gone. Restore it, or remove the project from the list with ctrl+d.")
      setRows(at({ kind: "held", by: "dev" }))
      expect(await pane()).toEqual(["data · open in the dev Flywheel", "/work/data", "Nothing here can open while data is open in the dev Flywheel."])
      setRows(at({ kind: "held", by: "another-system" }))
      expect((await pane()).join(" ")).toBe("data · may be open on another system /work/data Flywheel on another system, such as a container, may have data open. Open this only to say that it has ended.")
    } finally {
      rendered.renderer.destroy()
    }
  })

  // At 80x24 the pane has 10 lines, 4 of them its frame, so only the end of the longest text is cut.
  it("names the chat and what Enter does, and starts the long text, in the short pane of an 80x24 terminal", async () => {
    const Pane = await readingPane()
    const pane = async (chat: ReturnType<typeof feedChat>, state: KnownProjectState) => {
      const row: PickerRow = { kind: "session", id: "zone", group: "Recent", lastActiveAt: 0, chat, project: feedProject("data", [chat], { state }) }
      const rendered = await testRender(() => <Pane row={row} compact frontProject="a" now={2 * 60 * 60_000} width={80} height={10} />, { width: 80, height: 10 })
      try {
        await rendered.flush()
        return factLines(rendered.captureCharFrame())
      } finally {
        rendered.renderer.destroy()
      }
    }
    const question = "Which of the zones should the import of the older parcels use when two of them overlap, and what happens to the rest?"
    const asleep = await pane(feedChat("zone", { title: "Zone pick", lastActiveAt: 0, question: { openedAt: 1, line: question } }), { kind: "asleep" })
    expect(asleep).toEqual(["data · asleep", "/work/data", "Zone pick", "Last active 2h ago", "Opening this session starts data.", expect.stringMatching(/^Waits for your answer: Which of the zones/)])
    const failed = await pane(feedChat("zone", { title: "Zone pick", lastActiveAt: 0 }), { kind: "failed", error: "The folder /work/data is gone. Restore it, or remove the project from the list with ctrl+d." })
    expect(failed).toEqual(["data · could not open", "/work/data", "Zone pick", "Last active 2h ago", "Opening this session starts data.", expect.stringMatching(/^Could not open: The folder \/work\/data is gone\./)])
  })

  it("offers the controls of a running agent, and none on a forked chat's copy of its card", async () => {
    const [{ SessionPreviewPane }, { ThemeProvider }, { TickPoolProvider }, { SubagentControlsProvider }] = await Promise.all([
      import("../../../../../src/tui/modals/session-picker/session-preview-pane.js"),
      import("../../../../../src/tui/context/theme.js"),
      import("../../../../../src/tui/context/tick-pool-context.js"),
      import("../../../../../src/tui/context/agent-cards/subagent-controls.js"),
    ])
    const child = viewerSurface("subagent").summary()!
    if (child.kind !== "subagent") throw new Error("expected a subagent row")
    const detail = detailView({ ...child, admittedActions: ["subagent.interrupt"] })
    const card: AnyBlock = {
      kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "tool-7", status: "active", label: "Explorer", description: "Trace", model: "model high",
      activity: { name: "Read", detail: "src/file.ts" }, totalToolCount: 1, duration: 7_000, children: [], timestamp: 1, linkUri: "flywheel://session/child",
    }
    const [blocks, setBlocks] = createSignal<AnyBlock[]>([card])
    const rendered = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark">
      <SubagentControlsProvider value={{
        details: { retain: () => ({ release() {} }), view: () => detail },
        client: { dispatch: () => { throw new Error("nothing was clicked") } }, report: (message) => { throw new Error(message) },
      }}>
        <SessionPreviewPane subject="chat" project={project.id} foreign={false} onFollowLink={() => { throw new Error("nothing was clicked") }} onRetry={() => { throw new Error("nothing failed") }} preview={{ kind: "ready", scope: "chat", current: true, value: { sessionId: "chat", blocks: blocks(), streamingToolText: {} } }} width={90} height={12} />
      </SubagentControlsProvider>
    </ThemeProvider></TickPoolProvider>, { width: 90, height: 12 })
    try {
      await rendered.renderOnce()
      await rendered.mockMouse.moveTo(5, rendered.captureCharFrame().split("\n").findIndex((line) => line.includes("Trace")))
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("\u00a0Interrupt\u00a0")
      setBlocks([{ ...card, status: "interrupted", copied: true }])
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("Trace")
      expect(rendered.captureCharFrame()).not.toContain("\u00a0Interrupt\u00a0")
    } finally { rendered.renderer.destroy() }
  })

  it.each([
    { name: "a subagent's card in the project in front", containerKind: "subagent", linkUri: "flywheel://session/child", frontProject: project.id },
    { name: "a workflow's card in its own project behind", containerKind: "workflow", linkUri: "flywheel://workflow/run", frontProject: "front" },
  ] as const)("opens $name once the previewed chat is in front", async ({ containerKind, linkUri, frontProject }) => {
    const Pane = await readingPane()
    const selected = catalogSession({ id: "previewed" })
    const card: AnyBlock = {
      kind: "agentGroup", containerKind, id: "child", toolUseId: "tool-7", status: "completed", label: "Explorer", description: "Trace", model: "model high",
      totalToolCount: 1, duration: 7_000, children: [], timestamp: 1, linkUri,
    }
    const steps: string[] = []
    let bringInFront: (() => void) | undefined
    const rendered = await testRender(() => <Pane row={pickerRow(selected)} client={answers([card])} frontProject={frontProject} width={110} height={24}
      onOpen={({ chat }, open) => { steps.push(chat.id); bringInFront = open }} onFollowLink={(id, uri) => { steps.push(`${id} ${uri}`) }} />, { width: 110, height: 24 })
    try {
      await rendered.renderOnce()
      for (let i = 0; i < 6; i++) await Bun.sleep(30)
      await rendered.renderOnce()
      const lines = rendered.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("Trace"))
      await rendered.mockMouse.click(lines[y]!.indexOf("Trace") + 1, y)
      expect(steps).toEqual(["previewed"])
      bringInFront?.()
      expect(steps).toEqual(["previewed", `${project.id} ${linkUri}`])
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("says why a chat cannot be read, and that a chat has no messages", async () => {
    const unavailable = { title: "Unavailable", message: "This preview cannot be read", diagnostic: "missing snapshot" }
    const window = { startBlockIndex: null, endBlockIndex: null, hasBefore: false, hasAfter: false, contentBytes: 0 }
    const refused = await paneFrame(pickerRow(catalogSession({ id: "a" })), { ...answers([]), query: async () => ({ kind: "unavailable", consistencyToken: null, anchor: { kind: "tail" }, window, unavailable }) })
    expect(refused).toContain("Preview · project · unavailable")
    expect(refused).toContain("This preview cannot be read")
    expect(await paneFrame(pickerRow(catalogSession({ id: "a" })), answers([]))).toContain("No messages to preview")
  })

  const totals = { id: "s1", kind: "chat", title: "Chat", lifecycleState: "inactive", notices: [], inputMode: { kind: "chat" }, lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/repo", totalCost: 1.25, totalBilledCost: 0.5, totalTokens: 100, contextPercent: 10, contextPromptTokens: 50, durationMs: 1_000 } as const
  it.each([
    { name: "labels incomplete price totals", catalog: { ...totals, totalsLoading: false, priceUnavailable: true }, line: "10% of window · $0.50 · ~$0.75 · price unavailable" },
    { name: "marks last known totals that are recalculated", catalog: { ...totals, totalsLoading: false, totalsUpdating: true, priceUnavailable: false }, line: "10% of window · $0.50 · ~$0.75 · totals updating" },
    { name: "leaves unknown historical statistics blank", catalog: { id: "s1", kind: "chat", title: "Chat", lifecycleState: "inactive", notices: [], inputMode: { kind: "chat" }, lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/repo", totalsLoading: true }, line: "" },
  ] satisfies readonly { readonly name: string; readonly catalog: SessionCatalogRow; readonly line: string }[])("$name", async ({ catalog, line }) => {
    const lines = (await paneFrame(pickerRow(catalog), answers([]))).split("\n")
    const title = lines.findIndex((text) => text.startsWith("│  Chat"))
    expect(lines[title + 1]?.slice(1, -1).trim()).toBe(line)
  })

  it("states what the feed knows of a chat that a client reads without its catalog", async () => {
    const { catalog: _connected, ...row } = pickerRow(catalogSession({ id: "a", title: "Chat" }))
    const usage = { totalCost: 1.25, totalBilledCost: 0.5, priceUnavailable: false, totalTokens: 75_600, contextPercent: 89, durationMs: 1_000 }
    const other = { ...row, project: feedProject("project", [], { state: { kind: "open" } }) }
    expect(await paneFrame({ ...other, chat: { ...row.chat, usage } }, answers([]))).toContain("│  89% of window · $0.50 · ~$0.75 ")
    expect(await paneFrame(other, answers([]))).not.toContain("% of window")
  })

  // The pane beside the list of a 100-column terminal, the one above it in an 80-column terminal, and a very narrow one.
  it.each([
    { width: 50, height: 28, compact: false, lines: ["Chat", "89% of window · $12.34 · ~$30.00", "totals updating", "enter to open, esc to close"] },
    { width: 80, height: 10, compact: true, lines: ["Chat", "89% of window · $12.34 · ~$30.00 · totals updating", "enter to open, esc to close"] },
    { width: 110, height: 10, compact: true, lines: ["Chat", "enter to open, esc to close · 89% of window · $12.34 · ~$30.00 · totals updating"] },
    { width: 30, height: 20, compact: true, lines: ["Chat", "89% of window · $12.34", "~$30.00", "totals updating", "enter to open", "esc to close"] },
  ])("shows every reading and key whole in a frame $width columns wide, and the newest output above it", async ({ width, height, compact, lines }) => {
    const Pane = await readingPane()
    const row = pickerRow({ ...totals, totalsLoading: false, totalsUpdating: true, priceUnavailable: false, durationMs: 4_000_000, totalCost: 42.34, totalBilledCost: 12.34, totalTokens: 75_600, contextPercent: 89 })
    const client = answers(Array.from({ length: 40 }, (_, i): AnyBlock => ({ kind: "text", id: `t${i}`, timestamp: i, content: `line ${i}` })))
    const rendered = await testRender(() => <Pane row={row} client={client} compact={compact} width={width} height={height} />, { width, height })
    try {
      for (let i = 0; i < 6; i++) { await Bun.sleep(1); await rendered.flush() }
      const screen = rendered.captureCharFrame().split("\n").slice(0, height)
      const top = screen.findIndex((text) => text.startsWith("╭"))
      const bottom = screen.findIndex((text) => text.startsWith("╰"))
      expect(screen.slice(top + 1, bottom).map((text) => text.slice(1, -1).trim())).toEqual([...lines])
      // Beside the list the frame leaves the line blank that a message box leaves.
      expect(bottom).toBe(height - (compact ? 1 : 2))
      expect(screen.slice(0, top).findLast((text) => text.trim() !== "")).toContain("line 39")
      const keys = rendered.captureSpans().lines[bottom - 1]?.spans.find(({ text }) => text.includes("esc to close"))
      const readings = rendered.captureSpans().lines.flatMap(({ spans }) => spans).find(({ text }) => text.includes("89% of window"))
      expect(keys && readings && !keys.fg.equals(readings.fg)).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }
  })

  it.each([[44, 24], [44, 30], [80, 30]])("keeps the preview below a short list at %ix%i as a search narrows it", async (width, height) => {
    const fed = accountFeed()
    const t = await terminal(({ alpha }) => {
      alpha.queries.outputRange = ({ request }) => hydrateDerivedOutputRange({
        ...indexOutputBlocks([{ kind: "text", id: "latest", timestamp: 1, content: "Latest message" }]), consistencyToken: "v1",
      }, request)
    }, handed, fed.feed)
    t.resize(width, height)
    fed.send(
      ...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { title: "Alpha chat" })),
      ...whole(BETA, { state: { kind: "open" }, attended: true }, chatLine(BETA, "same", { title: "Beta chat" })),
      { kind: "ready" },
    )
    await t.settle()
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Preview · alpha")
    await waitUntil(t, "Latest message")
    const line = () => t.screen().split("\n").findIndex(text => text.includes("Latest message"))
    const before = line()
    expect(before).toBeGreaterThan(0)
    await t.mockInput.typeText("a")
    await t.settle()
    expect(t.screen()).not.toContain("Beta chat")
    expect(line()).toBe(before)
    if (width === 80) {
      t.resize(80, 14)
      await t.settle()
      expect(t.screen()).not.toContain("Preview ·")
      expect(t.screen().split("\n").slice(11).join("\n")).toContain("esc close")
      t.resize(width, height)
      await t.settle()
      expect(line()).toBe(before)
    }
  })

  it("stands where the chat stands that Enter opens, so no text moves when it takes the place", async () => {
    const fed = accountFeed()
    const lines: AnyBlock[] = Array.from({ length: 90 }, (_, i) => ({ kind: "text", id: `t${i}`, timestamp: i, content: `Fixed line ${i}` }))
    const range = (request: OutputRangeRequest) => hydrateDerivedOutputRange({ ...indexOutputBlocks(lines), consistencyToken: "v1" }, request)
    const t = await terminal(({ beta }) => {
      beta.setSessions([catalogRow("same", "Beta chat"), catalogRow("other", "Beta chat without a tab")])
      beta.queries.outputRange = ({ request }) => range(request)
      beta.queries.outputWindow = async ({ request }) => ({ range: await range(request.range), totalBlocks: lines.length, visibleMessageCount: lines.length, snapshotPosition: 0 })
    }, { ...handed, places: handed.places.map((place) => ({ ...place, drafts: {} })) }, fed.feed)
    fed.send(
      ...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { title: "Alpha chat", lastActiveAt: 9 })),
      ...whole(BETA, { state: { kind: "open" }, attended: true, lastUsedAt: 5 }, chatLine(BETA, "same", { title: "Beta chat", lastActiveAt: 7 }), chatLine(BETA, "other", { title: "Beta chat without a tab", lastActiveAt: 6 })),
      { kind: "ready" },
    )
    await t.settle()
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Search")
    for (let step = 0; step < 3; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "Fixed line 89")
    /** Where the newest line stands, and the lines of the frame under it. */
    const places = () => {
      const screen = t.screen().split("\n")
      const row = screen.findIndex((line) => line.includes("Fixed line 89"))
      return { column: screen[row]?.indexOf("Fixed line 89"), row, top: screen.findIndex((line) => line.startsWith("╭")), bottom: screen.findIndex((line) => line.startsWith("╰")) }
    }
    await waitUntil(t, "Preview · beta")
    const previewed = places()
    const seen: ReturnType<typeof places>[] = []
    t.renderer.on("frame", () => { seen.push(places()) })
    t.mockInput.pressEnter()
    for (let round = 0; round < 40; round++) await t.settle()
    expect(t.screen()).not.toContain("Preview · beta")
    expect(t.screen()).not.toContain("Search")
    expect(seen.length).toBeGreaterThan(0)
    for (const place of seen) expect(place).toEqual(previewed)
  })

  // A table and a code block get their height after the first frame.
  it.each([
    { ending: "a table", last: "last cell", content: ["| Page | Before |", "| --- | --- |", ...Array.from({ length: 12 }, (_, i) => `| page ${i} | ${i} jumps |`), "| last cell | 0 |"].join("\n") },
    { ending: "code", last: "const last = 1", content: ["```ts", ...Array.from({ length: 30 }, (_, i) => `const line${i} = ${i}`), "const last = 1", "```"].join("\n") },
  ])("shows a long chat that ends with $ending at its newest output", async ({ content, last }) => {
    const blocks: AnyBlock[] = [
      ...Array.from({ length: 40 }, (_, i): AnyBlock => ({ kind: "text", id: `t${i}`, timestamp: i, content: `Paragraph ${i} ${"with words ".repeat(20)}` })),
      { kind: "text", id: "end", timestamp: 41, content },
    ]
    expect(await paneFrame(pickerRow(catalogSession({ id: "a" })), answers(blocks))).toContain(last)
  })
})
