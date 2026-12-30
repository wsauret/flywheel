/** @jsxImportSource @opentui/solid */
import { TextAttributes } from "@opentui/core"
import { describe, expect, it } from "bun:test"
import type { ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import { RuntimeProtocolError } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { fakeAccountProjects } from "../../../../helpers/account-projects.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { chatLine, click, GAMMA, terminals, waitUntil, whole } from "./_terminal-shell-fixtures.js"
import { downTo, drawerTerminals, framesOf, LIST_COLUMNS, LIST_LEFT, listAt, rangeOf } from "./_session-drawer-fixtures.js"

const drawerTerminal = drawerTerminals(terminals())

describe("the preview beside the session list", () => {
  it("shows what the feed knows of a chat of a project that is asleep, and starts nothing", async () => {
    const t = await drawerTerminal()
    t.fed.send(chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3, diffStats: { added: 125, modified: 32, removed: 4 } }))
    await t.open()
    for (let step = 0; step < 5; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "Opening this session starts gamma.")
    expect(t.lines().map((line) => line.slice(0, LIST_LEFT)).join("\n")).toContain("+125 ~32 -4")
    expect(t.lines().map((line) => line.slice(LIST_LEFT)).join("\n")).not.toContain("+125")
    expect(t.screen()).toContain("Preview · gamma")
    expect(t.connects()).toBe(1)
  })

  it("says that one chat of an open project cannot be read, and shows the next one", async () => {
    const t = await drawerTerminal()
    t.gamma.queries.outputRange = ({ sessionId, request }) => {
      if (sessionId === "damaged") throw new RuntimeProtocolError({ kind: "internal", message: "no tree" })
      return rangeOf("gamma", sessionId, request)
    }
    t.fed.send(...whole(GAMMA, { state: { kind: "open" }, attended: true }, chatLine(GAMMA, "damaged", { title: "Damaged chat", lastActiveAt: 4 }), chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })))
    await t.open()
    for (let step = 0; step < 5; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "Could not read the messages: no tree")
    expect(t.screen()).toContain("Preview · gamma · unavailable")
    // The press reads again and does not count as a click beside the list.
    const failed = t.gamma.asked.filter((kind) => kind === "outputRange").length
    await click(t, "Retry")
    await t.settled()
    expect(t.gamma.asked.filter((kind) => kind === "outputRange").length).toBe(failed + 1)
    expect(listAt(t)).toBe(LIST_LEFT)
    expect(t.screen()).toContain("Retry ctrl+f")
    t.press("f")
    await t.settled()
    expect(t.gamma.asked.filter((kind) => kind === "outputRange").length).toBe(failed + 2)
    t.mockInput.pressArrow("down")
    await waitUntil(t, "The words of gamma g.")
    expect(t.connects()).toBe(1)
  })

  it("says why a reread of the shown messages failed, and reads them again by its key only while it failed", async () => {
    const t = await drawerTerminal()
    // Wide enough that the border keeps "Not updated" beside a part of the reason.
    t.resize(130, 30)
    const left = 130 - LIST_COLUMNS
    let [reads, reason] = [0, ""]
    t.gamma.queries.outputRange = ({ sessionId, request }) => {
      reads += 1
      if (reason) throw new RuntimeProtocolError({ kind: "internal", message: reason })
      return rangeOf("gamma", sessionId, request)
    }
    const send = (kind: "open" | "asleep") => { t.fed.send(...whole(GAMMA, { state: { kind }, attended: kind === "open" }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 }))) }
    send("open")
    await t.open()
    await downTo(t, 5, "The words of gamma g.")
    t.press("f")
    await t.settled()
    expect(reads).toBe(1)
    reason = `no tree ${"of messages ".repeat(12)}`
    send("asleep")
    await t.settled()
    send("open")
    await t.settled()
    const border = () => t.lines().find((line) => line.includes("Preview · gamma"))?.slice(0, left)
    expect(t.screen()).toContain("The words of gamma g.")
    expect(border()).toContain("Preview · gamma · Not updated: no tree")
    // Only the reason gives way in a narrow pane.
    expect(border()).toMatch(/\.\.\. · ctrl\+f retry ─*╮$/)
    reason = ""
    // The key also reads while the person renames the chat, because the border still names it.
    t.press("e")
    t.press("f")
    await t.settled()
    expect(reads).toBe(3)
    expect(border()).toMatch(/─ Preview · gamma ─/)
    expect(t.screen()).toContain("enter rename")
    t.mockInput.pressEscape()
    await waitUntil(t, "Search")
    t.press("f")
    await t.settled()
    expect(reads).toBe(3)
    // The key read the messages and never reached the search or the transcript's own Find.
    expect(listAt(t)).toBe(left)
  })

  it.each([[120, 30], [80, 30], [44, 30]])("names the chat that Enter opens under the held title, cut so that the frame keeps its lines, at %ix%i", async (width, height) => {
    const t = await drawerTerminal()
    t.resize(width, height)
    t.gamma.queries.outputRange = ({ sessionId, request }) => sessionId === "g" ? rangeOf("gamma", sessionId, request) : new Promise<never>(() => {})
    const title = `Next chat ${"with a long title ".repeat(6)}`.trim()
    t.fed.send(...whole(GAMMA, { state: { kind: "open" }, attended: true }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 4 }), chatLine(GAMMA, "next", { title, lastActiveAt: 3 })))
    await t.open()
    await downTo(t, 5, "The words of gamma g.")
    /** The lines of the pane's frame, and where it starts. */
    const frame = () => { const top = t.lines().findIndex((line) => line.startsWith("╭")); return { top, lines: t.lines().slice(top, t.lines().findIndex((line) => line.startsWith("╰")) + 1) } }
    const before = frame()
    await downTo(t, 1, "opening Next")
    const after = frame()
    expect([after.top, after.lines.length]).toEqual([before.top, before.lines.length])
    expect(after.lines[1]).toBe(before.lines[1])
    expect(after.lines.at(-2)).toMatch(/^│ {2}enter to open Next.*\.\.\., esc to close +│/)
  })

  it("keeps the preview of a project with no tab here until its slow chat is drawn, and connects it only then", async () => {
    const t = await drawerTerminal()
    const { promise: slow, resolve: answer } = Promise.withResolvers<void>()
    t.gamma.setSessions([catalogRow("g", "Gamma chat")])
    t.gamma.queries.outputRange = ({ sessionId, request }) => rangeOf("gamma", sessionId, request)
    t.gamma.queries.outputWindow = async ({ sessionId, request }) => { await slow; return { range: await rangeOf("gamma", sessionId, request.range), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 } }
    t.fed.send(...whole(GAMMA, { state: { kind: "open" }, attended: true }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })))
    await t.open()
    await downTo(t, 5, "The words of gamma g.")
    expect(t.connects()).toBe(1)
    const frames = framesOf(t)
    t.mockInput.pressEnter()
    await t.settled()
    expect(t.projects.places.frontProject()).toBe(GAMMA)
    expect(t.screen()).toContain("Preview · gamma")
    answer()
    await t.settled()
    expect(t.screen()).not.toContain("Preview")
    expect(frames.filter((frame) => !frame.includes("The words of gamma g.") || frame.includes("Search"))).toEqual([])
  })

  it("does not keep the messages of another chat over the chat that Enter opens before its preview arrived", async () => {
    const t = await drawerTerminal()
    t.resize(80, 30)
    t.gamma.setSessions([catalogRow("g", "Gamma chat")])
    t.gamma.queries.outputRange = () => new Promise<never>(() => {})
    t.gamma.queries.outputWindow = () => new Promise<never>(() => {})
    t.fed.send(...whole(GAMMA, { state: { kind: "open" }, attended: true }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })))
    await t.open()
    await downTo(t, 3, "The words of beta same.")
    for (let step = 0; step < 2; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "opening Gamma chat")
    t.mockInput.pressEnter()
    await t.settled()
    expect(t.projects.places.frontProject()).toBe(GAMMA)
    expect(t.screen()).not.toContain("Preview")
    expect(t.screen()).not.toContain("The words of beta same.")
  })

  it.each([{ kind: "asleep" }, { kind: "held", by: "dev" }, { kind: "failed", error: "The folder is gone." }] as const)("keeps the messages of a chat whose project is $kind, and reads them again once it is open", async (state) => {
    const t = await drawerTerminal()
    let reads = 0
    t.gamma.queries.outputRange = ({ sessionId, request }) => { reads += 1; return rangeOf("gamma", sessionId, request) }
    const send = (next: typeof state | { readonly kind: "open" }) => { t.fed.send(...whole(GAMMA, { state: next, attended: next.kind === "open" }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 }))) }
    send({ kind: "open" })
    await t.open()
    await downTo(t, 5, "The words of gamma g.")
    send(state)
    await t.settled()
    expect(t.screen()).toContain("The words of gamma g.")
    expect(t.screen()).toContain("Preview · gamma · out of date")
    expect(reads).toBe(1)
    send({ kind: "open" })
    await t.settled()
    expect(t.screen()).toContain("The words of gamma g.")
    expect(t.screen()).not.toContain("out of date")
    expect([reads, t.connects()]).toEqual([2, 1])
  })

  /** Where the preview's frame starts, its height, and its lines with words. */
  const paneFrame = (t: Awaited<ReturnType<typeof drawerTerminal>>) => {
    const lines = t.lines()
    const top = lines.findIndex((line) => line.startsWith("╭"))
    const rows = lines.slice(top, lines.findIndex((line) => line.startsWith("╰")) + 1)
    return { place: [top, rows.length], words: rows.slice(1, -1).map((line) => line.slice(1, line.indexOf("│", 1)).trim()).filter(Boolean).join(" | ") }
  }
  /** Whether the pane's fact of what Enter does can be read. */
  const saysEnter = (t: Awaited<ReturnType<typeof drawerTerminal>>) => t.captureSpans().lines.some(({ spans }) => spans.some(({ text, attributes }) => /^ *Enter (makes|puts|completes)/.test(text) && (attributes & TextAttributes.HIDDEN) === 0))

  it.each((["search", "page"] as const).flatMap((where) => [[where, 120], [where, 44]] as const))("says beside an offer on the %s in %i columns only what its keys do while the offers are read again", async (where, width) => {
    const again = Promise.withResolvers<void>()
    let reads = 0
    const offers: ProjectOffers = {
      read: async () => { if (++reads === 2) await again.promise; return [{ kind: "new", id: `d${reads}`, name: "data", folder: "~/data" }] },
      add: async () => ({ kind: "refused", reason: "Close it there." }),
    }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers } })
    t.resize(width, 30)
    await t.open()
    await t.mockInput.typeText("dat")
    await t.settled()
    // The row above the offer searches the messages of more projects.
    await downTo(t, 2, "enter to add")
    if (where === "search") { t.press("a"); await t.settled() }
    const before = paneFrame(t)
    expect(before.words).toMatch(/ \| enter to add, esc to close$/)
    expect(saysEnter(t)).toBe(true)
    // A refused offer can have expired, so the other place reads the offers again.
    t.mockInput.pressEnter()
    await waitUntil(t, "Close it there.")
    if (where === "search") await click(t, "← Add project")
    else t.press("a")
    await t.settled()
    expect(reads).toBe(2)
    expect(paneFrame(t).words).toMatch(/data \| esc to close$/)
    expect(paneFrame(t).place).toEqual(before.place)
    expect(saysEnter(t)).toBe(false)
    again.resolve()
    await t.settled()
    expect(paneFrame(t)).toEqual(before)
    expect(saysEnter(t)).toBe(true)
  })

  it.each([120, 44])("says beside a folder in %i columns that Enter checks an edited path, and nothing of Enter while the lookup runs", async (width) => {
    const lookups: PromiseWithResolvers<void>[] = []
    const offers: ProjectOffers = {
      read: async () => [],
      folders: async () => {
        const lookup = Promise.withResolvers<void>()
        lookups.push(lookup)
        await lookup.promise
        return { heading: "Create new project", folders: ["one", "two"].map((name) => ({ kind: "new", id: name, name, folder: `~/s/${name}` })) }
      },
      add: async () => { throw new Error("nothing was chosen") },
    }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers } })
    t.resize(width, 30)
    await t.open()
    t.press("a")
    await t.mockInput.typeText("~/s/")
    t.mockInput.pressTab()
    await t.settled()
    lookups[0]?.resolve()
    await t.settled()
    const before = paneFrame(t)
    expect(before.words).toMatch(/ \| enter to add, esc to close$/)
    for (const [index, letter] of ["o", "n"].entries()) {
      await t.mockInput.typeText(letter)
      await t.settled()
      expect(paneFrame(t).words).toMatch(/^one \| enter to check the folder(, | \| )esc to close$/)
      expect(paneFrame(t).place).toEqual(before.place)
      expect(saysEnter(t)).toBe(false)
      expect(lookups).toHaveLength(index + 1)
      t.mockInput.pressEnter()
      await t.settled()
      expect(lookups).toHaveLength(index + 2)
      expect(paneFrame(t).words).toMatch(/^one \| esc to close$/)
      expect(paneFrame(t).place).toEqual(before.place)
    }
    lookups.at(-1)?.resolve()
    await t.settled()
    expect(paneFrame(t)).toEqual(before)
  })
})
