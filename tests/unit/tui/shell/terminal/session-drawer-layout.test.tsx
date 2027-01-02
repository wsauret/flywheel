/** @jsxImportSource @opentui/solid */
import { createTextAttributes } from "@opentui/core"
import { describe, expect, it, spyOn } from "bun:test"
import type { ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import * as drawer from "../../../../../src/tui/shell/terminal/drawer-slide.js"
import { fakeAccountProjects } from "../../../../helpers/account-projects.js"
import { accountFeed, handed, ALPHA, BETA, chatLine, click, feedLine, focusedPrompts, GAMMA, opens, terminals, waitUntil, whole } from "./_terminal-shell-fixtures.js"
import { drawerTerminals, LIST_COLUMNS, LIST_LEFT, listAt } from "./_session-drawer-fixtures.js"

const terminal = terminals()
const drawerTerminal = drawerTerminals(terminal)
const theme = resolveTheme(flywheelTheme, "dark")

describe("session drawer layout and motion", () => {
  it("keeps Add project in view, carries the search to it, and starts a session after a retry", async () => {
    let reads = 0
    const opening = Promise.withResolvers<{ kind: "added"; project: string }>()
    const chosen: string[] = []
    const offers: ProjectOffers = {
      read: async () => {
        reads++
        return [
          { kind: "listed", name: "alpha", id: "a" },
          { kind: "used", name: "data", id: `d${reads}`, heldBy: "installed" },
          { kind: "new", name: "server", id: "s" },
        ]
      },
      add: async ({ id }) => {
        chosen.push(id)
        if (chosen.length === 2) return { kind: "refused", reason: "This choice expired. Open Add project again." }
        return chosen.length <= 3 ? { kind: "refused", reason: "Close it there, then try again." } : opening.promise
      },
    }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers } })
    await t.open()
    const bar = t.lines().findIndex((line) => /Add project +ctrl\+a/.test(line))
    expect(bar).toBeGreaterThan(0)
    expect(reads).toBe(0)
    t.mockInput.pressArrow("up")
    t.mockInput.pressArrow("up")
    await t.settled()
    expect(t.lines()[bar]).toContain("> Add project")
    await t.mockMouse.click(75, bar)
    await waitUntil(t, "Search, or type a path")
    expect(t.screen()).toContain("in your list")
    expect(t.screen()).toContain("Create new project")
    t.mockInput.pressArrow("left")
    await waitUntil(t, "Search sessions")
    await t.mockInput.typeText("dat")
    await waitUntil(t, "Not in your list")
    expect(t.screen()).toContain("Add project data")
    t.press("a")
    await waitUntil(t, "← Add project")
    expect(t.lines()[2]).toContain("dat")
    await t.mockInput.typeText("a")
    await t.mockMouse.click(75, t.lines().findIndex((line) => line.includes("← Add project")))
    await waitUntil(t, "Not in your list")
    expect(t.lines()[1]).toContain("dat")
    expect(t.lines()[1]).not.toContain("data")
    t.press("a")
    await waitUntil(t, "← Add project")
    expect(t.screen()).not.toContain("Create new project")
    expect(t.screen()).toContain("Open in the installed Flywheel")
    expect(reads).toBe(1)
    t.mockInput.pressEnter()
    await waitUntil(t, "Close it there, then try again.")
    await t.mockMouse.click(75, t.lines().findIndex((line) => line.includes("← Add project")))
    await t.settled()
    expect(t.screen()).toContain("Add project data")
    expect(reads).toBe(2)
    await t.mockMouse.click(75, t.lines().findIndex((line) => line.includes("Add project data")))
    await waitUntil(t, "This choice expired")
    t.press("a")
    await waitUntil(t, "← Add project")
    expect(t.lines()[2]).toContain("dat")
    expect(reads).toBe(3)
    t.mockInput.pressEnter()
    await waitUntil(t, "Close it there, then try again.")
    await t.mockMouse.click(75, t.lines().findIndex((line) => line.slice(LIST_LEFT).includes("data")))
    await waitUntil(t, "Opening…")
    await t.mockInput.typeText("a")
    opening.resolve({ kind: "added", project: GAMMA })
    await t.settled()
    expect(chosen).toEqual(["d1", "d2", "d3", "d3"])
    expect(t.projects.places.frontProject()).toBe(GAMMA)
    expect(opens(t.gamma.commands)).toBe(1)
  })

  it("explains Add project for the first project, and keeps the action above the keys while the list scrolls", async () => {
    const offers = { read: async () => [], add: async () => ({ kind: "added", project: BETA } as const) }
    const fed = accountFeed()
    const t = await terminal(undefined, { ...handed, tabs: handed.tabs.slice(0, 1), places: handed.places.slice(0, 1) }, fed.feed, { ...fakeAccountProjects().service, offers })
    const chats = Array.from({ length: 40 }, (_, i) => chatLine(ALPHA, i === 0 ? "same" : `s${i}`, { title: `Long list ${i}`, lastActiveAt: 100 - i }))
    fed.send(...whole(ALPHA, { state: { kind: "open" } }, ...chats), { kind: "ready" })
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "A project is a folder. You can have several.")
    const action = () => t.captureSpans().lines.findIndex((line) => line.spans.some(({ text }) => text.includes("Add project")))
    const bar = action()
    const label = t.captureSpans().lines[bar]?.spans.find(({ text }) => text.includes("Add project"))
    expect(label?.attributes).toBe(createTextAttributes({ bold: true }))
    expect(label?.fg.equals(theme.text)).toBe(true)
    expect(t.screen()).toContain("ctrl+n new in")
    const first = () => t.screen().split("\n")[4]?.slice(LIST_LEFT)
    expect(first()).toContain("Long list 0")
    await t.mockMouse.scroll(85, 8, "down")
    await t.settle()
    expect(first()).not.toContain("Long list 0")
    expect(action()).toBe(bar)
    expect(t.screen()).toContain("A project is a folder. You can have several.")
  })

  it("stands beside the chat in 61 columns over the whole height, with no line between, and takes nothing once it is closed", async () => {
    const t = await drawerTerminal({ drafts: true })
    await waitUntil(t, "The words of alpha same.")
    await t.open()
    expect(listAt(t)).toBe(LIST_LEFT)
    // The message box ends before the list, and so does every other part of the chat.
    expect(t.lines().find((line) => line.startsWith("╭"))?.indexOf("╮")).toBe(LIST_LEFT - 1)
    expect(t.screen()).toContain("The words of alpha same.")
    const spans = t.captureSpans().lines
    for (const line of spans.slice(0, 30)) {
      let column = 0
      const at = (x: number) => { column = 0; return line.spans.find((span) => { column += span.width; return column > x }) }
      expect(at(LIST_LEFT - 1)?.bg.equals(theme.background)).toBe(true)
      const first = at(LIST_LEFT)
      expect(first?.bg.equals(theme.backgroundDrawer) || first?.bg.equals(theme.backgroundDrawerSelected)).toBe(true)
      expect(first?.text).toMatch(/^[ >]/)
    }
    t.press("s")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    expect(t.lines().find((line) => line.startsWith("╭"))?.indexOf("╮")).toBe(119)
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha draft"])
  })

  it("orders project headings by latest turn with the project in front in its place, then empty by last use, with removal separate from New", async () => {
    const fed = accountFeed()
    const forgotten: string[] = []
    const t = await terminal(undefined, undefined, { ...fed.feed, forget: async (id) => { forgotten.push(id); return "in-use" } })
    t.resize(120, 42)
    fed.send(
      ...whole(ALPHA, { state: { kind: "open" } }, chatLine(ALPHA, "same", { lastActiveAt: 1 })),
      ...whole(BETA, { lastUsedAt: 30 }, chatLine(BETA, "same", { lastActiveAt: 2 })),
      ...whole(GAMMA, {}, chatLine(GAMMA, "g", { lastActiveAt: 3 })),
      ...whole("older-1a2b3c4d", { lastUsedAt: 4 }),
      ...whole("recent-1a2b3c4d", { lastUsedAt: 5, state: { kind: "failed", error: "missing" } }),
      { kind: "ready" },
    )
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Could not open: missing")
    const headings = t.screen().split("\n").filter((line) => line.trimEnd().endsWith("+")).map((line) => line.slice(LIST_LEFT).trim().replace(/ +/g, " "))
    expect(headings).toEqual([
      "gamma Asleep × +", "beta Asleep +", "alpha +",
      "recent Could not open × +", "older Asleep × +",
    ])
    await click(t, "×")
    await t.settle()
    expect(forgotten).toEqual([GAMMA])
    expect(t.connects()).toBe(1)
    await click(t, "Could not open  ×")
    await waitUntil(t, "ctrl+d remove project")
    t.mockInput.pressKey("d", { ctrl: true })
    await t.settle()
    expect(forgotten).toEqual([GAMMA, "recent-1a2b3c4d"])
  })

  it("offers a removed project again in the same search and Add project page without reading per key", async () => {
    const fed = accountFeed()
    let listed = true
    let reads = 0
    const offers: ProjectOffers = {
      read: async () => {
        reads++
        return [{ kind: listed ? "listed" : "used", id: GAMMA, name: "gamma" }]
      },
      add: async () => ({ kind: "added", project: GAMMA }),
    }
    const t = await terminal(undefined, undefined, {
      ...fed.feed,
      forget: async (project) => {
        listed = false
        fed.send({ kind: "project.removed", project })
        return "removed"
      },
    }, { ...fakeAccountProjects().service, offers })
    fed.send(...whole(ALPHA, { state: { kind: "open" } }), ...whole(GAMMA, {}), { kind: "ready" })
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Search sessions")
    await t.mockInput.typeText("g")
    await t.settle()
    expect(reads).toBe(1)
    expect(t.screen()).not.toContain("Add project gamma")
    t.mockInput.pressBackspace()
    await waitUntil(t, "Search sessions")
    await click(t, "×")
    await waitUntil(t, "Removed gamma")
    expect(reads).toBe(1)
    await t.mockInput.typeText("gam")
    await t.settle()
    expect(t.screen()).toContain("Add project gamma")
    t.mockInput.pressKey("a", { ctrl: true })
    await waitUntil(t, "← Add project")
    expect(t.screen().split("\n").some((line) => line.slice(LIST_LEFT).trimEnd().endsWith("gamma"))).toBe(true)
    expect(t.screen()).not.toContain("in your list")
    expect(reads).toBe(2)
  })

  it("matches tab colors to project labels, updates from the feed and keeps the active tab distinct", async () => {
    const fed = accountFeed()
    const t = await terminal(undefined, undefined, fed.feed)
    t.resize(156, 40)
    fed.send(...whole(ALPHA, { colorSlot: 0 }), ...whole(BETA, { colorSlot: 1 }), { kind: "ready" })
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Asleep  +")
    const tab = (title: string) => t.captureSpans().lines[1]?.spans.find((span) => span.text.includes(title))
    const heading = (name: string) => t.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.trim() === name)
    const alpha = tab("Alpha chat")
    const beta = tab("Beta chat")
    expect(alpha?.fg.equals(theme.text)).toBe(false)
    expect(alpha?.fg).toEqual(heading("alpha")?.fg)
    expect(beta?.fg).toEqual(heading("beta")?.fg)
    expect(alpha?.fg).not.toEqual(beta?.fg)
    const bold = createTextAttributes({ bold: true })
    expect((alpha?.attributes ?? 0) & bold).toBe(bold)
    expect((beta?.attributes ?? 0) & bold).toBe(0)
    fed.send(feedLine(ALPHA, { colorSlot: 1 }))
    await t.settle()
    expect(tab("Alpha chat")?.fg).toEqual(beta?.fg)
    t.projects.places.close(t.projects.tabs()[1]!.id)
    await t.settle()
    expect(tab("Alpha chat")?.fg.equals(theme.text)).toBe(true)
    expect(heading("alpha")?.fg).toEqual(beta?.fg)
  })

  it("chooses a named color by mouse or keyboard without opening the project", async () => {
    const fed = accountFeed()
    const choices: [string, number][] = []
    const t = await terminal(undefined, undefined, { ...fed.feed, setProjectColor: async (id, slot) => { choices.push([id, slot]) } })
    fed.send(...whole(GAMMA, { colorSlot: 0 }), { kind: "ready" })
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "gamma")
    await click(t, "Asleep  ×")
    await t.settle()
    expect(t.screen()).toContain("ctrl+k color")
    t.mockInput.pressKey("k", { ctrl: true })
    await waitUntil(t, "Purple")
    t.mockInput.pressArrow("down")
    t.mockInput.pressEnter()
    await t.settle()
    expect(choices).toEqual([[GAMMA, 1]])
    const heading = t.screen().split("\n").findIndex((line) => line.slice(LIST_LEFT).startsWith("> gamma"))
    expect(heading, t.screen()).toBeGreaterThan(1)
    await t.mockMouse.click(LIST_LEFT + 2, heading)
    await waitUntil(t, "Aqua")
    await click(t, "Aqua")
    await t.settle()
    expect(choices).toEqual([[GAMMA, 1], [GAMMA, 11]])
    expect(t.connects()).toBe(1)
  })

  it("wraps the chat once for an opening and once for a closing, and asks for no frame while it rests", async () => {
    // A real gap over 80 ms ends the slide early. Advance only the drawer clock on each painted frame.
    let now = 0
    const { createDrawerSlide } = drawer
    using _clock = spyOn(drawer, "createDrawerSlide").mockImplementation((renderer) => createDrawerSlide(renderer, () => now))
    // The list draws the age of each chat again when the minute changes, so the minute stays the same here.
    using _minute = spyOn(Date, "now").mockReturnValue(Date.now())
    // The clock of the terminal ticks every second. Each tick here is one that the test makes, so the rest holds one for certain.
    const seconds: (() => void)[] = []
    const { setInterval } = globalThis
    using _ticks = spyOn(globalThis, "setInterval").mockImplementation(Object.assign((handler: () => void, ms?: number, ...args: []) => {
      if (ms !== 1000) return setInterval(handler, ms, ...args)
      seconds.push(handler)
      return setInterval(() => {}, 2 ** 31 - 1)
    }, setInterval))
    const t = await drawerTerminal()
    t.renderer.on("frame", () => { now += 16 })
    await t.open()
    await t.settled()
    t.press("s")
    await t.settled()
    const widths: number[] = []
    const edges: number[] = []
    const record = () => {
      const right = t.screen().split("\n").find((line) => line.startsWith("╭")) ?? ""
      const width = right.includes("╮") ? right.indexOf("╮") + 1 : 120
      if (widths.at(-1) !== width) widths.push(width)
      const at = listAt(t)
      if (at !== undefined && edges.at(-1) !== at) edges.push(at)
    }
    t.renderer.on("frame", record)
    t.press("s")
    await t.settled()
    expect(widths).toEqual([120, LIST_LEFT])
    // It slid in from the right edge, never backward.
    expect(edges.length).toBeGreaterThan(2)
    expect(edges).toEqual([...edges].sort((left, right) => right - left))
    expect(edges.at(-1)).toBe(LIST_LEFT)
    let frames = 0
    t.renderer.on("frame", () => { frames += 1 })
    expect(t.renderer.isRunning).toBe(false)
    expect(seconds.length).toBeGreaterThan(0)
    for (const second of seconds) second()
    await Bun.sleep(25)
    expect(frames).toBe(0)
    widths.length = 0
    t.press("s")
    await t.settled()
    expect(widths.at(-1)).toBe(120)
    expect(widths.filter((width) => width === LIST_LEFT).length).toBeLessThanOrEqual(1)
    expect(t.renderer.isRunning).toBe(false)
  })

  it.each([
    { why: "with Reduce motion", settings: { reduceMotion: true }, width: 120 },
    { why: "under 100 columns", settings: {}, width: 99 },
  ])("is in its place in its first frame $why", async ({ settings, width }) => {
    const t = await drawerTerminal({ settings })
    t.resize(width, 30)
    await t.open()
    t.press("s")
    await t.settled()
    const edges = new Set<number | undefined>()
    t.renderer.on("frame", () => { edges.add(listAt(t)) })
    t.press("s")
    await t.settled()
    expect([...edges]).toEqual([width === 120 ? LIST_LEFT : 0])
  })

  it("stands at the left with the side setting, where the two arrows change places", async () => {
    const t = await drawerTerminal({ settings: { sessionListSide: "left" } })
    t.fed.send(...Array.from({ length: 7 }, (_, i) => chatLine(BETA, `s${i}`, { title: `Record ${i}` })))
    await t.settled()
    t.mockInput.pressArrow("right")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    t.mockInput.pressArrow("left")
    await waitUntil(t, "Search")
    await t.settled()
    expect(listAt(t)).toBe(0)
    expect(t.lines().findLast((line) => line.includes("╭"))?.indexOf("╭")).toBe(LIST_COLUMNS)
    t.mockInput.pressArrow("left")
    await t.settled()
    expect(listAt(t)).toBe(0)
    const line = t.lines().findIndex((row) => row.includes("View all"))
    expect(line, t.screen()).toBeGreaterThan(0)
    await t.mockMouse.click(5, line)
    await waitUntil(t, "→ beta  8 sessions")
    t.mockInput.pressArrow("right")
    await waitUntil(t, ">   View all")
    t.mockInput.pressArrow("right")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
  })

  it("stands above the chat under the cursor at 80x24, with the time beside a title and every key named", async () => {
    const t = await drawerTerminal()
    t.resize(80, 24)
    await t.open()
    expect(listAt(t)).toBe(0)
    await waitUntil(t, "Preview · alpha")
    expect(t.screen()).toContain("The words of alpha same.")
    expect(t.lines().find((line) => line.includes("Alpha chat"))).toMatch(/>▎  Alpha chat +(?:Dec 31|Jan 1)  $/)
    expect(t.screen()).toContain("ctrl+d delete")
    expect(t.screen()).toContain("esc close")
    expect(t.lines()[23]).toStartWith("╰")
    const listRow = t.lines().findIndex((line) => line.includes("Search"))
    expect(t.lines().findIndex((line) => line.includes("The words of alpha"))).toBeGreaterThan(listRow)
    // The same pane moves beside the list when the terminal gets wide enough.
    t.mockInput.pressArrow("down")
    await waitUntil(t, "The words of alpha older.")
    t.resize(120, 30)
    await t.settled()
    expect(listAt(t)).toBe(LIST_LEFT)
    expect(t.screen()).toContain("The words of alpha older.")
  })
})
