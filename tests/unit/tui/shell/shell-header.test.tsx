/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, it } from "bun:test"
import { useKeyboard } from "@opentui/solid"
import { createSignal } from "solid-js"
import type { HeaderRow } from "../../../../src/protocol/client/session/header/header-composition.js"
import type { ModuleRowAction } from "../../../../src/protocol/protocol-module.js"
import { KERNEL_COMMAND_NAMES } from "../../../../src/protocol/commands/command-names.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { readingChunks } from "../../../../src/tui/components/chrome/reading-text.js"
import { ModalProvider, OverlayHost, useModal } from "../../../../src/tui/components/modal/modal.js"
import { QuestionInputProvider } from "../../../../src/tui/components/modal/question-input.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import { ToastProvider } from "../../../../src/tui/context/toast.js"
import type { TabInfo } from "../../../../src/tui/hooks/create-tabs.js"
import type { HeaderDisplay } from "../../../../src/tui/hooks/state/create-header-display.js"
import { createShellState, ShellStateProvider } from "../../../../src/tui/hooks/state/shell-state.js"
import { createHeaderEditor } from "../../../../src/tui/hooks/overlays/modals/header-editor.js"
import { ShellHeader } from "../../../../src/tui/shell/shell-header.js"
import { testRender } from "../../../helpers/tui-render.js"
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
} = {}) {
  const width = options.width ?? 100
  const chats = options.chats ?? 4
  const [front, setFront] = createSignal("chat-1")
  const [elapsed, setElapsed] = createSignal(189_000)
  const [budget, setBudget] = createSignal(readyBudget({ cost: 0.97, billedCost: 0.74, averageGenerationTokensPerSecond: 101 }))
  const tabs = (): readonly TabInfo[] => Array.from({ length: chats }, (_, index) => ({ kind: "session", id: `chat-${index + 1}`, title: `Chat ${index + 1}`, isForeground: front() === `chat-${index + 1}`, isBusy: false }))
  const saved = headerSettings({ choice: options.choice, tabs: options.tabs })
  const activated: ModuleRowAction[] = []
  const links: string[] = []
  let compactions = 0
  let openEditor = () => {}
  let openChat = (_id: string) => {}
  let header: HeaderDisplay | undefined

  function Harness() {
    const modal = useModal()
    useKeyboard((event) => modal.input(event))
    const { client } = countedClient()
    const shell = createShellState({
      appService: client, runtimeConfig: { view: () => undefined, settlePublication: async () => false },
      now: () => 0, projectRoot: "/project", setTerminalTitle: () => {}, showToast: () => {},
    })
    openChat = shell.signals.setForegroundId
    const display = headerDisplay({
      columns: () => width - 2, openTabs: () => chats, settings: saved.settings,
      signals: options.newChat === true
        ? { budgetView: () => undefined, foregroundSummary: () => chatRow({ title: "New Chat" }) }
        : { elapsed, budgetView: budget },
    })
    const shown = options.drawn === undefined ? display : { ...display, drawn: () => options.drawn ?? [] }
    header = shown
    const open = createHeaderEditor({ modal, header: shown })
    openEditor = () => open({})
    return <ShellStateProvider value={shell}><box width={width} flexDirection="column">
      <ShellHeader header={shown} chat={{ compactConversation: async () => { compactions += 1; return true } }}
        places={{ tabs, switchForeground: async (id) => { setFront(id) }, startChat: async () => { throw new Error("unexpected new chat") }, reorderTab: () => {} }}
        activate={(action) => { activated.push(action) }} openLink={(url) => { links.push(url) }} />
    </box></ShellStateProvider>
  }
  const result = await testRender(() => <ToastProvider><ThemeProvider mode="dark"><TickPoolProvider><QuestionInputProvider>
    <ModalProvider><Harness /><OverlayHost clipboard={{ copy: async () => {}, readImage: async () => null }} /></ModalProvider>
  </QuestionInputProvider></TickPoolProvider></ThemeProvider></ToastProvider>, { width, height: options.height ?? 28, kittyKeyboard: true })
  renders.push(result)
  await result.flush()
  const lines = () => result.captureCharFrame().split("\n")
  const mouse = result.mockMouse
  const key = async (...names: Parameters<typeof result.mockInput.pressKey>[0][]) => {
    for (const name of names) { result.mockInput.pressKey(name); await result.flush() }
  }
  return {
    result, lines, saved, activated, links, key, setElapsed, setBudget, front, setFront,
    compactions: () => compactions,
    header: () => { if (header === undefined) throw new Error("the header is not mounted"); return header },
    text: () => lines()[1] ?? "",
    openEditor: async () => { openEditor(); await result.flush() },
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
  it("draws the tabs, the line, and the default readings to the right edge", async () => {
    const view = await renderHeader({ width: 120 })
    expect(view.text()).toMatch(/Chat 1 +Chat 2 +Chat 3 +‹ › {2}\+ +│ 24% ctx · \$0\.74 · ~\$0\.23 · 3m 09s · 101 tok\/s {2}$/)
    expect(view.lines()[2]).toHaveLength(120)
  })

  it("colors only the marks, and puts a terminal link on a reading that opens a page", async () => {
    const view = await renderHeader({ drawn: [pullRequest, failedChecks] })
    expect(view.text()).toContain("│ #5401 ✓ · ci ✗")
    expect(view.colorOf("✓")?.equals(theme.success)).toBe(true)
    expect(view.colorOf("✗")?.equals(theme.error)).toBe(true)
    for (const text of ["#5401", "ci"]) expect(view.colorOf(text)?.equals(theme.text)).toBe(true)
    expect(readingChunks(failedChecks, theme).map(({ link }) => link?.url)).toEqual([CHECKS, CHECKS])
    await view.click(view.text().indexOf("ci"))
    expect(view.links).toEqual([CHECKS])
  })

  it("takes a press on every cell of a block and highlights it, in both rows above the rule", async () => {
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
    for (const y of [0, 1]) expect(view.backgroundAt(start, y)?.equals(theme.backgroundRaised)).toBe(true)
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
    await view.click(view.text().indexOf("24% ctx"))
    expect(view.lines()[3]).toContain("╭")
    expect(view.text()).toContain("24% ctx")
    expect(view.result.captureCharFrame()).toContain("76% of context remaining until auto-compact.")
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
    expect(view.text()).toContain("│ 101 tok/s · 24% ctx · $0.74")
    expect(view.colorOf("101 tok/s")?.equals(theme.primary)).toBe(true)
    expect(view.saved.writes).toEqual([])
    await view.drop(from - 45)
    expect(view.saved.writes).toEqual([{ kind: "move", id: "token-speed", before: "context" }])
    expect(view.text()).toContain("│ 101 tok/s · 24% ctx · $0.74")
    expect(view.colorOf("101 tok/s")?.equals(theme.text)).toBe(true)
    expect(view.activated).toEqual([])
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
    expect(view.text()).toContain("│ 101 tok/s · 24% ctx · $0.74 · ~$0.23 · 3m 10s")
    await view.drop(from - 45)
    expect(view.saved.writes).toHaveLength(1)
  })
})

describe("dragging the line", () => {
  const tabs = (text: string) => [...text.matchAll(/Chat \d/g)].map(([title]) => title)

  it("steps by whole tabs both ways and saves the count on screen once", async () => {
    const view = await renderHeader({ width: 100, tabs: 1 })
    const line = view.text().indexOf("│")
    expect(tabs(view.text())).toEqual(["Chat 1", "Chat 2"])
    const seen: number[] = []
    await view.result.mockMouse.pressDown(line, 1)
    for (let x = line; x < 96; x += 3) {
      await view.result.mockMouse.moveTo(x, 1)
      await view.result.flush()
      seen.push(tabs(view.text()).length)
    }
    expect([...new Set(seen)]).toEqual([2, 3, 4])
    for (let x = 95; x > 75; x -= 3) { await view.result.mockMouse.moveTo(x, 1); await view.result.flush() }
    expect(tabs(view.text())).toHaveLength(3)
    expect(view.saved.writes).toEqual([])
    await view.drop(76)
    expect(view.saved.writes).toEqual([3])
    expect(tabs(view.text())).toHaveLength(3)
  })

  it("saves nothing when the count on screen did not change", async () => {
    const view = await renderHeader({ width: 100, tabs: 1 })
    const line = view.text().indexOf("│")
    await view.drag(line, 90, line)
    await view.drop(line)
    await view.click(line)
    expect(view.saved.writes).toEqual([])
    expect(view.text().indexOf("│")).toBe(line)
  })

  it("stays when no reading fits, so that a drag brings the readings back", async () => {
    const view = await renderHeader({ width: 90, tabs: 4 })
    expect(view.text().trimEnd()).toEndWith("│")
    await view.drag(view.text().indexOf("│"), 30)
    await view.drop(30)
    expect(view.saved.writes).toEqual([1])
    expect(view.text()).toContain("101 tok/s")
  })
})

describe("the switcher", () => {
  it("takes the tabs' place and moves to the next and the previous chat", async () => {
    const view = await renderHeader({ width: 70, tabs: 0 })
    expect(view.text()).toMatch(/^ +‹ 1\/4 › {2}\+ +│ 24% ctx/)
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
      `${KERNEL_COMMAND_NAMES.header}  x`,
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
    expect(view.text()).toContain("│ 3m 09s · 24% ctx")
    await view.key("ARROW_LEFT")
    expect(view.text()).toContain("│ 24% ctx · 3m 09s")
    await view.key("ARROW_LEFT")
    expect(view.saved.writes).toHaveLength(3)
    await view.key("ARROW_UP", "ARROW_UP")
    expect(popup(view.lines()).at(-1)).toContain("←→ fewer or more tabs")
    await view.key("ARROW_RIGHT", "ARROW_RIGHT", "ARROW_LEFT")
    expect(view.saved.saved()?.tabs).toBe(2)
    await view.key("ARROW_DOWN", " ")
    expect(view.saved.saved()).toEqual({ choice: ["context", "money-spent", "subscription-value", "time", "token-speed"], tabs: 1 })
    await view.key("ESCAPE")
    expect(view.lines()[3]?.trim()).toBe("")
  })

  it("previews every chosen reading of a new chat, dimmed, only while it is open", async () => {
    const view = await renderHeader({ width: 120, newChat: true })
    const blank = view.text()
    expect(blank).not.toMatch(/ctx|\$|00s|tok\/s/)
    await view.openEditor()
    expect(view.text()).toContain("│ 0% ctx · $0.00 · ~$0.00 · 00s · … tok/s")
    for (const text of ["0% ctx", "$0.00", "… tok/s"]) expect(view.colorOf(text)?.equals(theme.textMuted)).toBe(true)
    expect(popup(view.lines()).find((row) => row.includes("Money spent"))).toContain("nothing spent yet")
    await view.key(" ")
    expect(view.text()).toContain("│ $0.00 · ~$0.00 · 00s · … tok/s")
    expect(view.text()).not.toContain("ctx")
    await view.key(" ")
    expect(view.text()).toContain("│ $0.00 · ~$0.00 · 00s · … tok/s · 0% ctx")
    // The header command while the editor is open puts a new editor in its place.
    await view.openEditor()
    expect(view.text()).toContain("… tok/s · 0% ctx")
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
