import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"

import { READY_PROMPT } from "../../../scripts/uat/tmux-driver.js"
import { claimHeadlessProjectExecution, ProjectHeldError } from "../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { createTerminalProjects, TERMINAL_COLUMNS, type TerminalPane } from "./_terminal-projects.js"
import { projectFolders } from "../../helpers/directories.js"

// The Sessions list of one terminal over the projects of a real account
// service, under an isolated home. The service closes a project soon after
// its last client left, so a project with no tab and no work is asleep.

const NAMES = ["alpha", "beta", "gamma"] as const
type Name = typeof NAMES[number]
const env = { FLYWHEEL_PROJECT_IDLE_TIMEOUT_SECONDS: "0.5" }
/** The columns of the list, at the right of the terminal. */
const LIST_COLUMNS = 50

const isOpen = (screen: string): boolean => screen.includes("esc close")
const isRenaming = (screen: string): boolean => screen.includes("Terminal tab title")
/** Whether the list stands in its place, after its slide. */
const hasArrived = (screen: string): boolean => isOpen(screen) && screen.split("\n").some((line) => line.indexOf("Search") === TERMINAL_COLUMNS - LIST_COLUMNS + 3)
/** The rows of the list without its footer and its blank lines, each with the lines that go on under its title. */
const listRows = (screen: string): string[] => screen.split("\n").map((line) => line.slice(TERMINAL_COLUMNS - LIST_COLUMNS).trimEnd())
  // The chat border can reach one column into the capture on the last frame of the slide.
  .filter((line) => line !== "" && line !== "─" && !/ctrl\+|enter |esc close/.test(line))
  .join("\n").replace(/\n {4}(?!Chat )/g, " ").split("\n")
const chatsOf = (screen: string, project: Name): string[] => {
  const rows = listRows(screen)
  const from = rows.findIndex((row) => new RegExp(`^[ >] ${project}\\b`).test(row) && row.endsWith("+ New"))
  if (from < 0) return []
  const until = rows.findIndex((row, index) => index > from && row.endsWith("+ New"))
  return rows.slice(from + 1, until < 0 ? undefined : until).map((row) => row.trim())
}

describe.skipIf(process.platform === "win32")("the Sessions list of a terminal with three projects", () => {
  let home: Awaited<ReturnType<typeof createTerminalProjects>>
  let pane: TerminalPane

  const chatsOnDisk = (name: Name): number => fs.readdirSync(path.join(home.rootOf(name), ".flywheel", "sessions")).length

  async function openList(): Promise<string> {
    pane.keys("C-s")
    return await pane.until("the list", hasArrived)
  }
  async function closeList(): Promise<void> {
    pane.keys("Escape")
    await pane.until("the list closed", (screen) => !isOpen(screen))
  }
  async function nextTab(): Promise<void> {
    const from = pane.title()
    pane.keys("Tab")
    await pane.until("another tab", () => pane.title() !== from)
  }
  /** Claims a project as a headless run does. The service lets go of a project a moment after its executor ended. */
  async function claimOnceReleased(name: Name): Promise<() => void> {
    for (let attempt = 0; ; attempt++) {
      try { return await claimHeadlessProjectExecution(projectFolders(home.rootOf(name))) } catch (error) {
        if (!(error instanceof ProjectHeldError) || attempt === 100) throw error
        await Bun.sleep(50)
      }
    }
  }
  /** Moves the cursor to a matching row. */
  async function select(text: string): Promise<string> {
    for (let step = 0; step < 60; step++) {
      const screen = pane.capture()
      const rows = listRows(screen)
      const at = rows.findIndex((row) => row.startsWith(">"))
      if (at >= 0 && rows[at]?.includes(text)) return screen
      pane.keys("Down")
      await Bun.sleep(80)
    }
    throw new Error(`no row ${text}:\n${pane.capture()}`)
  }

  beforeAll(async () => {
    home = await createTerminalProjects(NAMES)
    for (const name of NAMES) {
      const first = home.open({ project: name, env })
      const say = async (text: string, seen: string, title?: string): Promise<void> => {
        await first.submit(text)
        await first.until(seen, (screen) => screen.includes(seen) && (title === undefined || first.title() === title))
      }
      await first.until("the prompt", (screen) => screen.includes(READY_PROMPT))
      await say(`rows ${name}`, `${name} row 60`, `Chat ${name}`)
      if (name !== "alpha") {
        first.keys("C-n")
        await first.until("a new chat", (screen) => screen.includes("Flywheel (v"))
        if (name === "beta") await say("stream busy", "busy row 03", "Chat busy")
        else await say("rows spare", "spare row 60", "Chat spare")
      }
      first.close()
    }
    pane = home.open({ project: "alpha", env })
    await pane.until("the prompt", (screen) => screen.includes(READY_PROMPT))
  }, 180_000)

  // The key that opens the list closes an open one, so a case that failed must leave none to the next.
  afterEach(async () => {
    if (isRenaming(pane.capture())) {
      pane.keys("Escape")
      await pane.until("the rename ended", (screen) => !isRenaming(screen))
    }
    if (isOpen(pane.capture())) await closeList()
  }, 60_000)

  afterAll(async () => { await home.close() }, 60_000)

  test("shows a working chat above the projects, then the chats by project, with the one in front first, and a project that is asleep", async () => {
    await openList()
    const screen = await pane.until("gamma asleep", (shown) => /gamma +asleep/.test(shown) && chatsOf(shown, "beta").length === 1 && chatsOf(shown, "gamma").length === 2)
    expect(listRows(screen).find((row) => row.endsWith("+ New"))?.trim()).toMatch(/^alpha +Color +\+ New$/)
    expect(listRows(screen).slice(1, 3).join("\n")).toMatch(/^ *Working\n[ >]*[⠖⠲⠴⠦] Chat busy .*beta · \d+m$/)
    expect(chatsOf(screen, "beta")[0]).toContain("Chat beta ")
    expect(chatsOf(screen, "gamma").map((row) => row.replace(/ +\d+\w+$/, ""))).toEqual(["Chat spare", "Chat gamma"])
    expect(home.executorOf("gamma")).toBeUndefined()
    // The preview says what is known, and reads nothing.
    await select("Chat gamma")
    await pane.until("the facts of the chat", (shown) => shown.includes("Opening this session starts gamma."))
    expect(home.executorOf("gamma")).toBeUndefined()
  }, 60_000)

  test("renames and deletes a chat of a sleeping project, which sleeps again once the list closed", async () => {
    await openList()
    await select("Chat gamma")
    pane.keys("C-e")
    await pane.until("the rename fields", isRenaming)
    pane.type(" renamed")
    pane.keys("Tab")
    pane.type("X")
    pane.keys("Enter")
    await pane.until("the new title", (screen) => chatsOf(screen, "gamma").some((row) => row.includes("Chat gamma renamed")))
    await select("Chat spare")
    pane.keys("C-d")
    await pane.until("the question", (screen) => screen.includes("Press ctrl+d again to delete Chat spare"))
    pane.keys("C-d")
    const deleted = await pane.until("the chat gone", (screen) => screen.includes("gamma: Session deleted: Chat spare") && chatsOf(screen, "gamma").length === 1)
    expect(listRows(deleted).find((row) => row.startsWith(">"))).toContain("Chat gamma renamed")
    await closeList()
    await pane.until("gamma asleep again", () => home.executorOf("gamma") === undefined)
  }, 60_000)

  test("starts exactly one chat in another project, and opens a chat of a sleeping one", async () => {
    const before = chatsOnDisk("gamma")
    await openList()
    await select("> gamma ")
    pane.keys("Enter")
    await pane.until("a new chat of gamma", (screen) => !isOpen(screen) && (screen.split("\n")[1] ?? "").trimEnd().endsWith("gamma") && screen.includes("/gamma "))
    await pane.submit("rows fresh")
    await pane.until("its answer", (screen) => screen.includes("fresh row 60"))
    expect(chatsOnDisk("gamma")).toBe(before + 1)
    await openList()
    await select("Chat alpha")
    pane.keys("Enter")
    await pane.until("the chat of alpha", (screen) => !isOpen(screen) && screen.includes("alpha row 60"))
    expect(pane.title()).toBe("Chat alpha")
  }, 60_000)

  test("searches the messages of the projects with a tab, adds the others at one row, and lands on the match", async () => {
    await openList()
    pane.type("busy")
    // The title of the working chat matches at once; its project has no tab.
    await pane.until("the title match", (screen) => listRows(screen).some((row) => /Chat busy .*beta · working$/.test(row)))
    for (let typed = 0; typed < 4; typed++) pane.keys("BSpace")
    pane.type("row")
    await pane.until("the projects with a tab", (screen) => screen.includes("In messages · gamma") && screen.includes("Search messages in beta too"))
    await select("Search messages in beta too")
    pane.keys("Enter")
    await pane.until("the added project", (screen) => screen.includes("In messages · beta") && !screen.includes("Search messages in"))
    await select("Chat beta")
    pane.keys("Enter")
    // The match is the whole answer, so its first row shows, not the end of the chat.
    const landed = await pane.until("the match", (screen) => !isOpen(screen) && !screen.includes("Preview · beta") && screen.includes("beta row 01"))
    expect(landed).not.toContain("beta row 60")
  }, 60_000)

  test("counts and pages once for a question of a project behind, with the project's name", async () => {
    // The question comes 4 seconds after the message, so beta leaves the front by the tab key, before it.
    await pane.submit("late behind")
    for (let step = 0; step < 10 && pane.title() !== "Chat alpha"; step++) await nextTab()
    await pane.until("alpha in front", (screen) => screen.includes("alpha row 60"))
    await pane.until("the count", (screen) => screen.includes("1 needs you"))
    expect(pane.pages()).toEqual(["Flywheel has a question;beta: Chat beta"])
    const list = await openList()
    expect(listRows(list).slice(1, 3).join("\n")).toMatch(/Needs you\n.*\? Chat beta .*beta · 1m/)
    await closeList()
  }, 60_000)

  test("shows the same list after a restart, and pages for nothing that the terminal knew", async () => {
    const rowsNow = async () => {
      const screen = await openList()
      await closeList()
      return listRows(screen).map((row) => row.replace(/[⠖⠲⠴⠦]/g, "spinner").replace(/ +\d+\w+$/, ""))
    }
    const before = await rowsNow()
    await pane.submit("/help")
    await pane.until("the palette", (screen) => screen.includes("Commands"))
    pane.type("restart")
    await pane.until("the restart command", (screen) => screen.includes("> /restart"))
    pane.keys("Enter")
    await pane.until("the previous terminal gone", (screen) => !screen.includes("alpha row 60"))
    await pane.until("the successor", (screen) => screen.includes("alpha row 60") && screen.includes("1 needs you"))
    for (let attempt = 0; attempt < 40 && JSON.stringify(await rowsNow()) !== JSON.stringify(before); attempt++) await Bun.sleep(250)
    expect(await rowsNow()).toEqual(before)
    expect(pane.pages()).toEqual(["Flywheel has a question;beta: Chat beta"])
  }, 90_000)

  test("opens nothing in a project that another process holds, says why one cannot be read, and removes one until it is opened again", async () => {
    // The last tab of gamma closes, so nothing here uses the project.
    await openList()
    await select("Chat fresh")
    pane.keys("Enter")
    // The title changes before the project has started, and a project that has not started also counts as asleep.
    await pane.until("the chat of gamma", (screen) => !isOpen(screen) && pane.title() === "Chat fresh" && home.executorOf("gamma") !== undefined)
    pane.keys("C-w")
    await pane.until("gamma asleep", () => home.executorOf("gamma") === undefined)
    const release = await claimOnceReleased("gamma")
    try {
      await openList()
      await pane.until("the holder", (screen) => /gamma +open in a headless run/.test(screen))
      await select("Chat gamma renamed")
      pane.keys("Enter")
      const refused = await pane.until("who has it", (screen) => screen.includes("gamma is open in a headless run."))
      expect(isOpen(refused)).toBe(true)
    } finally { release() }
    await pane.until("gamma asleep", (screen) => /gamma +asleep/.test(screen))

    const store = path.join(home.rootOf("gamma"), ".flywheel", "flywheel.sqlite")
    const files = [store, `${store}-wal`, `${store}-shm`].filter((file) => fs.existsSync(file))
    for (const file of files) fs.renameSync(file, `${file}.kept`)
    fs.writeFileSync(store, "not a store")
    await pane.until("why the chats cannot be read", (screen) => screen.includes("Its sessions cannot be read:"))
    await select("> gamma ")
    pane.keys("Enter")
    // The refused project stays in front, because its notice says why it cannot open, and the terminal keeps it open there.
    await pane.until("the reason", (screen) => !isOpen(screen) && screen.includes("Flywheel cannot open this project: project state is unavailable"))
    await nextTab()
    await openList()
    const why = await pane.until("why", (screen) => /gamma +could not open/.test(screen) && screen.includes("Could not open:"))
    expect(chatsOf(why, "gamma").some((row) => row.includes("Chat gamma renamed"))).toBe(true)

    await select("> gamma ")
    for (const file of files) fs.renameSync(`${file}.kept`, file)
    // The service tries the project's saved work again, and a project that is open cannot be removed.
    await pane.until("gamma asleep again", (screen) => /gamma +asleep/.test(screen) && screen.includes("ctrl+d remove project"))
    pane.keys("C-d")
    await pane.until("gamma gone", (screen) => screen.includes("Removed gamma from the list.") && !listRows(screen).some((row) => /^[ >] gamma\b/.test(row)))
    const other = home.open({ project: "gamma", env })
    await other.until("the prompt", (screen) => screen.includes(READY_PROMPT))
    await pane.until("gamma back with its chats", (screen) => chatsOf(screen, "gamma").some((row) => row.includes("Chat gamma renamed")))
    // The preview reads the project that only the other window has open, and does not keep it open.
    await select("Chat gamma renamed")
    await pane.until("the messages", (screen) => screen.includes("gamma row 60"))
    other.close()
    const asleep = await pane.until("gamma asleep under the open list", (screen) => /gamma +asleep/.test(screen) && home.executorOf("gamma") === undefined)
    expect(isOpen(asleep)).toBe(true)
  }, 120_000)
})
