/** @jsxImportSource @opentui/solid */
import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { LaunchState } from "../../../../../src/infra/update/distribution/launch-state.js"
import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { backgroundCursor, type BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { questionCursor } from "../../../../../src/protocol/session/question-protocol-types.js"
import { statusCursor } from "../../../../../src/protocol/session/status-protocol-types.js"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { createTerminalNavigation } from "../../../../../src/tui/shell/terminal/terminal-navigation.js"
import type { TerminalFeed } from "../../../../../src/tui/shell/terminal/terminal-chats.js"
import type { AccountFeedChat, AccountFeedLine } from "../../../../../src/protocol/rpc/account-feed.js"
import { runtimeConfigCursor, type RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { twoColorPng } from "../../../../helpers/image.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { detailView, tailWindow } from "../../../../helpers/runtime-views.js"
import { viewerSurface } from "../../child-viewer/_child-session-viewer-fixtures.js"
import { configValues } from "../../modals/settings/_settings-modal-fixtures.js"
import { accountFeed, ALPHA, BETA, GAMMA, IDLE, NOTIFICATIONS, NO_PROVIDER, betaDraft, chatLine, click, discards, feedLine, focusedPrompts, handed, opens, presence, terminals, waitUntil, whole } from "./_terminal-shell-fixtures.js"
import { LIST_LEFT } from "./_session-drawer-fixtures.js"

const makeDirectory = temporaryDirectories()
const terminal = terminals()

function answerStatusProbe(t: Awaited<ReturnType<typeof terminal>>, states: string): void {
  expect(t.status()).toContain("]7501;?")
  t.renderer.stdin.emit("data", Buffer.from(`\x1b]7501;?:states=${states}\x1b\\`))
}

describe("the count of working agents", () => {
  const agent = (id: string, status: BackgroundWorkRow["status"], fields: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow =>
    ({ id, kind: "subagent", title: `Agent ${id}`, status, startedAtMs: 1, cardToolUseId: id, target: { kind: "session", sessionId: id }, ...fields })
  const command: BackgroundWorkRow = { id: "server", kind: "command", title: "Dev server", status: "running", startedAtMs: 2, cardToolUseId: "server" }
  const header = (t: Awaited<ReturnType<typeof terminal>>) => t.screen().split("\n").slice(0, 3)

  it("stands at the right end of the header at every width, opens the list on Agents, and the prompt bar opens it on Commands", async () => {
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [agent("a", "running"), agent("b", "waiting_on_parent", { parentRowId: "a" }), command] })
      beta.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [command] })
    })
    await waitUntil(t, "● 2 working")
    expect(header(t)[1]).toMatch(/● 2 working {2}$/)
    expect(header(t)[2]).toMatch(/─ $/)
    for (const width of [48, 34]) {
      t.renderer.resize(width, 30)
      await t.settle()
      expect(header(t)[1]).toMatch(/● 2 working {2}$/)
      expect(header(t)[2]?.trimEnd()).toHaveLength(width - 1)
    }
    t.renderer.resize(120, 30)
    await t.settle()
    await click(t, "1 command running")
    await waitUntil(t, "Dev server")
    expect(t.screen()).toContain("tab agents")
    t.mockInput.pressEscape()
    await t.settle()
    await click(t, "2 working")
    await waitUntil(t, "Agent b")
    expect(t.screen()).toContain("tab commands")

    // Without a working agent the control stays without a number, and it goes with the last agent.
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: agent("b", "completed", { parentRowId: "a" }) } })
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: agent("a", "failed") } })
    await waitUntil(t, "Failed 1")
    expect(header(t)[1]).toMatch(/○ Agents {2}$/)
    for (const rowId of ["a", "b"]) t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.removed", rowId } })
    await waitUntil(t, "No agents in this session")
    expect(header(t)[1]).not.toMatch(/○|●/)
  })
})

describe("a terminal with two projects", () => {
  it("gives the keys, a paste, the focus, the title, presence, and a new chat to the project in front only", async () => {
    const t = await terminal()
    t.renderer.emit("focus")
    expect(t.titles.at(-1)).toBe("Alpha chat")
    await t.mockInput.typeText("1")
    await t.mockInput.pasteBracketedText("2")
    await waitUntil(t, "> alpha12 draft")
    expect(t.screen()).not.toContain("beta draft")
    expect(focusedPrompts(t.renderer.root)).toEqual(["alpha12 draft"])

    t.mockInput.pressTab()
    await t.settle()
    expect(t.titles.at(-1)).toBe("Beta chat")
    await t.mockInput.typeText("3")
    await t.mockInput.pasteBracketedText("4")
    await waitUntil(t, "> beta 34draft")
    expect(focusedPrompts(t.renderer.root)).toEqual(["beta 34draft"])
    expect([presence(t.alpha.commands), presence(t.beta.commands)]).toEqual([["same", "none"], ["same"]])

    t.mockInput.pressTab({ shift: true })
    await t.settle()
    // The caret is where the person left it.
    await t.mockInput.typeText("5")
    await waitUntil(t, "> alpha125 draft")

    t.mockInput.pressTab()
    await t.settle()
    t.mockInput.pressKey("n", { ctrl: true })
    await t.settle()
    expect([opens(t.alpha.commands), opens(t.beta.commands)]).toEqual([0, 1])
    expect(t.projects.places.front().project).toBe(BETA)
  })

  it.each(["heading", "shortcut", "scoped"] as const)("starts in beta via %s, leaving the draft in alpha", async (via) => {
    const fed = accountFeed()
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.configSnapshot = () => ({ config: { status: { kind: "valid" }, revision: 1, warnings: [], diagnostics: [], values: configValues({ reduceMotion: true, keybindings: { new: "ctrl+shift+e" } }) }, snapshotPosition: 0 })
      beta.mutations["chat.open"] = async () => ({ ok: true, sessionId: "fresh", sessionCatalogRow: catalogRow("fresh", "New session") })
    }, handed, fed.feed)
    const open = { state: { kind: "open" }, attended: true } as const
    const records = Array.from({ length: 6 }, (_, i) => chatLine(BETA, `s${i}`, { title: `Record ${i}` }))
    fed.send(...whole(ALPHA, open, chatLine(ALPHA, "same", { title: "Alpha chat" })), ...whole(BETA, open, chatLine(BETA, "same", { title: "Beta chat" }), ...records), { kind: "ready" })
    const press = (name: string) => t.mockInput.pressKey(name, { ctrl: true })
    const lines = () => t.screen().split("\n")
    press("s")
    await waitUntil(t, "View all 7")
    if (via === "shortcut") {
      await t.mockInput.typeText("beta")
      await waitUntil(t, "ctrl+shift+e new in beta")
      press("n")
      await t.settle()
      // The highlight may already have brought beta's tab to the front, so only the starts tell what the key did.
      expect([opens(t.alpha.commands), opens(t.beta.commands)]).toEqual([0, 0])
      t.mockInput.pressKey("e", { ctrl: true, shift: true })
    } else {
      const heading = lines().findIndex((line) => line.slice(LIST_LEFT).includes("beta") && line.trimEnd().endsWith("+"))
      expect(heading, t.screen()).toBeGreaterThan(1)
      await t.mockMouse.click(80, heading)
      await waitUntil(t, "> beta")
      expect(t.screen()).toContain("ctrl+shift+e new in beta")
      if (via === "scoped") {
        await click(t, "View all 7")
        await waitUntil(t, "← beta  7 sessions")
        await t.mockInput.typeText("z")
        await waitUntil(t, "No sessions match")
      }
      const line = via === "scoped" ? 1 : heading
      await t.mockMouse.click(lines()[line]!.lastIndexOf("+"), line)
    }
    await waitUntil(t, "New session")
    expect(t.projects.places.front()).toEqual({ project: BETA, target: { kind: "session", sessionId: "fresh" } })
    expect(opens(t.beta.commands)).toBe(1)
    expect(t.projects.capture().find((place) => place.project === ALPHA)?.drafts.same?.text).toBe("alpha draft")
  })

  it("closes the dialog of a project when a chat of another project comes to the front", async () => {
    const t = await terminal(undefined, { ...handed, modal: { kind: "theme" } })
    await waitUntil(t, "Theme")
    t.projects.places.setFront({ project: BETA, target: { kind: "session", sessionId: "same" } })
    await t.settle()
    expect(t.screen()).not.toContain("Theme")
    await t.mockInput.typeText("6")
    await waitUntil(t, "> beta 6draft")
  })

  it("asks a sign-in question of a project behind once, when one of its chats comes to the front", async () => {
    const policy = process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
    process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = "0"
    try {
      const t = await terminal(({ beta }) => { beta.setAuth(NO_PROVIDER) })
      expect(t.screen()).not.toContain("Anthropic API Key")
      t.mockInput.pressTab()
      await waitUntil(t, "Anthropic API Key")
      t.mockInput.pressEscape()
      await t.settle()
      expect(t.screen()).not.toContain("Anthropic API Key")
      t.mockInput.pressTab()
      await t.settle()
      t.mockInput.pressTab()
      await t.settle()
      expect(t.screen()).toContain("beta draft")
      expect(t.screen()).not.toContain("Anthropic API Key")
    } finally {
      if (policy === undefined) delete process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS
      else process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS = policy
    }
  })

  it("keeps an image that still loads when a chat of another project comes to the front", async () => {
    const image = path.join(makeDirectory("flywheel-terminal-image-"), "shot.png")
    fs.writeFileSync(image, Buffer.from(twoColorPng(8, 8), "base64"))
    const t = await terminal()
    // Both events reach the terminal in one turn, so the read is still open when the front moves.
    const pasted = t.mockInput.pasteBracketedText(image)
    t.mockInput.pressTab()
    await pasted
    await waitUntil(t, "> beta draft")
    const loaded = () => t.projects.capture().find((place) => place.project === ALPHA)?.drafts.same?.attachments.length
    for (let round = 0; round < 200 && loaded() !== 1; round++) await t.settle()
    expect(loaded()).toBe(1)
    expect(t.screen()).not.toContain("[Image #1]")

    t.mockInput.pressTab()
    await waitUntil(t, "[Image #1]")
    expect(t.screen()).toMatch(/> alpha ?\[Image #1\]/)
  })

  it("shows a view that fails in its own area, keeps the other project working, and opens it again with its draft", async () => {
    using failed = spyOn(Log.create({ service: "project-shell" }), "error").mockImplementation(() => {})
    const t = await terminal()
    t.mockInput.pressTab()
    await t.settle()
    await t.mockInput.typeText("7")
    await t.settle()
    t.beta.breakView()
    await waitUntil(t, "beta stopped showing")
    expect(t.screen()).toContain("Beta chat broke")
    expect(t.screen()).toMatch(/Alpha chat +Beta chat/)
    expect(failed.mock.calls).toEqual([["the view of a project failed", expect.objectContaining({ projectId: BETA, error: "Beta chat broke" })]])

    t.mockInput.pressTab({ shift: true })
    await t.settle()
    await t.mockInput.typeText("8")
    await waitUntil(t, "> alpha8 draft")

    t.beta.mend()
    t.mockInput.pressTab()
    await waitUntil(t, "Open Again")
    await click(t, "Open Again")
    await waitUntil(t, "beta 7draft")
  })

  it("says that the tabs of other projects work only while there are some, and says what to press when a new chat cannot start", async () => {
    using _failed = spyOn(Log.create({ service: "project-shell" }), "error").mockImplementation(() => {})
    const t = await terminal(({ beta }) => { beta.mutations["session.close"] = async () => ({ ok: true }) })
    t.alpha.breakView()
    await waitUntil(t, "alpha stopped showing")
    expect(t.screen()).toContain("The tabs of other projects still work")
    const front = t.projects.places.front()
    t.mockInput.pressKey("n", { ctrl: true })
    await waitUntil(t, "Press Open Again before you start a session in alpha")
    await click(t, " + ")
    await t.settle()
    expect(t.projects.places.front()).toEqual(front)
    expect(t.projects.tabs().map((tab) => tab.isForeground)).toEqual([true, false])
    expect(opens(t.alpha.commands)).toBe(0)

    t.projects.places.close(t.projects.tabs()[1]!.id)
    await t.settle()
    expect(t.screen()).not.toContain("still work")
    expect(t.screen()).toContain("Use Open Again to go back")
  })

  it("shows the fault of a project once, before its first catalog and after, and the other project still takes keys", async () => {
    const t = await terminal(({ beta }) => { beta.queries.snapshot = () => new Promise<never>(() => {}) })
    const notices = (): number => t.screen().split("the disk sleeps").length - 1
    t.beta.fault()
    t.alpha.fault()
    await t.settle()
    expect(notices()).toBe(1)
    t.mockInput.pressTab()
    await t.settle()
    expect(t.projects.places.front().project).toBe(BETA)
    expect(notices()).toBe(1)
    t.mockInput.pressTab()
    await t.settle()
    await t.mockInput.typeText("9")
    await waitUntil(t, "> alpha9 draft")
  })

  it("asks in the refused project alone whether the holder on another system ended, and the answer names that project", async () => {
    const t = await terminal(({ beta }) => { beta.queries.snapshot = () => new Promise<never>(() => {}) })
    const act = "It has ended. Open the project"
    t.beta.heldElsewhere(7)
    await t.settle()
    expect(t.screen()).not.toContain(act)
    t.mockInput.pressKey("r", { ctrl: true })
    await t.settle()
    expect([t.alpha.ended, t.beta.ended]).toEqual([[], []])
    await t.mockInput.typeText("9")
    await waitUntil(t, "> alpha9 draft")

    t.mockInput.pressTab()
    await waitUntil(t, act)
    expect(t.screen()).toContain("Flywheel on another system, such as a container, may have it open.")
    t.mockInput.pressKey("r", { ctrl: true })
    await t.settle()
    expect([t.alpha.ended, t.beta.ended]).toEqual([[], [7]])
    await click(t, act)
    await t.settle()
    expect(t.beta.ended).toEqual([7, 7])
  })

  it("keeps an unsent draft of a project whose last tab closed, and shows it when the chat opens again", async () => {
    const t = await terminal(({ beta }) => { beta.mutations["session.close"] = async () => ({ ok: true }); beta.mutations["session.activate"] = async () => ({ ok: true }) })
    t.mockInput.pressTab()
    await t.settle()
    await t.mockInput.typeText("X")
    t.mockInput.pressKey("w", { ctrl: true })
    await t.settle()
    expect(t.beta.released()).toBe(true)
    expect(betaDraft(t)).toBe("beta Xdraft")
    expect(t.connects()).toBe(1)

    await createTerminalNavigation(t.projects, () => () => {}).openChat(BETA, "same", "Beta chat")
    await waitUntil(t, "> beta Xdraft")
  })

  it("keeps a project until a recalled message is back in its draft", async () => {
    const recall = Promise.withResolvers<{ text: string }>()
    const t = await terminal(({ beta }) => {
      beta.mutations["session.close"] = async () => ({ ok: true })
      beta.queries.recallQueuedMessage = () => recall.promise
    }, { ...handed, places: handed.places.map((place) => ({ ...place, drafts: {} })) })
    t.mockInput.pressTab()
    await t.settle()
    t.mockInput.pressArrow("up")
    await t.settle()
    expect(t.beta.asked).toContain("recallQueuedMessage")
    t.mockInput.pressKey("w", { ctrl: true })
    await t.settle()
    expect(t.beta.released()).toBe(false)

    recall.resolve({ text: "recalled words" })
    await t.settle()
    expect(t.beta.released()).toBe(true)
    expect(betaDraft(t)).toBe("recalled words")
  })

  it.each([
    { read: "succeeds", text: () => "beta [Image #1]draft", attachments: 1 },
    { read: "fails", text: (image: string) => `beta ${image}draft`, attachments: 0 },
  ])("keeps a project whose last tab closed until the read of a pasted image $read, and keeps the result in its draft", async ({ text, attachments }) => {
    const image = path.join(makeDirectory("flywheel-terminal-image-"), "shot.png")
    const bytes = Buffer.from(twoColorPng(8, 8), "base64")
    fs.writeFileSync(image, bytes)
    const read = Promise.withResolvers<ArrayBuffer>()
    const started = Promise.withResolvers<void>()
    // The image is the only file that this terminal reads whole.
    using _reads = spyOn(Blob.prototype, "arrayBuffer").mockImplementation(() => { started.resolve(); return read.promise })
    const t = await terminal(({ beta }) => { beta.mutations["session.close"] = async () => ({ ok: true }) })
    t.mockInput.pressTab()
    await t.settle()
    await t.mockInput.pasteBracketedText(image)
    await started.promise
    t.mockInput.pressKey("w", { ctrl: true })
    await t.settle()
    expect(t.projects.places.front().project).toBe(ALPHA)
    expect(t.projects.tabs()).toHaveLength(1)
    expect(t.beta.released()).toBe(false)

    if (attachments > 0) read.resolve(new Uint8Array(bytes).buffer)
    else read.reject(new Error("the disk is gone"))
    for (let round = 0; round < 200 && !t.beta.released(); round++) await t.settle()
    expect(t.beta.released()).toBe(true)
    const draft = t.projects.capture().find((place) => place.project === BETA)?.drafts.same
    expect(draft?.text).toBe(text(image))
    expect(draft?.attachments).toHaveLength(attachments)
  })

  it("pages for a project once while other projects leave and join during the read of the title", async () => {
    const detail = Promise.withResolvers<{ view: null }>()
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.configSnapshot = () => ({ config: { revision: 1, values: configValues(), status: { kind: "valid" }, warnings: [], diagnostics: [] }, snapshotPosition: 0 })
      alpha.queries.moduleSnapshot = () => ({ capabilities: NOTIFICATIONS, snapshotPosition: 0 })
      beta.mutations["session.close"] = async () => ({ ok: true })
    })
    answerStatusProbe(t, "idle")
    t.alpha.queries.sessionDetail = () => detail.promise
    const reads = (): number => t.alpha.asked.filter((type) => type === "unreadChatsSnapshot").length
    const before = reads()
    t.alpha.publish({ cursor: questionCursor("agent"), payload: { kind: "question.updated", question: { kind: "question", toolUseId: "ask-1", questions: [], timestamp: 0 } } })
    t.projects.places.close(t.projects.tabs()[1]!.id)
    await t.settle()
    expect(t.beta.released()).toBe(true)
    t.projects.ensure(BETA)
    await t.settle()
    expect(t.pages()).toEqual([])
    detail.resolve({ view: null })
    await t.settle()
    expect(t.pages()).toHaveLength(1)
    expect(reads()).toBe(before)
  })

  it("shows a configuration fault again after a repair, and not after a visit to another project", async () => {
    const valid = (revision: number): RuntimeConfigView => ({ revision, values: configValues(), status: { kind: "valid" }, warnings: [], diagnostics: [] })
    const betaConfig = Promise.withResolvers<{ config: RuntimeConfigView; snapshotPosition: number }>()
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.configSnapshot = () => ({ config: valid(1), snapshotPosition: 0 })
      beta.queries.configSnapshot = () => betaConfig.promise
    })
    const publish = async (project: typeof t.alpha, config: RuntimeConfigView) => {
      project.publish({ cursor: runtimeConfigCursor(), payload: { kind: "config.changed", config } })
      await t.settle()
    }
    const visit = async (project: string) => {
      t.toast.show(() => null)
      t.mockInput.pressTab({ shift: project === ALPHA })
      await t.settle()
      expect(t.projects.places.frontProject()).toBe(project)
    }
    const broken = (revision: number): RuntimeConfigView => ({ ...valid(revision), status: { kind: "malformed", fallback: "last-valid", message: "The configuration is malformed. The last valid values remain active." } })
    const fault = { message: "The configuration is malformed. The last valid values remain active. Use /doctor to see what to fix.", variant: "warning" }
    await publish(t.alpha, broken(2))
    expect(t.toast.current).toMatchObject(fault)

    // The settings of the other project arrive after it came to the front.
    await visit(BETA)
    betaConfig.resolve({ config: valid(1), snapshotPosition: 0 })
    await t.settle()
    await visit(ALPHA)
    expect(t.toast.current).toBeNull()

    await publish(t.alpha, valid(3))
    await publish(t.alpha, broken(4))
    expect(t.toast.current).toMatchObject(fault)

    // The other project has the same fault, which is news once, also when the repair arrives.
    await visit(BETA)
    await publish(t.beta, broken(2))
    expect(t.toast.current).toMatchObject(fault)
    for (const project of [ALPHA, BETA]) {
      await visit(project)
      expect(t.toast.current).toBeNull()
    }
    await publish(t.alpha, valid(5))
    await visit(ALPHA)
    await publish(t.alpha, broken(6))
    expect(t.toast.current).toMatchObject(fault)
  })

  it("computes no prompt border again when only the status of a tab changes", async () => {
    const t = await terminal(({ beta }) => { beta.queries.statusSnapshot = () => ({ views: [], snapshotPosition: 0 }) })
    const busy = (): boolean[] => t.projects.tabs().map((tab) => tab.isBusy)
    const before = t.chordReads()
    expect(before).toBeGreaterThan(0)
    t.beta.publish({ cursor: statusCursor("same"), payload: { kind: "status.updated", status: { ...IDLE, activity: "generating" } } })
    await t.settle()
    expect(busy()).toEqual([false, true])
    expect(t.chordReads()).toBe(before)
  })
})

describe("a chat of a project that is not connected", () => {
  const alone: LaunchState = { ...handed, tabs: [{ project: ALPHA, sessionId: "same", title: "New session" }], places: [{ project: ALPHA, foreground: "same", scroll: {}, disclosure: {}, questionDrafts: {}, drafts: {} }] }

  it.each(["openChat", "newChat"] as const)("%s connects the project once, comes to the front, and replaces the empty New session of the other project", async (kind) => {
    const t = await terminal(({ alpha, beta }) => {
      alpha.setSessions([catalogRow("same", "New session")])
      alpha.mutations["session.discard_transient"] = async () => ({ ok: true, sessionRemoved: true })
      beta.mutations["chat.open"] = async () => ({ ok: true, sessionId: "fresh", sessionCatalogRow: catalogRow("fresh", "New session") })
    }, alone)
    expect(t.connects()).toBe(0)
    const navigation = createTerminalNavigation(t.projects, () => () => {})
    await (kind === "openChat" ? navigation.openChat(BETA, "same", "Beta chat") : navigation.newChat(BETA))
    await t.settle()
    expect(t.connects()).toBe(1)
    expect(t.projects.tabs()).toEqual([expect.objectContaining({ project: BETA, target: { kind: "session", sessionId: kind === "openChat" ? "same" : "fresh" }, isForeground: true })])
    expect(discards(t.alpha.commands)).toEqual(["same"])
  })

  it.each([{ text: "", starts: 0 }, { text: "a thought", starts: 1 }])("newChat in the project in front starts $starts sessions beside an unused one that holds the draft '$text'", async ({ text, starts }) => {
    const drafts: LaunchState["places"][number]["drafts"] = text === "" ? {} : { same: { text, pastes: [], attachments: [], caret: text.length } }
    const t = await terminal(({ alpha }) => {
      alpha.setSessions([catalogRow("same", "New session")])
      alpha.mutations["chat.open"] = async () => ({ ok: true, sessionId: "fresh", sessionCatalogRow: catalogRow("fresh", "New session") })
    }, { ...alone, places: alone.places.map((place) => ({ ...place, drafts })) })
    await createTerminalNavigation(t.projects, () => () => {}).newChat(ALPHA)
    await t.settle()
    expect(opens(t.alpha.commands)).toBe(starts)
    expect(t.projects.places.front().target).toEqual({ kind: "session", sessionId: starts === 0 ? "same" : "fresh" })
    expect(discards(t.alpha.commands)).toEqual([])
  })

  it("a plain switch between projects replaces no empty New session", async () => {
    const t = await terminal(({ alpha }) => { alpha.setSessions([catalogRow("same", "New session")]) }, { ...handed, places: alone.places })
    t.mockInput.pressTab()
    await t.settle()
    expect(t.projects.places.front().project).toBe(BETA)
    expect(t.projects.tabs()).toHaveLength(2)
    expect(discards(t.alpha.commands)).toEqual([])
  })
})

const PAGING: RuntimeConfigView = { status: { kind: "valid" }, revision: 1, warnings: [], diagnostics: [], values: configValues({ notificationsDesktop: true }) }
const stop = (key: string): Partial<AccountFeedChat> => ({ stopped: { ending: { kind: "completed" }, stoppedAt: 5, stopKey: key }, announcedStop: key })

describe("the account feed of a terminal", () => {
  it("connects once the first frame is drawn and the project in front answered, and ends with the terminal", async () => {
    const { feed, connections } = accountFeed()
    const answered = Promise.withResolvers<void>()
    let drawn = false
    let connectedBeforeFrame = false
    const connect: TerminalFeed["connect"] = (onData, signal) => { connectedBeforeFrame ||= !drawn; return feed.connect(onData, signal) }
    const t = await terminal(({ alpha }) => {
      const { snapshot } = alpha.queries
      if (snapshot === undefined) throw new Error("no catalog answer")
      // The catalog is the answer that makes the project in front ready.
      alpha.queries.snapshot = async (request) => { await answered.promise; return snapshot(request) }
    }, handed, { ...feed, connect })
    for (let round = 0; round < 10; round++) await t.settle()
    expect(t.screen()).toContain("Alpha chat")
    drawn = true
    expect(connections).toHaveLength(0)
    answered.resolve()
    for (let round = 0; round < 200 && connections.length === 0; round++) await t.settle()
    expect(connections).toHaveLength(1)
    expect(connectedBeforeFrame).toBe(false)
    t.renderer.destroy()
    expect(connections[0]?.signal.aborted).toBe(true)
  })

  async function paged(states = "idle") {
    const fed = accountFeed()
    const t = await terminal(({ alpha, beta }) => {
      for (const { queries } of [alpha, beta]) {
        queries.configSnapshot = () => ({ config: PAGING, snapshotPosition: 0 })
        queries.moduleSnapshot = () => ({ capabilities: NOTIFICATIONS, snapshotPosition: 0 })
      }
    }, handed, fed.feed)
    let seen = 0
    /** The pages written since the last look, each as `title: body`. */
    const pages = () => {
      const written = t.pages().slice(seen)
      seen += written.length
      // oxlint-disable-next-line no-control-regex -- the test reads back the escape sequence that it asserts
      return written.map((sequence) => (/;notify;([^\x07]*)/.exec(sequence)?.[1] ?? "").replace(";", ": "))
    }
    for (let round = 0; round < 200 && fed.connections.length === 0; round++) await t.settle()
    answerStatusProbe(t, states)
    const send = async (...lines: readonly AccountFeedLine[]) => { fed.send(...lines); await t.settle(); return pages() }
    return { ...t, ...fed, send }
  }

  it("counts the chats of every project that need the person, without the one in front", async () => {
    const t = await paged()
    await t.send(
      ...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { question: { openedAt: 1 } })),
      ...whole(BETA, { state: { kind: "open" }, attended: true }, chatLine(BETA, "same", stop("s1"))),
      ...whole(GAMMA, {}, chatLine(GAMMA, "g", { question: { openedAt: 1 } }), chatLine(GAMMA, "rest")),
      { kind: "ready" },
    )
    expect(t.screen()).toContain("2 need you")
    await t.send(chatLine(GAMMA, "g"))
    expect(t.screen()).toContain("1 needs you")
    // The chat that was in front counts once another one is.
    t.mockInput.pressTab()
    await t.settle()
    expect(t.projects.places.front().project).toBe(BETA)
    expect(t.screen()).toContain("1 needs you")
  })

  it("pages once for each new question and stop of every project, with the project of one behind, and never for what held, a read, or a mark", async () => {
    const t = await paged()
    expect(await t.send(
      ...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { question: { openedAt: 1 } })),
      ...whole(GAMMA, {}, chatLine(GAMMA, "g", stop("held")), chatLine(GAMMA, "h", { title: "Second" })),
      { kind: "ready" },
    )).toEqual([])
    expect(await t.send(chatLine(ALPHA, "same", { title: "First", question: { openedAt: 2 } }))).toEqual(["Flywheel has a question: First"])
    expect(await t.send(chatLine(GAMMA, "h", { title: "Second", ...stop("s1") }))).toEqual(["Flywheel: gamma: Second finished"])
    // A read, a mark unread of the same stop, a rename, and the same question again.
    expect(await t.send(chatLine(GAMMA, "h", { title: "Second", announcedStop: "s1" }), chatLine(ALPHA, "same", { title: "Renamed", question: { openedAt: 2 } }))).toEqual([])
    expect(await t.send(chatLine(GAMMA, "h", { title: "Second", ...stop("s1") }))).toEqual([])
    expect(await t.send(chatLine(GAMMA, "h", { title: "Second", ...stop("s2") }))).toEqual(["Flywheel: gamma: Second finished"])
  })

  it("pages after a restart of the service only for what came since, never for what the terminal knew", async () => {
    const t = await paged()
    await t.send(...whole(GAMMA, {}, chatLine(GAMMA, "asks", { question: { openedAt: 1 } }), chatLine(GAMMA, "done"), chatLine(GAMMA, "later")), { kind: "ready" })
    expect(await t.send(chatLine(GAMMA, "done", stop("s1")))).toHaveLength(1)
    t.connections.at(-1)?.end()
    for (let round = 0; round < 400 && t.connections.length === 1; round++) await t.settle()
    // The new service announced no stop yet, and found the old one in the store.
    expect(await t.send(...whole(GAMMA, {}, chatLine(GAMMA, "asks", { question: { openedAt: 1 } }), chatLine(GAMMA, "done", { stopped: stop("s1").stopped! }), chatLine(GAMMA, "later", { question: { openedAt: 9 } })), { kind: "ready" }))
      .toEqual(["Flywheel has a question: gamma: later"])
  })

  it.each([
    { name: "beta", where: "has a tab behind", project: BETA, id: "other" },
    { name: "gamma", where: "has no tab here", project: GAMMA, id: "same" },
  ])("opens a subagent from the preview of a chat whose project $where over that chat, and Escape returns there", async ({ name, project, id }) => {
    const t = await paged()
    const child = viewerSurface("subagent").summary()
    if (!child) throw new Error("no child row")
    const card: AnyBlock = {
      kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "tool-7", status: "completed", label: "Explorer", description: "Trace", model: "model high",
      totalToolCount: 1, duration: 7_000, children: [], timestamp: 1, linkUri: "flywheel://session/child",
    }
    const { queries } = project === BETA ? t.beta : t.gamma
    queries.outputRange = ({ request }) => hydrateDerivedOutputRange({ ...indexOutputBlocks([card]), consistencyToken: "v1" }, request)
    // The child belongs to a chat that is not the previewed one, as on a fork's card.
    queries.sessionDetail = ({ sessionId }) => ({ view: sessionId === "child" ? detailView(child) : sessionId === id ? detailView(catalogRow(id, `Chat of ${name}`)) : null })
    const open = { state: { kind: "open" }, attended: true } as const
    await t.send(...whole(ALPHA, open, chatLine(ALPHA, "same", { title: "Alpha chat" })), ...whole(project, open, chatLine(project, id, { title: `Chat of ${name}` })), { kind: "ready" })
    const tabs = t.projects.places.tabs().length
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, `Chat of ${name}`)
    await click(t, `  Chat of ${name}`)
    await waitUntil(t, "Explorer")
    await click(t, "↗ Open")
    await waitUntil(t, "Subagent")
    const there = { project, target: { kind: "session", sessionId: id } } as const
    expect(t.projects.places.front()).toEqual(there)
    expect(t.projects.places.tabs()).toHaveLength(tabs + 1)
    t.mockInput.pressEscape()
    await t.settle()
    expect(t.screen()).not.toContain("Subagent")
    expect(t.projects.places.front()).toEqual(there)
  })

  it("leaves the pages and the status of a project to the window that has it open, and still counts its chats", async () => {
    const t = await paged()
    await t.send(...whole(GAMMA, { state: { kind: "open" }, attended: true }, chatLine(GAMMA, "g")), { kind: "ready" })
    expect(await t.send(chatLine(GAMMA, "g", { question: { openedAt: 2 } }))).toEqual([])
    expect(t.screen()).toContain("1 needs you")
    // That window closed, so every terminal pages for the project again.
    await t.send(feedLine(GAMMA, { state: { kind: "open" }, attended: false }))
    expect(await t.send(chatLine(GAMMA, "g", { question: { openedAt: 3 } }))).toEqual(["Flywheel has a question: gamma: g"])
    // A project with a tab here pages here, whoever else has it open.
    await t.send(...whole(BETA, { state: { kind: "open" }, attended: true }, chatLine(BETA, "same")))
    expect(await t.send(chatLine(BETA, "same", { question: { openedAt: 4 } }))).toEqual(["Flywheel has a question: beta: same"])
  })

  it.each([
    { other: "another window has open", attended: true, states: "idle,blocked", pages: [], status: "state=idle" },
    { other: "another window has open", attended: true, states: "idle", pages: [], status: "state=idle" },
    { other: "no window has open", attended: false, states: "idle,blocked", pages: [], status: "state=blocked" },
    { other: "no window has open", attended: false, states: "idle", pages: ["Flywheel has a question: gamma: Review"], status: "state=idle" },
  ])("with a Sessions connection to a project that $other and host states $states, alerts only once and only when no other window does", async ({ attended, states, pages, status }) => {
    const t = await paged(states)
    const open = { state: { kind: "open" }, chats: { kind: "listed" } } as const
    await t.send(...whole(ALPHA, { ...open, attended: true }, chatLine(ALPHA, "same")), ...whole(GAMMA, { ...open, attended }, chatLine(GAMMA, "Review")), { kind: "ready" })
    const connects = t.connects()
    t.mockInput.pressKey("s", { ctrl: true })
    await waitUntil(t, "Review")
    // The preview only looks at the project. A mark needs it, so the list then connects to it.
    await click(t, "Review")
    await t.settle()
    expect(t.connects()).toBe(connects)
    t.mockInput.pressKey("t", { ctrl: true })
    for (let round = 0; round < 200 && t.connects() === connects; round++) await t.settle()
    expect(t.connects()).toBe(connects + 1)
    // The service counts the list's own connection as a window from now on.
    await t.send(feedLine(GAMMA, { ...open, attended: true }))
    expect(await t.send(chatLine(GAMMA, "Review", { question: { openedAt: 2 } }))).toEqual([...pages])
    expect(t.status()).toContain(status)
  })
})

describe("the card of a new chat", () => {
  it("keeps every line while the auth of the next chat is read", async () => {
    const profiles = [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }]
    const t = await terminal(({ alpha }) => {
      alpha.setSessions([catalogRow("same", "First empty"), catalogRow("second", "Second empty")])
      alpha.queries.outputWindow = () => tailWindow([])
      alpha.setAuth({ ...NO_PROVIDER, profile: { id: "work", displayName: "Work", source: "sticky", availableProfiles: profiles } })
    }, { ...handed, tabs: [{ project: ALPHA, sessionId: "same", title: "First empty" }, { project: ALPHA, sessionId: "second", title: "Second empty" }] })
    await waitUntil(t, "profile:")
    // The card is indented. The frame of the draft, which can differ between chats, is not.
    const card = () => t.screen().split("\n").filter((line) => /^ {4,}[│╭╰]/.test(line)).join("\n")
    const before = card()
    expect(before).toMatch(/model: +none/)
    t.alpha.queries.authStatusSnapshot = () => new Promise<never>(() => {})
    await click(t, "Second empty")
    await t.settle()
    expect(card()).toBe(before)
  })
})