/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, it } from "bun:test"
import { useKeyboard } from "@opentui/solid"
import { createSignal } from "solid-js"
import type { HeaderRow } from "../../../../src/protocol/client/session/header/header-composition.js"
import type { ModuleRowAction } from "../../../../src/protocol/protocol-module.js"
import { MODULE_IDS, type ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { readingChunks } from "../../../../src/tui/components/chrome/reading-text.js"
import { ModalProvider, OverlayHost, useModal } from "../../../../src/tui/components/modal/modal.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import { ToastProvider } from "../../../../src/tui/context/toast.js"
import type { TerminalTab } from "../../../../src/tui/hooks/create-tabs.js"
import type { HeaderDisplay } from "../../../../src/tui/hooks/state/create-header-display.js"
import { createShellState, ShellStateProvider } from "../../../../src/tui/hooks/state/shell-state.js"
import { createHeaderEditor } from "../../../../src/tui/hooks/overlays/modals/header-editor.js"
import { ShellHeader, ShellReadings } from "../../../../src/tui/shell/shell-header.js"
import { chat, onePlace, placed } from "../../../helpers/terminal-places.js"
import { clickControl, testRender } from "../../../helpers/tui-render.js"
import { chatRow, countedClient, headerDisplay, headerSettings, readyBudget } from "../header-fixtures.js"

const theme = resolveTheme(flywheelTheme, "dark")
const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

const CHECKS = "https://github.com/acme/repo/pull/5401/checks"
/** Readings that a module contributes, as its selectors would answer them. */
const pullRequest: HeaderRow = { id: "pull-request", label: "Pull request", parts: [{ text: "#5401" }, { text: "✓", tone: "success" }], words: "#5401 approved", action: { kind: "link", url: "https://github.com/acme/repo/pull/5401" } }
const failedChecks: HeaderRow = { id: "ci", label: "CI", parts: [{ text: "ci" }, { text: "✗", tone: "error" }], words: "failed", action: { kind: "link", url: CHECKS } }

const popup = (lines: readonly string[]) => lines.slice(3).map((line) => (/│(.*)│/.exec(line)?.[1] ?? "").trim()).filter(Boolean)

async function renderHeader(options: {
  readonly width?: number
  readonly height?: number
  readonly chats?: number
  readonly choice?: readonly string[]
  readonly tabs?: number
  /** Drawn in place of the composed readings, for readings of other modules. */
  readonly drawn?: readonly HeaderRow[]
  /** The chat in front is new, so it has no usage to read. */
  readonly newChat?: boolean
  readonly projectRoot?: string
  /** The enabled modules that the runtime published. */
  readonly modules?: readonly ModuleId[]
} = {}) {
  const width = options.width ?? 100
  const chats = options.chats ?? 4
  const [front, setFront] = createSignal("chat-1")
  const [elapsed, setElapsed] = createSignal(189_000)
  const [budget, setBudget] = createSignal(readyBudget({ cost: 0.97, billedCost: 0.74, averageGenerationTokensPerSecond: 101 }))
  const tabs = (): readonly TerminalTab[] => Array.from({ length: chats }, (_, index) => ({ ...placed(chat(`chat-${index + 1}`)), id: `chat-${index + 1}`, title: `Chat ${index + 1}`, isForeground: front() === `chat-${index + 1}`, isBusy: false }))
  const saved = headerSettings({ choice: options.choice, tabs: options.tabs })
  const activated: ModuleRowAction[] = []
  const links: string[] = []
  const reorders: (readonly [id: string, beforeId: string | null])[] = []
  let compactions = 0
  let newChats = 0
  let openEditor = () => {}
  let openEditorOverSettings = () => {}
  let openChat = (_id: string) => {}
  let header: HeaderDisplay | undefined

  function Harness() {
    const modal = useModal()
    useKeyboard((event) => modal.input(event))
    const { client } = countedClient()
    const shell = createShellState({
      appService: client, runtimeConfig: { view: () => undefined, settlePublication: async () => false },
      now: () => 0, projectRoot: "/project", place: onePlace().place, showToast: () => {},
    })
    openChat = shell.signals.setForegroundId
    const display = headerDisplay({
      columns: () => width - 2, openTabs: () => chats, settings: saved.settings,
      signals: { moduleSelection: () => options.modules && { moduleIds: options.modules }, ...options.newChat === true
        ? { budgetView: () => undefined, foregroundSummary: () => chatRow({ title: "New session" }) }
        : { elapsed, foregroundId: front, budgetView: (id) => id === "chat-1" ? budget() : { ...budget(), contextPromptTokens: 162_000 } } },
    })
    const shown = options.drawn === undefined ? display : { ...display, drawn: () => options.drawn ?? [] }
    header = shown
    const open = createHeaderEditor({ modal, header: shown, projectRoot: () => options.projectRoot ?? "/project" })
    openEditor = () => open({})
    openEditorOverSettings = () => {
      modal.replace(() => <text>Settings under the editor</text>)
      open({ push: modal.push })
    }
    return <ShellStateProvider value={shell}><box width={width} flexDirection="column">
      <ShellHeader tabs={tabs} tabsColumns={() => shown.layout().tabsColumns} onActivate={(id) => { setFront(id); openChat(id) }} onNewTab={() => { newChats += 1 }} onReorder={(id, beforeId) => { reorders.push([id, beforeId]) }}>
        <ShellReadings header={shown} chat={{ compactConversation: async () => { compactions += 1; return true } }}
          activate={(action) => { activated.push(action) }} openLink={(url) => { links.push(url) }} onOpenAgents={() => {}} />
      </ShellHeader>
    </box></ShellStateProvider>
  }
  const result = await testRender(() => <ToastProvider><ThemeProvider mode="dark"><TickPoolProvider>
    <ModalProvider><Harness /><OverlayHost clipboard={{ copy: async () => "clipboard", readImage: async () => null }} /></ModalProvider>
  </TickPoolProvider></ThemeProvider></ToastProvider>, { width, height: options.height ?? 28, kittyKeyboard: true })
  renders.push(result)
  await result.flush()
  const lines = () => result.captureCharFrame().split("\n")
  const mouse = result.mockMouse
  const key = async (...names: Parameters<typeof result.mockInput.pressKey>[0][]) => {
    for (const name of names) { result.mockInput.pressKey(name); await result.flush() }
  }
  return {
    result, lines, saved, activated, links, reorders, key, setElapsed, setBudget, front, setFront,
    compactions: () => compactions,
    newChats: () => newChats,
    header: () => { if (header === undefined) throw new Error("the header is not mounted"); return header },
    text: () => lines()[1] ?? "",
    /** The readings, which follow the control that starts a chat. */
    readings: () => (lines()[1] ?? "").split("+").at(-1)?.trim(),
    openEditor: async () => { openEditor(); await result.flush() },
    openEditorOverSettings: async () => { openEditorOverSettings(); await result.flush() },
    /** The readings that the open editor lists as shown, in its order. */
    listed: () => popup(lines()).flatMap((row) => /\[x\] (.*?) {2}/.exec(row)?.[1] ?? []),
    openChat: async (id: string) => { openChat(id); await result.flush() },
    /** The text rows of the open popup. */
    popup: () => popup(lines()),
    async click(x: number, y = 1) { await mouse.pressDown(x, y); await mouse.release(x, y); await result.flush() },
    async drag(from: number, ...to: number[]) {
      await mouse.pressDown(from, 1)
      for (const x of to) { await mouse.moveTo(x, 1); await result.flush() }
    },
    async drop(x: number) { await mouse.release(x, 1); await result.flush() },
    backgroundAt(x: number, y: number) {
      let column = 0
      return result.captureSpans().lines[y]?.spans.find((span) => (column += span.width) > x)?.bg
    },
    colorOf(text: string) { return result.captureSpans().lines[1]?.spans.find((span) => span.text.trim() === text)?.fg },
  }
}

describe("the terminal header", () => {
  it("draws the tabs and the default readings to the right edge", async () => {
    const view = await renderHeader({ width: 120 })
    expect(view.text()).toMatch(/Chat 1 +Chat 2 +‹ › {2}\+ +project · 24% ctx · \$0\.74 · ~\$0\.23 · 3m 09s · 101 tok\/s {2}$/)
    expect(view.lines()[2]).toHaveLength(120)
  })

  it("leaves the whole row to the tabs when no reading fits", async () => {
    const view = await renderHeader({ width: 90, tabs: 4 })
    expect(view.text()).toMatch(/Chat 4 +\+ +$/)
    expect(view.lines()[2]).toMatch(/─ $/)
  })

  it("colors only the marks, and puts a terminal link on a reading that opens a page", async () => {
    const view = await renderHeader({ drawn: [pullRequest, failedChecks] })
    expect(view.readings()).toBe("#5401 ✓ · ci ✗")
    expect(view.colorOf("✓")?.equals(theme.success)).toBe(true)
    expect(view.colorOf("✗")?.equals(theme.error)).toBe(true)
    for (const text of ["#5401", "ci"]) expect(view.colorOf(text)?.equals(theme.text)).toBe(true)
    expect(readingChunks(failedChecks, theme).map(({ link }) => link?.url)).toEqual([CHECKS, CHECKS])
    await view.click(view.text().indexOf("ci"))
    expect(view.links).toEqual([CHECKS])
  })

  it("takes a press on every cell of a block in both rows above the rule, and highlights its text row", async () => {
    const view = await renderHeader({ choice: ["context", "money-spent", "time"] })
    const start = view.text().indexOf("$0.74")
    // The dot and the padding before the text, and the padding behind it.
    const cells = Array.from({ length: "· $0.74 ".length }, (_, index) => start - 2 + index)
    for (const y of [0, 1]) for (const x of cells) await view.click(x, y)
    expect(view.activated).toHaveLength(cells.length * 2)
    expect(new Set(view.activated.map(({ kind }) => kind))).toEqual(new Set(["command"]))

    await view.click(start, 2)
    await view.result.mockMouse.moveTo(start, 0)
    await view.result.flush()
    expect([0, 1].map((y) => view.backgroundAt(start, y)?.equals(theme.backgroundRaised)), "only the text row").toEqual([false, true])
    expect(view.activated).toHaveLength(cells.length * 2)

    const time = view.text().indexOf("3m 09s")
    await view.click(time)
    await view.result.mockMouse.moveTo(time, 1)
    await view.result.flush()
    expect(view.activated).toHaveLength(cells.length * 2)
    expect(view.backgroundAt(time, 1)?.equals(theme.backgroundRaised)).toBe(false)
  })

  it("acts on release, and not when the press leaves the header", async () => {
    const view = await renderHeader({ choice: ["money-spent"] })
    const x = view.text().indexOf("$0.74")
    await view.result.mockMouse.pressDown(x, 1)
    expect(view.activated).toEqual([])
    await view.result.mockMouse.moveTo(x, 8)
    await view.result.mockMouse.release(x, 8)
    expect(view.activated).toEqual([])
    await view.click(x)
    expect(view.activated).toHaveLength(1)
  })

  it("opens the context explanation under the header without compacting", async () => {
    const view = await renderHeader({ choice: ["context"] })
    await clickControl(view.result, view.text().indexOf("24% ctx"), 1)
    expect(view.lines()[3]).toContain("╭")
    expect(view.text()).toContain("24% ctx")
    expect(view.result.captureCharFrame()).toContain("64,800 tokens used.")
    expect(view.compactions()).toBe(0)
    await view.key("ESCAPE")
    expect(view.result.captureCharFrame()).not.toContain("Compact now")
    await view.click(view.text().indexOf("24% ctx"))
    await view.key("RETURN")
    expect(view.compactions()).toBe(1)
    expect(view.result.captureCharFrame()).not.toContain("Compact now")
    await view.click(view.text().indexOf("24% ctx"))
    const row = view.lines().findIndex((line) => line.includes("Compact now"))
    await view.click((view.lines()[row] ?? "").indexOf("Compact now"), row)
    expect(view.compactions()).toBe(2)
  })

  it("offers what the chat sends from the context explanation, by key and by press, only while a module has it", async () => {
    const view = await renderHeader({ choice: ["context"], modules: MODULE_IDS })
    const open = async () => { await view.click(view.text().indexOf("24% ctx")) }
    await open()
    await view.key("s")
    expect(view.activated).toEqual([{ kind: "command", id: "context" }])
    expect(view.popup()).toEqual([])
    await open()
    const row = view.lines().findIndex((line) => line.includes("Show what is sent"))
    expect(view.lines()[row], "the two actions stand side by side").toMatch(/Compact now enter {2,}Show what is sent s/)
    await view.click((view.lines()[row] ?? "").indexOf("Show what is sent"), row)
    expect(view.activated).toHaveLength(2)
    expect(view.compactions()).toBe(0)

    const off = await renderHeader({ choice: ["context"], modules: [] })
    await off.click(off.text().indexOf("24% ctx"))
    expect(off.popup().join("\n")).toContain("Compact now")
    expect(off.popup().join("\n")).not.toContain("Show what is sent")
    await off.key("s")
    expect(off.activated).toEqual([])
  })

  it("opens the amounts behind total value under the header, and they follow the usage", async () => {
    const view = await renderHeader({ choice: ["total-value"] })
    await view.click(view.text().indexOf("~$0.97"))
    expect(view.lines()[3]?.indexOf("╮"), "the popup moves left to stay on screen").toBe(98)
    expect(view.popup()).toEqual([
      expect.stringMatching(/^Total value +x$/), "Money spent          $0.74", "Subscription value  ~$0.23",
      "Subscription value is what that usage would cost", "at API prices.",
    ])
    view.setBudget(readyBudget({ cost: 12.5, billedCost: 12.5, priceUnavailable: true }))
    await view.result.flush()
    expect(view.popup().slice(1)).toEqual([
      "Money spent         $12.50", "Subscription value  ~$0.00",
      "Subscription value is what that usage would cost", "at API prices.",
      "Some usage has no known price, so the real total", "can be higher.",
    ])
    await view.key("RETURN")
    expect(view.popup()).not.toEqual([])
    expect(view.compactions()).toBe(0)
    await view.key("ESCAPE")
    expect(view.popup()).toEqual([])
    expect(view.activated).toEqual([])
  })

  it.each([["context", "24% ctx"], ["total-value", "~$0.97"]])("closes the %s popup with the chat that it explains, on x, and on a press outside", async (id, reading) => {
    const view = await renderHeader({ choice: [id] })
    const open = async () => { await view.click(view.text().indexOf(reading)); expect(view.popup()).not.toEqual([]) }
    await open()
    await view.openChat("another-chat")
    expect(view.popup()).toEqual([])
    await open()
    const title = view.lines().findIndex((line) => / x +│/.test(line))
    await view.click((view.lines()[title] ?? "").lastIndexOf("x"), title)
    expect(view.popup()).toEqual([])
    await open()
    await view.click(2, 26)
    expect(view.popup()).toEqual([])
    await open()
    await view.click(view.text().indexOf("Chat 2"))
    expect(view.popup()).toEqual([])
    expect(view.front(), "the press only closes the popup").toBe("chat-1")
  })

  it("closes the total value popup when its amounts are no longer known", async () => {
    const view = await renderHeader({ choice: ["total-value"] })
    await view.click(view.text().indexOf("~$0.97"))
    expect(view.popup()).not.toEqual([])
    view.setBudget(readyBudget())
    await view.result.flush()
    expect(view.popup()).toEqual([])
  })

  it("keeps the whole total value popup in a narrow terminal", async () => {
    const view = await renderHeader({ width: 30, tabs: 0, choice: ["total-value"] })
    await view.click(view.text().indexOf("~$0.97"))
    const frame = view.lines()[3] ?? ""
    expect([frame.indexOf("╭"), frame.indexOf("╮")]).toEqual([1, 28])
    expect(view.popup().join(" ").replace(/ {2,}/g, " ")).toBe("Total value x Money spent $0.74 Subscription ~$0.23 value Subscription value is what that usage would cost at API prices.")
  })
})

describe("dragging a reading", () => {
  it("shows the new order while it moves and saves it once on release", async () => {
    const view = await renderHeader()
    const from = view.text().indexOf("101 tok/s")
    await view.drag(from, from - 10, from - 45)
    expect(view.readings()).toStartWith("101 tok/s · project · 24% ctx · $0.74")
    expect(view.colorOf("101 tok/s")?.equals(theme.primary)).toBe(true)
    expect(view.saved.writes).toEqual([])
    await view.drop(from - 45)
    expect(view.saved.writes).toEqual([{ kind: "move", id: "token-speed", before: "project" }])
    expect(view.readings()).toStartWith("101 tok/s · project · 24% ctx · $0.74")
    expect(view.colorOf("101 tok/s")?.equals(theme.text)).toBe(true)
    expect(view.activated).toEqual([])
  })

  it("moves a reading to the front also from a press on its dot, which the first reading does not have", async () => {
    const view = await renderHeader()
    const from = view.text().indexOf("· 101 tok/s")
    await view.drag(from, from - 45, from - 47)
    await view.drop(from - 47)
    expect(view.saved.writes).toEqual([{ kind: "move", id: "token-speed", before: "project" }])
  })

  it("saves nothing and runs nothing when it returns to its place", async () => {
    const view = await renderHeader()
    const from = view.text().indexOf("101 tok/s")
    await view.drag(from, from - 45, from)
    await view.drop(from)
    expect(view.saved.writes).toEqual([])
    expect(view.activated).toEqual([])
    expect(view.text()).toContain("3m 09s · 101 tok/s")
  })

  it("keeps the drag while the clock ticks", async () => {
    const view = await renderHeader()
    const from = view.text().indexOf("101 tok/s")
    await view.drag(from, from - 45)
    view.setElapsed(190_000)
    await view.result.flush()
    expect(view.readings()).toBe("101 tok/s · project · 24% ctx · $0.74 · ~$0.23 · 3m 10s")
    await view.drop(from - 45)
    expect(view.saved.writes).toHaveLength(1)
  })

  it("starts nothing from a press on a reading that left since the last frame", async () => {
    const project: HeaderRow = { id: "project", label: "Project", parts: [{ text: "project" }], words: "project" }
    const [drawn, setDrawn] = createSignal<readonly HeaderRow[]>([project, pullRequest])
    const view = await renderHeader({ get drawn() { return drawn() } })
    const mouse = view.result.mockMouse
    for (const target of ["#5401", "project"]) {
      setDrawn([project, pullRequest])
      await view.result.flush()
      const from = view.text().indexOf("#5401")
      // The removed cell takes no more events after the press, so the drag ends over the reading that stays.
      const to = view.text().lastIndexOf(target)
      expect(from).toBeGreaterThan(0)
      setDrawn([project])
      // The screen still shows the reading, because no frame has drawn its removal.
      expect(view.text().indexOf("#5401")).toBe(from)
      await mouse.pressDown(from, 1)
      if (to !== from) await mouse.moveTo(to, 1)
      await mouse.release(to, 1)
      await view.result.flush()
      expect(view.text()).not.toContain("#5401")
    }
    expect(view.saved.writes).toEqual([])
    expect(view.activated).toEqual([])
    expect(view.links).toEqual([])
  })
})

describe("the switcher", () => {
  it("takes the tabs' place and moves to the next and the previous chat", async () => {
    const view = await renderHeader({ width: 70, tabs: 0 })
    expect(view.text()).toMatch(/^ +‹ 1\/4 › {2}\+ +project · 24% ctx/)
    await view.click(view.text().indexOf("›"))
    expect(view.front()).toBe("chat-2")
    expect(view.text()).toContain("‹ 2/4 ›")
    await view.click(view.text().indexOf("‹"))
    await view.click(view.text().indexOf("‹"))
    expect(view.text()).toContain("‹ 4/4 ›")
  })
})

describe("the header editor", () => {
  it("lists what shows and what does not, in words, under the header", async () => {
    const view = await renderHeader({ width: 80, choice: ["context", "time", "branch", "token-speed"], tabs: 2 })
    await view.openEditor()
    expect(view.lines()[3]).toContain("╭")
    expect(view.text()).toContain("24% ctx")
    const rows = popup(view.lines()).map((row) => row.replace(/ {2,}/g, "  "))
    expect(rows.slice(0, 7)).toEqual([
      `${KERNEL_COMMAND_NAMES.header} · project  x`,
      "Shown, left to right",
      "› [x] Context  24%",
      "[x] Time  3m 09s",
      "[x] Branch  pd-704",
      "[x] Token speed  no room at this width",
      "Not shown",
    ])
    expect(rows.find((row) => row.includes("Money spent"))).toBe("[ ] Money spent  $0.74")
    expect(rows.find((row) => row.includes("Tabs always shown"))).toBe("Tabs always shown  ‹ 2 ›")
    expect(rows).toContain("Reset to default")
    expect(rows.at(-1)).toBe("space add/remove · ←→ move · ↑↓ select · esc close")
  })

  it("adds, moves, removes, sets the tabs, and resets by keys, and the header follows each change", async () => {
    const view = await renderHeader({ width: 120, choice: ["context", "time"] })
    await view.openEditor()
    await view.key(" ")
    expect(view.text()).not.toContain("ctx")
    expect(view.saved.saved()?.choice).toEqual(["time"])
    // The selection stays with the reading, so the same key adds it back at the end.
    await view.key(" ")
    expect(view.readings()).toBe("3m 09s · 24% ctx")
    await view.key("ARROW_LEFT")
    expect(view.readings()).toBe("24% ctx · 3m 09s")
    await view.key("ARROW_LEFT")
    expect(view.saved.writes).toHaveLength(3)
    await view.key("ARROW_UP", "ARROW_UP")
    expect(popup(view.lines()).at(-1)).toContain("←→ fewer or more tabs")
    await view.key("ARROW_RIGHT", "ARROW_RIGHT", "ARROW_LEFT")
    expect(view.saved.saved()?.tabs).toBe(2)
    await view.key("ARROW_DOWN", " ")
    expect(view.saved.saved()).toEqual({ choice: ["project", "context", "money-spent", "subscription-value", "time", "token-speed"], tabs: 1 })
    await view.key("ESCAPE")
    expect(view.lines()[3]?.trim()).toBe("")
  })

  it("previews every chosen reading of a new chat, dimmed, only while it is open", async () => {
    const view = await renderHeader({ width: 120, newChat: true })
    const blank = view.text()
    expect(blank).not.toMatch(/ctx|\$|00s|tok\/s/)
    await view.openEditor()
    expect(view.readings()).toBe("project · 0% ctx · $0.00 · ~$0.00 · 00s · … tok/s")
    for (const text of ["0% ctx", "$0.00", "… tok/s"]) expect(view.colorOf(text)?.equals(theme.textMuted)).toBe(true)
    expect(popup(view.lines()).find((row) => row.includes("Money spent"))).toContain("nothing spent yet")
    await view.key(" ")
    expect(view.readings()).toBe("0% ctx · $0.00 · ~$0.00 · 00s · … tok/s")
    await view.key(" ")
    expect(view.readings()).toBe("0% ctx · $0.00 · ~$0.00 · 00s · … tok/s · project")
    // The header command while the editor is open puts a new editor in its place.
    await view.openEditor()
    expect(view.text()).toContain("… tok/s · project")
    await view.key("ESCAPE")
    expect(view.text()).toBe(blank)
    // A press outside the popup closes it too.
    await view.openEditor()
    expect(view.text()).toContain("0% ctx")
    await view.click(2, 26)
    expect(view.text()).toBe(blank)
  })

  it("does not go below no tabs, and takes a click on a row and on each arrow", async () => {
    const view = await renderHeader({ width: 120, choice: ["context"], tabs: 1 })
    await view.openEditor()
    const at = (text: string) => { const y = view.lines().findIndex((line) => line.includes(text)); return { y, line: view.lines()[y] ?? "" } }
    const tabsRow = at("Tabs always shown")
    const left = tabsRow.line.indexOf("‹")
    for (let press = 0; press < 3; press++) await view.click(left, tabsRow.y)
    expect(view.saved.writes).toEqual([0])
    await view.click(tabsRow.line.indexOf("›", left), tabsRow.y)
    expect(view.saved.saved()?.tabs).toBe(1)
    const speed = at("Token speed")
    await view.click(speed.line.indexOf("Token speed"), speed.y)
    expect(view.saved.saved()?.choice).toEqual(["context", "token-speed"])
  })

  it("names its project whole beside the title or not at all, and keeps one height", async () => {
    const frame = async (width: number, projectRoot: string) => {
      const view = await renderHeader({ width, projectRoot })
      await view.openEditor()
      return { title: view.popup()[0]?.replace(/ {2,}/g, "  "), rows: view.popup().length }
    }
    const short = await frame(44, "/work/tidewater")
    expect(short.title).toBe(`${KERNEL_COMMAND_NAMES.header} · tidewater  x`)
    expect(await frame(44, "/work/a-project-with-a-long-name")).toEqual({ title: `${KERNEL_COMMAND_NAMES.header}  x`, rows: short.rows })
  })

  // At 44 columns the hints take two lines.
  it.each([[80, 16], [44, 24]])("keeps the selected row and the whole frame in a terminal of %i by %i", async (width, height) => {
    const view = await renderHeader({ width, height })
    await view.openEditor()
    await view.key("ARROW_UP")
    const rows = popup(view.lines())
    expect(rows.some((row) => row.startsWith("› Reset to default"))).toBe(true)
    expect(rows.at(-1)).toContain("esc close")
    expect(view.lines().some((line) => line.includes("╰"))).toBe(true)
  })
})

describe("the header while its editor is open", () => {
  it("moves a reading by a drag that ends over the editor, which stays and lists the new order", async () => {
    const view = await renderHeader({ width: 120 })
    await view.openEditor()
    const from = view.text().indexOf("101 tok/s")
    const row = view.lines().findIndex((line) => line.includes("[x] Money spent"))
    await view.drag(from, from - 10)
    // Down over a row of the popup, then to the left over the backdrop.
    for (const [x, y] of [[from - 10, row], [from - 45, row]] as const) { await view.result.mockMouse.moveTo(x, y); await view.result.flush() }
    expect(view.readings()).toStartWith("101 tok/s · project · 24% ctx · $0.74")
    expect(view.listed()).toEqual(["Token speed", "Project", "Context", "Money spent", "Subscription value", "Time"])
    expect(view.saved.writes).toEqual([])
    await view.result.mockMouse.moveTo(from - 10, row)
    await view.result.mockMouse.release(from - 10, row)
    await view.result.flush()
    expect(view.saved.writes).toEqual([{ kind: "move", id: "token-speed", before: "time" }])
    expect(view.listed()).toEqual(["Project", "Context", "Money spent", "Subscription value", "Token speed", "Time"])

    const time = view.text().indexOf("3m 09s")
    await view.drag(time, time - 45)
    await view.result.mockMouse.release(2, 26)
    await view.result.flush()
    expect(view.saved.writes).toHaveLength(2)
    expect(view.listed()[0]).toBe("Time")
    // The keys still go to the editor, whose selection stays with the reading that it was on.
    await view.key(" ")
    expect(view.saved.writes.at(-1)).toEqual({ kind: "remove", id: "project" })
    await view.key("ESCAPE")
    expect(view.popup()).toEqual([])
  })

  it("moves a placeholder", async () => {
    const view = await renderHeader({ width: 120, newChat: true })
    await view.openEditor()
    const from = view.text().indexOf("… tok/s")
    await view.drag(from, from - 45)
    await view.drop(from - 45)
    expect(view.saved.writes).toEqual([{ kind: "move", id: "token-speed", before: "project" }])
    expect(view.readings()).toBe("… tok/s · project · 0% ctx · $0.00 · ~$0.00 · 00s")
    expect(view.listed()[0]).toBe("Token speed")
  })

  it("runs no action on a press and promises none on hover, until the editor closes", async () => {
    const view = await renderHeader({ width: 120 })
    await view.openEditor()
    const rows = view.popup()
    for (const reading of ["24% ctx", "$0.74", "101 tok/s"]) {
      const x = view.text().indexOf(reading)
      await view.result.mockMouse.moveTo(x, 1)
      await view.result.flush()
      expect(view.backgroundAt(x, 1)?.equals(theme.backgroundRaised)).toBe(false)
      await view.click(x)
    }
    expect(view.popup()).toEqual(rows)
    expect(view.activated).toEqual([])
    expect(view.saved.writes).toEqual([])
    await view.key("ESCAPE")
    const money = view.text().indexOf("$0.74")
    await view.result.mockMouse.moveTo(money, 1)
    await view.result.flush()
    expect(view.backgroundAt(money, 1)?.equals(theme.backgroundRaised)).toBe(true)
    await view.click(money)
    expect(view.activated).toHaveLength(1)
  })

  it("leaves the tabs working and follows the chat in front", async () => {
    const view = await renderHeader({ width: 120 })
    await view.openEditor()
    const context = () => view.popup().find((row) => row.includes("Context"))
    expect(context()).toEndWith("24%")
    await view.click(view.text().indexOf("Chat 2"))
    expect(view.front()).toBe("chat-2")
    expect(context()).toEndWith("60%")
    expect(view.readings()).toStartWith("project · 60% ctx")
    await view.click(view.text().indexOf("+"))
    expect(view.newChats()).toBe(1)
    const tab = view.text().indexOf("Chat 1")
    await view.result.mockMouse.pressDown(tab, 1)
    await view.result.mockMouse.moveTo(tab + 21, 1)
    await view.result.mockMouse.release(tab + 21, 8)
    await view.result.flush()
    expect(view.reorders).toEqual([["chat-1", "chat-3"]])
    expect(view.listed()).not.toEqual([])
  })

  it.each(["alone", "over Settings"])("closes on a press below the header, on x, and on escape, when it was opened %s", async (place) => {
    const view = await renderHeader({ width: 120 })
    const under = () => view.result.captureCharFrame().includes("Settings under the editor")
    const open = async () => {
      await (place === "alone" ? view.openEditor() : view.openEditorOverSettings())
      const x = view.text().indexOf("101 tok/s")
      await view.click(x)
      await view.drag(x, x - 45)
      await view.drop(x - 45)
      expect(view.listed()).not.toEqual([])
    }
    const title = () => view.lines().findIndex((line) => / x +│/.test(line))
    for (const close of [
      () => view.click(2, 3),
      () => view.click((view.lines()[title()] ?? "").lastIndexOf("x"), title()),
      () => view.key("ESCAPE"),
    ]) {
      await open()
      await close()
      expect(view.listed()).toEqual([])
      expect(under()).toBe(place === "over Settings")
    }
  })

  it("adds no reading to a text selection that starts in the editor", async () => {
    const view = await renderHeader({ width: 120 })
    await view.openEditor()
    const y = view.lines().findIndex((line) => / x +│/.test(line))
    const x = (view.lines()[y] ?? "").indexOf(KERNEL_COMMAND_NAMES.header)
    await view.result.mockMouse.pressDown(x + 2, y)
    const reading = view.text().indexOf("24% ctx")
    // Each move widens the selection by one container, up to the whole screen.
    for (let step = 0; step < 12; step++) { await view.result.mockMouse.moveTo(reading + step % 2, 1); await view.result.flush() }
    expect(view.result.renderer.getSelection()?.getSelectedText() ?? "").not.toMatch(/ctx|\$|tok/)
  })
})
