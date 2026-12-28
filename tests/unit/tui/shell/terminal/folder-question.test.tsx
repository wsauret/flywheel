import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createRoot, createSignal } from "solid-js"

import type { SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { unreadChatsCursor, type ChatTurnTimes } from "../../../../../src/protocol/session/unread-protocol-types.js"
import type { LaunchState } from "../../../../../src/infra/update/distribution/launch-state.js"
import { useFolderQuestion } from "../../../../../src/tui/hooks/overlays/questions/use-folder-question.js"
import { earlierChatsText } from "../../../../../src/protocol/client/projects/project-data-copy.js"
import { BOLD } from "../../../../../src/tui/terminal/text-attributes.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeAccountProjects } from "../../../../helpers/account-projects.js"
import { tailWindow } from "../../../../helpers/runtime-views.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { ALPHA, BETA, handed, terminals, waitUntil } from "./_terminal-shell-fixtures.js"

const terminal = terminals()
const directory = temporaryDirectories()

/** The run of the tests suppresses the dialogs that open by themselves. */
const suppressed = process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
beforeAll(() => { process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = "0" })
afterAll(() => {
  if (suppressed === undefined) delete process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
  else process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = suppressed
})

const [alphaPlace] = handed.places
if (alphaPlace === undefined) throw new Error("the fixture hands over no place")
/** One tab with an empty chat of the new project, whose prompt holds `text`. */
const newProject = (text = ""): LaunchState => ({
  ...handed, tabs: [{ project: ALPHA, sessionId: "same", title: "New session" }],
  places: [{ ...alphaPlace, drafts: text === "" ? {} : { same: { text, pastes: [], attachments: [], caret: text.length } } }],
})
const earlier = { project: BETA, label: "document-extractor", root: "/home/me/old/document-extractor", chats: 6 }

/** A terminal whose first project has the chat in front and `others`, with
 *  the latest turn time of each chat that has one in `turns`. */
async function asked({ text = "", title = "New session", others = [], turns = {} }: { text?: string; title?: string; others?: SessionCatalogRow[]; turns?: ChatTurnTimes | Promise<ChatTurnTimes> } = {}) {
  const account = fakeAccountProjects()
  const dataRoot = directory("folder-question-")
  const t = await terminal(({ alpha }) => {
    alpha.setSessions([catalogRow("same", title), ...others])
    alpha.queries.outputWindow = () => tailWindow([])
    alpha.queries.unreadChatsSnapshot = async () => ({ stopped: [], unread: [], turns: await turns, snapshotPosition: 0 })
  }, newProject(text), undefined, account.service, dataRoot)
  await t.settle()
  return { ...t, account, dataRoot }
}

describe("the question whether a new folder is that of an earlier project", () => {
  it("comes after the first frame with the chats and the lost folder, and yes shows the project's chats with the unsent text", async () => {
    const t = await asked()
    expect(t.account.requests).toEqual([{ kind: "about", project: ALPHA, empty: true }])
    await t.account.answer({ kind: "about", looksLike: earlier })
    await waitUntil(t, "Is this the folder of document-extractor?")
    expect(t.screen().replaceAll(/[│\s]+/g, " ")).toContain("Its 6 sessions were in /home/me/old/document-extractor, which is gone.")
    expect(t.screen()).toContain("> Yes, use its sessions")
    expect(t.screen()).toContain("esc ask later")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.account.requests.at(-1)).toEqual({ kind: "connect", project: ALPHA, into: BETA })
    expect(t.screen()).toContain("Bringing the sessions here…")
    // Another terminal pinned a chat while the join was in progress.
    const file = join(t.dataRoot, "terminal-pins.json")
    const stays = [`chat:${BETA}\0other`, `chat:${ALPHA}\0unknown\0extra`, "future"]
    writeFileSync(file, JSON.stringify([...stays, `chat:${ALPHA}\0same`, `chat:${ALPHA}\0other`]))
    await t.account.answer({ kind: "done", project: BETA, joined: ALPHA })
    await waitUntil(t, "Search")
    expect(t.projects.projects().map(({ id }) => id)).toEqual([BETA])
    expect(t.projects.places.front()).toEqual({ project: BETA, target: { kind: "session", sessionId: "same" } })
    expect(t.alpha.released()).toBeTrue()
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"))
    expect(saved).toEqual([...stays, `chat:${BETA}\0same`])
    expect(t.screen()).not.toContain("Is this the folder")
  })

  for (const { width, label } of [
    { width: 44, label: "document-extractor" },
    { width: 100, label: "customer-entity-resolution-evaluation-service" },
  ]) it(`asks its whole question in bold about ${label} at ${width} columns`, async () => {
    const t = await asked()
    t.resize(width, 30)
    await t.account.answer({ kind: "about", looksLike: { ...earlier, label } })
    await waitUntil(t, "Is this the folder")
    // The name wraps at its hyphens, so only the text without its line breaks is compared.
    expect(t.screen().replaceAll(/[│\s]+/g, "")).toContain(`Isthisthefolderof${label}?`)
    const question = t.captureSpans().lines.flatMap((line) => line.spans).find(({ text }) => text.includes("Is this the folder"))
    expect((question?.attributes ?? 0) & BOLD).toBe(BOLD)
  })

  it("records no, leaves the project as it is, and says in the dialog why a yes was refused", async () => {
    const t = await asked()
    await t.account.answer({ kind: "about", looksLike: earlier })
    await waitUntil(t, "Is this the folder")
    t.mockInput.pressEnter()
    await t.settle()
    await t.account.answer({ kind: "refused", refusal: { kind: "held", by: "another-system", label: "document-extractor" } })
    await waitUntil(t, "document-extractor open. Close it there first.")
    t.mockInput.pressArrow("down")
    await t.settle()
    expect(t.screen()).toContain("> No, this is another project")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.account.requests.at(-1)).toEqual({ kind: "decline", project: ALPHA, other: BETA })
    await t.account.answer({ kind: "done", project: ALPHA })
    await t.settle()
    expect(t.screen()).not.toContain("Is this the folder")
    expect(t.projects.front()?.id).toBe(ALPHA)
  })

  it("is put off with escape, and sends nothing then", async () => {
    const t = await asked()
    await t.account.answer({ kind: "about", looksLike: earlier })
    await waitUntil(t, "Is this the folder")
    t.mockInput.pressEscape()
    await t.settle()
    expect(t.screen()).not.toContain("Is this the folder")
    expect(t.account.requests).toHaveLength(1)
  })

  it("waits while the prompt holds text, and goes away when a chat starts here before the answer", async () => {
    const t = await asked({ text: "a" })
    await t.account.answer({ kind: "about", looksLike: earlier })
    await t.settle()
    expect(t.screen()).not.toContain("Is this the folder")
    t.mockInput.pressBackspace()
    await waitUntil(t, "Is this the folder")
    t.alpha.addSession(catalogRow("started", "A chat of another window"))
    await t.settle()
    expect(t.screen()).not.toContain("Is this the folder")
  })

  it("is not asked of a project that has a chat", async () => {
    const t = await asked({ title: "Alpha chat" })
    expect(t.account.requests).toEqual([{ kind: "about", project: ALPHA, empty: false }])
  })

  it("comes again beside the empty new chat that an earlier open left, and goes away when that chat gets a message", async () => {
    const t = await asked({ others: [catalogRow("left", "New session")] })
    expect(t.account.requests).toEqual([{ kind: "about", project: ALPHA, empty: true }])
    await t.account.answer({ kind: "about", looksLike: earlier })
    await waitUntil(t, "Is this the folder")
    t.alpha.publish({ cursor: unreadChatsCursor(), payload: { kind: "unreadChats.changed", turns: { left: 1 }, newStops: [] } })
    await t.settle()
    expect(t.screen()).not.toContain("Is this the folder")
  })

  it("waits for the turn times before it calls a project with an untitled chat empty, and counts a chat with a message", async () => {
    const turns = Promise.withResolvers<ChatTurnTimes>()
    const t = await asked({ others: [catalogRow("untitled", "New session")], turns: turns.promise })
    expect(t.account.requests).toEqual([])
    turns.resolve({ untitled: 1 })
    await t.settle()
    expect(t.account.requests).toEqual([{ kind: "about", project: ALPHA, empty: false }])
  })

  it("says that the open folder replaced the project's folder when both have one path", async () => {
    const t = await asked()
    await t.account.answer({ kind: "about", looksLike: { ...earlier, root: "/workspace" } })
    await waitUntil(t, "Is this the folder of document-extractor?")
    const words = t.screen().replaceAll(/[│\s]+/g, " ")
    expect(words).toContain("This folder replaced that project's folder at /workspace. The project has 6 sessions.")
    expect(words).not.toContain("is gone")
  })
})

it("one new chat says where the earlier chats are that this Flywheel cannot reach", async () => {
  const account = fakeAccountProjects()
  const [newChat, setNewChat] = createSignal<string>()
  const { question, dispose } = createRoot((end) => ({
    dispose: end,
    question: useFolderQuestion({ project: ALPHA, request: account.service.request, ready: () => true, root: () => "/scratch/alpha", hasChats: () => true, occupied: () => false, promptEmpty: () => true, newChat, dialog: { push: () => { throw new Error("no question in this test") } } }),
  }))
  try {
    await account.answer({ kind: "about", earlierChats: { entry: "/Users/me/.flywheel/projects/app-1a2b3c4d", computer: "studio" } })
    expect(question.earlierChats("an old chat")).toBeUndefined()
    setNewChat("first")
    setNewChat("second")
    expect(question.earlierChats("first")).toBe("The earlier sessions of this project are in /Users/me/.flywheel/projects/app-1a2b3c4d on studio. Sessions that you start here stay in the project folder and join them later.")
    expect(question.earlierChats("second")).toBeUndefined()
  } finally {
    dispose()
  }
})

describe("the note about earlier chats that this Flywheel cannot reach", () => {
  for (const { width, height, scrolls } of [{ width: 45, height: 60, scrolls: false }, { width: 44, height: 60, scrolls: false }, { width: 45, height: 24, scrolls: true }, { width: 44, height: 24, scrolls: true }]) {
    it(`shows every character at ${width} columns ${scrolls ? "beside the scrollbar" : "without a scrollbar"}`, async () => {
      const t = await asked()
      t.resize(width, height)
      // Names without a space fill their lines to the last column.
      const earlierChats = { entry: `/Users/me/.flywheel/projects/${"far-12345678/".repeat(12)}`, computer: "studio" }
      await t.account.answer({ kind: "about", earlierChats })
      await waitUntil(t, "The earlier sessions")
      await t.settle()
      expect(/[█▄▀]/.test(t.screen())).toBe(scrolls)
      expect(t.screen().replaceAll(/[█▄▀\s]+/g, "")).toContain(earlierChatsText(earlierChats).replaceAll(" ", ""))
    })
  }
})