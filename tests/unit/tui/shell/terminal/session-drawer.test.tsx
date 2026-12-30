/** @jsxImportSource @opentui/solid */
import { sep } from "node:path"
import { describe, expect, it } from "bun:test"
import type { ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import { RuntimeProtocolError } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { fakeAccountProjects } from "../../../../helpers/account-projects.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { detailView } from "../../../../helpers/runtime-views.js"
import { accountFeed, ALPHA, BETA, chatLine, focusedPrompts, GAMMA, handed, opens, presence, terminals, type TestTerminal, waitUntil, whole } from "./_terminal-shell-fixtures.js"
import { drawerTerminals, LIST_LEFT, listAt, rangeOf } from "./_session-drawer-fixtures.js"

const terminal = terminals()
const drawerTerminal = drawerTerminals(terminal)

describe("the session list as a drawer", () => {
  it("extends the typed folder on Tab even when Enter offers an ancestor", async () => {
    const offers: ProjectOffers = {
      read: async () => [],
      folders: async () => ({ heading: "Projects", folders: [{ kind: "used", id: "known", name: "code", folder: "~/code" }] }),
      add: async () => { throw new Error("Tab must not open a project") },
    }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers } })
    await t.open()
    t.press("a")
    await t.mockInput.typeText("~/code/src")
    t.mockInput.pressTab()
    await t.settled()
    expect(t.lines()[2]).toContain(`~/code/src${sep}`)
    t.mockInput.pressTab()
    await t.settled()
    t.mockInput.pressTab()
    await t.settled()
    expect(t.lines()[2]).toContain(`~/code/src${sep}`)
  })

  it("resolves paths only on demand and does not start a session after leaving an opening folder", async () => {
    const paths: string[] = []
    const opening = Promise.withResolvers<{ kind: "added"; project: string }>()
    const chosen: string[] = []
    const offers: ProjectOffers = {
      read: async () => [],
      folders: async (path) => {
        paths.push(path)
        if (path.endsWith(sep)) return { heading: "Projects", folders: [
          { kind: "used", name: "code", id: "full" },
          { kind: "new", name: "site", id: "child", completion: true, folder: "~/code/site" },
        ] }
        return path === `~${sep}co` ? { heading: "Folders", folders: [{ kind: "new", name: "code", folder: "~/code", id: "c", completion: true }] }
          : { heading: "Which folder?", folders: [
            { kind: "new", name: "code", id: "repo", means: "Whole repository" },
            { kind: "new", name: "site", id: "only", means: "Only this folder" },
          ] }
      },
      add: async ({ id }) => {
        chosen.push(id)
        return id === "full" ? { kind: "refused", reason: "Folder is busy." } : opening.promise
      },
    }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers }, drafts: true })
    await t.open()
    t.press("a")
    await t.mockInput.typeText("~")
    t.mockInput.pressTab()
    await t.mockInput.typeText("co")
    expect(paths).toEqual([])
    t.mockInput.pressTab()
    await waitUntil(t, `~/code${sep}`)
    t.mockInput.pressEnter()
    await waitUntil(t, "Folder is busy.")
    expect(chosen.splice(0)).toEqual(["full"])
    await t.mockInput.typeText("site")
    t.mockInput.pressEnter()
    await waitUntil(t, "Whole repository")
    expect(paths.map((path) => path.replaceAll("\\", "/"))).toEqual(["~/co", "~/code/", "~/code/site"])
    expect(chosen).toEqual([])
    t.mockInput.pressArrow("down")
    t.mockInput.pressEnter()
    await waitUntil(t, "Opening…")
    expect(chosen).toEqual(["only"])
    t.mockInput.pressEscape()
    await t.settled()
    opening.resolve({ kind: "added", project: BETA })
    await t.settled()
    expect(t.projects.places.frontProject()).toBe(ALPHA)
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha draft"])
  })

  it("opens a large project by click, keeps Back in place, and restores the exact scrolled overview", async () => {
    const offers: ProjectOffers = { read: async () => [], add: async () => ({ kind: "added", project: BETA }) }
    const t = await drawerTerminal({ settings: { sessionListPreview: 10 }, account: { ...fakeAccountProjects().service, offers } })
    t.resize(120, 22)
    const chats = Array.from({ length: 212 }, (_, i) => chatLine(BETA, i === 0 ? "same" : `s${i}`, { title: `Record ${i}`, lastActiveAt: 500 - i }))
    t.fed.send(...chats)
    await t.open()
    const rowOf = (label: string) => t.lines().findIndex((line) => line.slice(LIST_LEFT).includes(label))
    for (let i = 0; i < 32 && rowOf("View all 212") < 0; i++) {
      await t.mockMouse.scroll(85, 8, "down")
      await t.settled()
    }
    const line = rowOf("View all 212")
    expect(line, t.screen()).toBeGreaterThan(2)
    await t.mockMouse.click(75, line)
    await waitUntil(t, "The words of beta s10.")
    expect(t.lines()[1]).toContain("← beta  212 sessions")
    expect(t.screen()).not.toContain("Add project")
    await t.mockInput.typeText("21")
    t.mockInput.pressArrow("left")
    await t.mockInput.typeText("0")
    await waitUntil(t, "The words of beta s201.")
    expect(t.screen()).toContain("esc close")
    expect(t.screen()).toContain("esc to close")
    expect(t.lines()[1]).toContain("← beta  212 sessions")
    t.mockInput.pressBackspace()
    t.mockInput.pressBackspace()
    await t.mockInput.typeText("z")
    await waitUntil(t, "No sessions match")
    expect(t.lines()[1]).toMatch(/← beta  212 sessions +\+ +x/)
    expect(t.screen()).toContain("ctrl+n new in beta")
    const frames: number[] = []
    const capture = () => { if (listAt(t) !== undefined && rowOf("← beta  212 sessions") < 0) frames.push(rowOf(">   View all 212 ›")) }
    t.renderer.on("frame", capture)
    await t.mockMouse.click(75, 1)
    await t.settled()
    t.renderer.off("frame", capture)
    expect(frames[0]).toBe(line)
    expect(rowOf(">   View all 212 ›"), t.screen()).toBe(line)
    expect(t.screen()).toContain("enter view all")
    t.mockInput.pressEnter()
    await waitUntil(t, "The words of beta s10.")
    for (let i = 0; i < 12; i++) await t.mockMouse.scroll(85, 8, "down")
    await t.settled()
    expect(t.lines()[1]).toContain("← beta  212 sessions")
    const record = t.lines().slice(8, 10).join("").match(/Record (\d+)/)?.[1]
    expect(record).toBeDefined()
    await t.mockMouse.click(75, rowOf(`Record ${record}`))
    await waitUntil(t, `The words of beta s${record}.`)
    t.mockInput.pressArrow("left")
    await t.settled()
    expect(rowOf(">   View all 212 ›")).toBe(line)
    t.mockInput.pressEnter()
    await waitUntil(t, "← beta  212 sessions")
    t.resize(80, 24)
    await t.settled()
    expect(t.lines()[1]).toContain("← beta  212 sessions")
    for (let step = 0; step < 11; step++) t.mockInput.pressArrow("up")
    await waitUntil(t, "The words of beta s211.")
    expect(t.screen()).toContain(">   Record 211")
    expect(t.screen()).toContain("esc close")
    await t.mockInput.typeText("211")
    t.press("s")
    await t.settled()
    expect(t.screen()).not.toContain("← beta  212 sessions")
    expect(focusedPrompts(t.renderer.root)).toEqual([""])
  })

  it("shows a chat without a tab under the cursor to read only, changes nothing by it, and closes the drawer with Escape", async () => {
    const t = await drawerTerminal({ drafts: true })
    t.renderer.emit("focus")
    await t.settle()
    const place = t.projects.places.front()
    await t.open()
    const counts = () => [t.alpha, t.beta].map(({ commands }) => commands.filter(({ type }) => type !== "chat.presence").length)
    const before = counts()
    expect(presence(t.alpha.commands)).toEqual(["same"])
    t.mockInput.pressArrow("down")
    await waitUntil(t, "The words of alpha older.")
    expect(t.screen()).toContain("Preview · alpha")
    expect(t.screen()).toContain("enter to open, esc to close")
    expect(t.screen()).not.toContain("alpha draft")
    // Output that arrives in the hidden chat is unread until the person is back.
    expect(presence(t.alpha.commands)).toEqual(["same", "none"])
    expect(presence(t.beta.commands)).toEqual([])
    expect(counts()).toEqual(before)
    expect(t.projects.places.front()).toEqual(place)
    expect(t.projects.places.tabs()).toHaveLength(2)
    expect(t.connects()).toBe(1)
    t.mockInput.pressEscape()
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    expect(t.screen()).toContain("The words of alpha same.")
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha draft"])
    expect(presence(t.alpha.commands)).toEqual(["same", "none", "same"])
  })

  it("switches to the tab of the chat under the cursor beside the list, previews only a chat without one, and stays there after Escape", async () => {
    const t = await drawerTerminal({ drafts: true })
    t.renderer.emit("focus")
    await t.open()
    const frontOf = () => { const { project, target } = t.projects.places.front(); return `${project === ALPHA ? "alpha" : "beta"} ${target?.kind === "session" ? target.sessionId : ""}` }
    // The bar marks the two chats with a tab and not the one without.
    const barred = () => t.lines().map((line) => line.slice(LIST_LEFT)).filter((line) => line[1] === "▎").map((line) => line.slice(4).trim().split("  ")[0])
    expect(barred()).toEqual(["Alpha chat", "Beta chat"])
    await downTo(t, 1, "The words of alpha older.")
    expect([t.screen().includes("Preview · alpha"), frontOf()]).toEqual([true, "alpha same"])
    await downTo(t, 2, "The words of beta same.")
    expect([t.screen().includes("Preview"), frontOf(), listAt(t)]).toEqual([false, "beta same", LIST_LEFT])
    expect([presence(t.alpha.commands), presence(t.beta.commands)]).toEqual([["same", "none"], []])
    t.mockInput.pressEscape()
    await t.settled()
    expect([listAt(t), frontOf()]).toEqual([undefined, "beta same"])
    expect(focusedPrompts(t.renderer.root)).toEqual(["beta draft"])
    expect(presence(t.beta.commands)).toEqual(["same"])
    t.press("o")
    await waitUntil(t, "The words of alpha same.")
    expect(frontOf()).toBe("alpha same")
  })

  it("switches to no tab by its opening alone", async () => {
    const t = await drawerTerminal()
    // The list does not show the chat in front, so the cursor starts on the first row, which has a tab.
    const front = { project: ALPHA, target: { kind: "session", sessionId: "unlisted" } } as const
    t.projects.places.setFront(front)
    await t.settled()
    await t.open()
    expect(t.lines().find((line) => line[LIST_LEFT] === ">")).toContain("▎  Alpha chat")
    expect(t.projects.places.front()).toEqual(front)
    expect(t.screen()).not.toContain("Preview")
  })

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
    await waitUntil(t, "Preview unavailable")
    expect(t.screen()).toContain("Preview · gamma · unavailable")
    t.mockInput.pressArrow("down")
    await waitUntil(t, "The words of gamma g.")
    expect(t.connects()).toBe(1)
  })

  it("goes to the chat with Enter in one step, and gives it the text that comes in the same instant", async () => {
    const t = await drawerTerminal({ drafts: true })
    await t.open()
    for (let step = 0; step < 3; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "The words of beta same.")
    const frames: string[] = []
    t.renderer.on("frame", () => { frames.push(t.screen()) })
    t.renderer.stdin.emit("data", Buffer.from("\rhi "))
    await t.settled()
    await waitUntil(t, "beta hi draft")
    // The list is gone in the first frame, and the preview stands until its chat is drawn.
    for (const frame of frames) {
      expect(frame).not.toContain("Search")
      expect(frame).toContain("The words of beta same.")
      expect(frame).not.toContain("The words of alpha same.")
    }
    expect(t.projects.capture().find((place) => place.project === ALPHA)?.drafts.same?.text).toBe("alpha draft")
  })

  it("stays where it is and says why when a chat cannot open", async () => {
    const t = await drawerTerminal()
    await t.open()
    t.fed.send(...whole(GAMMA, { state: { kind: "held", by: "dev" } }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })))
    for (let step = 0; step < 5; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, "Nothing here can open while gamma is open")
    t.mockInput.pressEnter()
    await waitUntil(t, "! gamma is open in the dev Flywheel.")
    expect(listAt(t)).toBe(LIST_LEFT)
    expect(t.projects.places.front()).toEqual({ project: ALPHA, target: { kind: "session", sessionId: "same" } })
  })

  const downTo = async (t: Awaited<ReturnType<typeof drawerTerminal>>, steps: number, text: string): Promise<void> => {
    for (let step = 0; step < steps; step++) t.mockInput.pressArrow("down")
    await waitUntil(t, text)
  }
  const framesOf = (t: TestTerminal): string[] => {
    const frames: string[] = []
    t.renderer.on("frame", () => { frames.push(t.screen()) })
    return frames
  }

  it("is never at the hidden chat again on the way to the chat that Enter opens", async () => {
    const t = await drawerTerminal()
    t.renderer.emit("focus")
    await t.open()
    await downTo(t, 1, "The words of alpha older.")
    t.mockInput.pressEnter()
    await t.settled()
    expect(presence(t.alpha.commands)).toEqual(["same", "none", "older"])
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

  it.each([{ width: 120, steps: 0 }, { width: 80, steps: 0 }, { width: 80, steps: 1 }])("goes from the list at $width columns to a chat $steps rows down without another read of its preview or another frame of the list", async ({ width, steps }) => {
    const t = await drawerTerminal()
    t.resize(width, 30)
    await t.open()
    const words = `The words of alpha ${steps === 0 ? "same" : "older"}.`
    await downTo(t, steps, words)
    const reads = () => t.alpha.asked.filter((kind) => kind === "outputRange").length
    const before = reads()
    const frames = framesOf(t)
    t.mockInput.pressEnter()
    await t.settled()
    expect(reads()).toBe(before)
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.filter((frame) => frame.includes("Search") || frame.includes("Loading") || !frame.includes(words))).toEqual([])
    expect(t.screen()).not.toContain("Preview")
  })

  it("keeps the search and the cursor when the chat of a row is gone, says so, and drops the text that came with Enter", async () => {
    const t = await drawerTerminal({ drafts: true })
    t.fed.send(chatLine(ALPHA, "gone", { title: "Deleted chat", lastActiveAt: 6 }))
    await t.open()
    await t.mockInput.typeText("deleted")
    await waitUntil(t, "Deleted chat")
    t.renderer.stdin.emit("data", Buffer.from("\rQZ"))
    await waitUntil(t, "Session gone no longer exists")
    await t.settled()
    expect(t.lines()[1]).toContain("deleted ")
    expect(t.lines().find((line) => line.includes("Deleted chat") && line.includes(">"))).toBeDefined()
    expect(t.projects.places.front()).toEqual({ project: ALPHA, target: { kind: "session", sessionId: "same" } })
    await t.mockInput.typeText("x")
    await t.settled()
    expect(t.lines()[1]).toContain("deletedx")
  })

  it.each([{ tab: "has a tab", project: BETA, steps: 3 }, { tab: "has none", project: GAMMA, steps: 5 }])("returns to the chat before when a project that $tab refuses to start, says why, and gives the keys back", async ({ project, steps }) => {
    const fed = accountFeed()
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.outputWindow = async ({ sessionId, request }) => ({ range: await rangeOf("alpha", sessionId, request.range), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 })
      beta.queries.snapshot = () => new Promise<never>(() => {})
    }, handed, fed.feed)
    t.gamma.queries.snapshot = () => new Promise<never>(() => {})
    fed.send(...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { title: "Alpha chat", lastActiveAt: 9 }), chatLine(ALPHA, "older", { lastActiveAt: 8 })),
      ...whole(BETA, { lastUsedAt: 5 }, chatLine(BETA, "same", { title: "Beta chat", lastActiveAt: 7 })), ...whole(GAMMA, {}, chatLine(GAMMA, "same", { title: "Gamma chat", lastActiveAt: 3 })), { kind: "ready" })
    await t.settle()
    const before = t.projects.places.front()
    const tabs = t.projects.places.tabs().length
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Search")
    // Enter comes before the cursor rests, so a chat with a tab is not in front yet.
    t.renderer.stdin.emit("data", Buffer.from(`${"\x1b[B".repeat(steps)}\rQZ`))
    await t.settle()
    expect(t.projects.places.frontProject()).toBe(project)
    const refusing = project === BETA ? t.beta : t.gamma
    refusing.fault()
    await waitUntil(t, "the disk sleeps")
    expect(t.projects.places.front()).toEqual(before)
    expect(t.projects.places.tabs()).toHaveLength(tabs)
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha draft"])
    await t.mockInput.typeText("k")
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Search")
    expect(t.projects.capture().flatMap(({ drafts }) => Object.values(drafts).map(({ text }) => text)).filter((text) => text.includes("QZ"))).toEqual([])
  })

  it("lets the person leave a project that takes long to start, and gives what they type next to where they went", async () => {
    const t = await drawerTerminal({ drafts: true })
    t.gamma.queries.snapshot = () => new Promise<never>(() => {})
    await t.open()
    await downTo(t, 5, "Opening this session starts gamma.")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.projects.places.frontProject()).toBe(GAMMA)
    await t.mockInput.typeText("lost")
    t.press("s")
    await t.mockInput.typeText("older")
    await waitUntil(t, "Older alpha chat")
    expect(t.lines()[1]).toContain("older")
  })

  it("holds the keys of the first open in each project until the list is there", async () => {
    const t = await drawerTerminal({ drafts: true })
    await t.open()
    t.press("s")
    await t.settled()
    t.mockInput.pressTab()
    await waitUntil(t, "The words of beta same.")
    t.renderer.stdin.emit("data", Buffer.from("\x13QZ"))
    await waitUntil(t, "QZ")
    await t.settled()
    expect(t.lines()[1]).toContain("QZ")
    expect(focusedPrompts(t.renderer.root)).toEqual([])
    t.mockInput.pressEscape()
    await t.settled()
    expect(focusedPrompts(t.renderer.root)).toEqual(["beta draft"])
  })

  it("gives the text that comes with Enter on an exact session id to the session that it names", async () => {
    const offers: ProjectOffers = { read: async () => [], add: async () => ({ kind: "added", project: BETA }) }
    const t = await drawerTerminal({ account: { ...fakeAccountProjects().service, offers } })
    const id = "0a1b2c3d4e5f"
    const detail = Promise.withResolvers<void>()
    t.alpha.queries.sessionDetail = async () => { await detail.promise; return { view: detailView(catalogRow(id, "Named by id")) } }
    await t.open()
    await t.mockInput.typeText(id)
    await t.settled()
    t.renderer.stdin.emit("data", Buffer.from("\rQZ"))
    await t.settled()
    expect(t.lines()[1]).toContain(`${id} `)
    detail.resolve()
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    expect(t.projects.places.front()).toEqual({ project: ALPHA, target: { kind: "session", sessionId: id } })
    expect(focusedPrompts(t.renderer.root)).toEqual(["QZ"])
  })

  it("counts quick presses of ctrl+o from their press, however long the first chat takes to open", async () => {
    const t = await drawerTerminal()
    const go = async (id: string) => { t.projects.places.setFront({ project: ALPHA, target: { kind: "session", sessionId: id } }); await t.settled() }
    await go("older")
    t.projects.places.setFront({ project: BETA, target: { kind: "session", sessionId: "same" } })
    await waitUntil(t, "The words of beta same.")
    // Beta was in front last, then older, then same. The catalog leaves out beta's chat, so its open waits for the detail.
    await go("same")
    const slow = Promise.withResolvers<void>()
    t.beta.setSessions([])
    await t.settle()
    t.beta.queries.sessionDetail = async () => { await slow.promise; return { view: detailView(catalogRow("same", "Beta chat")) } }
    t.press("o")
    await Bun.sleep(5)
    t.press("o")
    await Bun.sleep(1010)
    slow.resolve()
    await t.settled()
    expect(t.projects.places.front()).toEqual({ project: ALPHA, target: { kind: "session", sessionId: "older" } })
  })

  it("keeps its side and its rest while the project in front has no settings yet or failed", async () => {
    const t = await drawerTerminal({ settings: { sessionListSide: "left", reduceMotion: true } })
    t.gamma.queries.snapshot = () => new Promise<never>(() => {})
    t.projects.ensure(GAMMA)
    t.projects.places.setFront({ project: GAMMA, target: { kind: "session", sessionId: "g" } })
    await t.settle()
    const edges = new Set<number | undefined>()
    t.renderer.on("frame", () => { edges.add(listAt(t)) })
    t.press("s")
    await waitUntil(t, "Search")
    edges.delete(undefined)
    expect([...edges]).toEqual([0])
    t.mockInput.pressArrow("right")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
  })

  it("gives the keys that arrive while its code loads to the list, in their order", async () => {
    const t = await drawerTerminal()
    t.press("s")
    await t.mockInput.typeText("beta")
    await waitUntil(t, "Search".replace("Search", "Beta chat"))
    await t.settled()
    expect(t.lines()[1]).toContain("beta")
    t.mockInput.pressEscape()
    await t.settled()
    expect(focusedPrompts(t.renderer.root)).toEqual([""])
  })

  it("opens and closes with the arrows only from an empty message box and an empty search", async () => {
    const t = await drawerTerminal()
    await t.mockInput.typeText("ab")
    t.mockInput.pressArrow("right")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    t.mockInput.pressBackspace()
    t.mockInput.pressBackspace()
    await t.settled()
    t.mockInput.pressArrow("right")
    await waitUntil(t, "Search")
    await t.settled()
    await t.mockInput.typeText("al")
    t.mockInput.pressArrow("left")
    await t.settled()
    expect(t.lines()[1]).toContain("al")
    expect(t.screen()).toContain("enter open")
    t.mockInput.pressArrow("right")
    t.mockInput.pressBackspace()
    t.mockInput.pressBackspace()
    await t.settled()
    // In the rename fields the arrow moves the caret.
    t.press("e")
    await waitUntil(t, "Terminal tab title")
    t.mockInput.pressArrow("left")
    await t.settled()
    expect(t.screen()).toContain("Terminal tab title")
    t.mockInput.pressEscape()
    await t.settled()
    t.mockInput.pressArrow("left")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
  })

  it("opens with a click on the count, closes with a click beside it and with the x, and not with a drag", async () => {
    const t = await drawerTerminal()
    const at = (text: string) => { const row = t.lines().findIndex((line) => line.includes(text)); return [(t.lines()[row] ?? "").indexOf(text), row] as const }
    await t.mockMouse.click(...at("sessions"))
    await waitUntil(t, "Search")
    await t.settled()
    expect(listAt(t)).toBe(LIST_LEFT)
    await t.mockMouse.drag(4, 12, 20, 12)
    await t.settled()
    expect(listAt(t)).toBe(LIST_LEFT)
    await t.mockMouse.click(30, 15)
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    await t.open()
    await t.mockMouse.click(117, 1)
    await t.settled()
    expect(listAt(t)).toBeUndefined()
  })

  it("only closes with a click over a control of the chat, and still scrolls and selects beside it", async () => {
    const t = await drawerTerminal()
    const front = t.projects.places.front()
    await t.open()
    for (const [column, row] of [[(t.lines()[1] ?? "").indexOf("+"), 1], [(t.lines()[1] ?? "").indexOf("Beta chat"), 1]] as const) {
      await t.mockMouse.click(column, row)
      await t.settled()
      expect(listAt(t)).toBeUndefined()
      expect([opens(t.alpha.commands), t.projects.places.tabs().length, t.projects.places.front()]).toEqual([0, 2, front])
      await t.open()
    }
    const row = t.lines().findIndex((line) => line.includes("The words of alpha same."))
    const column = (t.lines()[row] ?? "").indexOf("words")
    await t.mockMouse.pressDown(column, row)
    await t.mockMouse.moveTo(column + 5, row)
    await t.mockMouse.moveTo(column + 8, row)
    expect(t.renderer.getSelection()?.getSelectedText()).toStartWith("words of")
    await t.mockMouse.release(column + 8, row)
    await t.settled()
    expect(listAt(t)).toBe(LIST_LEFT)
    const long = Array.from({ length: 80 }, (_, line) => `Line ${line} of the long chat.`).join("\n\n")
    t.alpha.queries.outputWindow = async ({ request }) => ({ range: await rangeOf("alpha", "older", request.range, long), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 })
    t.press("s")
    await t.settled()
    t.projects.places.setFront({ project: ALPHA, target: { kind: "session", sessionId: "older" } })
    await waitUntil(t, "Line 79 of")
    await t.open()
    expect(t.screen()).toContain("Line 79 of")
    for (let turn = 0; turn < 10; turn++) await t.mockMouse.scroll(20, 10, "up")
    await t.settled()
    expect(t.screen()).not.toContain("Line 79 of")
    expect(t.screen()).toMatch(/Line \d+ of/)
    expect(listAt(t)).toBe(LIST_LEFT)
  })

  it("goes back to the last chat with ctrl+o and on to the next that waits with ctrl+l, also from the list", async () => {
    const t = await drawerTerminal()
    t.press("o")
    await waitUntil(t, "No earlier session to go back to")
    t.press("l")
    await waitUntil(t, "No other session needs you")
    t.mockInput.pressTab()
    await waitUntil(t, "The words of beta same.")
    // A terminal without the enhanced key protocol sends the control byte alone.
    t.renderer.stdin.emit("data", Buffer.from("\x0f"))
    await waitUntil(t, "The words of alpha same.")
    t.fed.send(chatLine(BETA, "same", { title: "Beta chat", lastActiveAt: 7, question: { openedAt: 5 } }))
    await t.open()
    t.press("l")
    await waitUntil(t, "The words of beta same.")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    expect(t.projects.places.frontProject()).toBe(BETA)
  })

  it("keeps a chat's preview, its tab, and its place for ctrl+o when its project's folder gets another name", async () => {
    const t = await drawerTerminal()
    const other = chatLine(BETA, "other", { title: "Beta chat without a tab", lastActiveAt: 6 })
    t.beta.setSessions([catalogRow("same", "Beta chat"), catalogRow("other", "Beta chat without a tab")])
    t.fed.send(other)
    t.mockInput.pressTab()
    await waitUntil(t, "The words of beta same.")
    t.mockInput.pressTab()
    await waitUntil(t, "The words of alpha same.")
    await t.open()
    await downTo(t, 4, "Preview · beta")
    await waitUntil(t, "The words of beta other.")
    const reads = () => t.beta.asked.filter((kind) => kind === "outputRange").length
    const before = reads()
    t.fed.send(...whole(BETA, { root: "/scratch/renamed", state: { kind: "open" }, attended: true, lastUsedAt: 5 }, chatLine(BETA, "same", { title: "Beta chat", lastActiveAt: 7 }), other))
    await t.settled()
    expect(t.screen()).toContain("The words of beta other.")
    expect(reads()).toBe(before)
    t.press("o")
    await t.settled()
    expect(listAt(t)).toBeUndefined()
    expect(t.projects.places.front()).toEqual({ project: BETA, target: { kind: "session", sessionId: "same" } })
    expect([t.projects.places.tabs().length, t.connects()]).toEqual([2, 1])
  })

  it("says why chats wait to join a project, and asks over the list whether the other Flywheel has ended", async () => {
    const account = fakeAccountProjects()
    const t = await drawerTerminal({ account: account.service })
    // The terminal asks about the folder of each project that it opens.
    for (const _asked of account.requests) await account.answer({ kind: "about" })
    t.fed.send(...whole(GAMMA, { waiting: { count: 3, since: 7, running: false } }, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })))
    await t.open()
    await downTo(t, 6, "Enter asks whether the other Flywheel has ended.")
    expect(t.screen()).toContain("enter to join the sessions, esc to close")
    t.mockInput.pressEnter()
    await waitUntil(t, "Has the other Flywheel ended?")
    expect(listAt(t)).toBe(LIST_LEFT)
    t.mockInput.pressArrow("up")
    t.mockInput.pressEnter()
    await t.settle()
    expect(account.requests.at(-1)).toEqual({ kind: "join-waiting", project: GAMMA, since: 7 })
    await account.answer({ kind: "done", project: GAMMA })
    await t.settled()
    expect(t.screen()).not.toContain("Has the other Flywheel ended?")
    expect(listAt(t)).toBe(LIST_LEFT)
  })
})
