import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"

import { READY_PROMPT } from "../../../scripts/uat/tmux-driver.js"
import type { LaunchState } from "../../../src/infra/update/distribution/launch-state.js"
import { createTerminalProjects, type TerminalPane } from "./_terminal-projects.js"

// One terminal with the chats of three projects, on a real account service
// under an isolated home. No list opens a chat of another project yet, so the
// terminal starts from a launch state, the way a real restart does.

const NAMES = ["alpha", "beta", "gamma"] as const
type Name = typeof NAMES[number]

const tabBar = (screen: string): string => screen.split("\n")[1] ?? ""
const prompt = (screen: string): string => screen.split("\n").filter((line) => line.includes("│  >")).join("")

describe.skipIf(process.platform === "win32")("one terminal with the chats of three projects", () => {
  let home: Awaited<ReturnType<typeof createTerminalProjects>>
  let pane: TerminalPane
  const chats = new Map<Name, string>()

  function place(front: Name): LaunchState {
    return {
      version: 4,
      front: home.idOf(front),
      tabs: NAMES.map((name) => ({ project: home.idOf(name), sessionId: chats.get(name) ?? "", title: `Handed ${name}` })),
      places: NAMES.map((name) => ({ project: home.idOf(name), foreground: name === front ? chats.get(name) ?? null : null, scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {} })),
      modal: { kind: "none" },
    }
  }

  /** Waits until a chat other than the one titled `from` is in front. A
   *  project that still connects has no title for its chat yet. */
  const namedChat = (from?: string) => pane.until("a named chat in front", () => pane.title() !== from && pane.title().startsWith("Chat "))

  /** Goes to the tab of a project's chat. */
  async function goTo(name: Name): Promise<void> {
    await namedChat()
    for (let step = 0; step < NAMES.length && pane.title() !== `Chat ${name}`; step++) {
      const from = pane.title()
      pane.keys("Tab")
      await namedChat(from)
    }
    expect(pane.title()).toBe(`Chat ${name}`)
  }

  beforeAll(async () => {
    home = await createTerminalProjects(NAMES)
    // Open Commands without replacing the draft under test.
    fs.appendFileSync(path.join(home.userDataRoot, "flywheel.toml"), '\n[keybindings]\nhelp = "ctrl+g"\n')
    for (const name of NAMES) {
      const first = home.open({ project: name })
      await first.until("the prompt", (screen) => screen.includes(READY_PROMPT))
      await first.submit(`rows ${name}`)
      await first.until("the reply", (screen) => screen.includes(`${name} row 60`) && first.title() === `Chat ${name}`)
      const [chat] = fs.readdirSync(path.join(home.rootOf(name), ".flywheel", "sessions"))
      if (chat === undefined) throw new Error(`${name} has no chat`)
      chats.set(name, chat)
      first.close()
    }
    pane = home.open({ project: "beta", place: place("beta") })
  }, 120_000)

  afterAll(async () => { await home.close() }, 60_000)

  test("shows the whole tab bar with the handed titles before the projects answer", async () => {
    const handed = await pane.until("the tab bar", (screen) => tabBar(screen).includes("Handed"))
    // A project can name its own chat before the first look at the screen.
    expect(tabBar(handed)).toMatch(/alpha +(Handed )?beta +(Handed )?gamma/i)
    await pane.until("the titles of the projects, over the rows of the one in front", (screen) => /Alpha +Beta +Gamma/i.test(tabBar(screen)) && screen.includes("beta row 60"))
  }, 60_000)

  test("the header, the shell line, and the title follow the chat in front", async () => {
    for (const name of ["gamma", "alpha"] as const) {
      await goTo(name)
      expect(tabBar(await pane.until("the rows", (screen) => screen.includes(`${name} row 60`)))).toContain(` ${name} `)
      pane.type("! ")
      await pane.until("the shell folder", (screen) => screen.split("\n").slice(-7).join("\n").includes(`/${name}`))
      pane.keys("Escape")
      await pane.until("the chat prompt", (screen) => prompt(screen).includes("Send a message"))
    }
  }, 60_000)

  test("a chat keeps streaming behind, and a question behind counts until it is answered", async () => {
    await goTo("gamma")
    await pane.submit("ask gamma")
    await pane.until("the question", (screen) => screen.includes("Proceed with gamma?"))
    await goTo("beta")
    await pane.until("the count", (screen) => screen.includes("1 needs you"))
    await pane.submit("stream beta")
    await pane.until("the stream", (screen) => screen.includes("beta row 05"))
    await goTo("gamma")
    pane.keys("Enter")
    await pane.until("the answer", (screen) => screen.includes("gamma was answered"))
    await goTo("beta")
    await pane.until("the rows that came behind", (screen) => /beta row [2-5]\d/.test(screen))
    pane.keys("Escape")
    await pane.until("the interrupted chat", (screen) => prompt(screen).includes(READY_PROMPT) && !screen.includes("needs you"))
  }, 60_000)

  test("a killed executor leaves the other project working, and its own chat comes back", async () => {
    const executor = home.executorOf("beta")
    if (executor === undefined) throw new Error("beta has no executor")
    await goTo("alpha")
    process.kill(executor, "SIGKILL")
    await pane.submit("ask alpha")
    await pane.until("the other project's question", (screen) => screen.includes("Proceed with alpha?"))
    pane.keys("Enter")
    await pane.until("the other project's answer", (screen) => screen.includes("alpha was answered"))
    await goTo("beta")
    await pane.submit("ask beta")
    await pane.until("a turn on the new executor", (screen) => screen.includes("Proceed with beta?"))
    pane.keys("Enter")
    await pane.until("the answer", (screen) => screen.includes("beta was answered"))
  }, 90_000)

  test("a restart brings back the tabs, the front, and the drafts of two projects", async () => {
    await goTo("gamma")
    pane.type("gamma draft")
    pane.keys("Left", "Left", "Left", "Left", "Left")
    await goTo("beta")
    pane.type("beta draft")
    await pane.until("the draft", (screen) => prompt(screen).includes("beta draft"))
    pane.keys("C-g")
    await pane.until("the palette", (screen) => screen.includes("Commands"))
    pane.type("restart")
    await pane.until("the restart command", (screen) => screen.includes("> /restart"))
    pane.keys("Enter")
    await pane.until("the previous terminal gone", (screen) => !tabBar(screen).includes("Beta"))
    const back = await pane.until("the successor", (screen) => prompt(screen).includes("beta draft"))
    expect(tabBar(back)).toMatch(/Alpha +Beta +Gamma/i)
    await goTo("gamma")
    pane.type("|")
    await pane.until("the draft of the project behind, at its caret", (screen) => prompt(screen).includes("gamma |draft"))
    expect(home.unreadPlaces()).toEqual([])
  }, 90_000)

  test("a project leaves the terminal with its last tab, and exit ends the terminal", async () => {
    await goTo("gamma")
    pane.keys("C-w")
    await pane.until("the tab gone", (screen) => /Alpha +Beta/i.test(tabBar(screen)) && !/Gamma/i.test(tabBar(screen)))
    await pane.until("the record that gamma left", () => home.records("a project left the terminal").length > 0)
    const left = home.records("a project left the terminal")
    expect(left).toHaveLength(1)
    expect(left[0]).toContain(`"projectId":${JSON.stringify(home.idOf("gamma"))}`)
    pane.keys("C-c")
    expect(await pane.until("the exit", (screen) => screen.includes("PANE-EXIT="))).toContain("PANE-EXIT=0")
  }, 60_000)
})
