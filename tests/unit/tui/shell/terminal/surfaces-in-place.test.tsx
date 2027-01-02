/** @jsxImportSource @opentui/solid */
import { TextRenderable, type Renderable } from "@opentui/core"
import { expect, spyOn, test } from "bun:test"
import { moduleProtocolRows } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeQuery } from "../../../../../src/protocol/runtime/app-service-types.js"
import * as liveness from "../../../../../src/protocol/runtime-liveness.js"
import { publishedCommands } from "../../../../helpers/command-catalog.js"
import { lateAnswers } from "../../../../helpers/late-answers.js"
import { answersOf } from "../../../../helpers/scoped-answers.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { configValues } from "../../modals/settings/_settings-modal-fixtures.js"
import { usageAccounts, usageAuth, usageModel, usageOpenResult, usageRefreshResult, usageSpend } from "../../usage-fixtures.js"
import { rangeOf } from "./_session-drawer-fixtures.js"
import { accountFeed, ALPHA, chatLine, handed, NO_PROVIDER, NOTIFICATIONS, terminals, waitUntil, whole } from "./_terminal-shell-fixtures.js"

/** The one behaviour test of the terminal surfaces whose scope can change (PI-INTERACTION-298, ARCH-PROTOCOL-086), over
 *  the whole terminal. A new surface that reads through `createReading` or `createLiveReading` and draws with
 *  `ReadingView` or the `reading` of its `ModalFrame` takes one entry in `SURFACES`. The tests of a surface itself then
 *  cover only what is its own, such as a typed draft.
 *
 *  Not here, with their own tests:
 *  - Cloud agents reads with mutations whose failures are answers with their own ways on. Both clients draw one state
 *    machine (modules/cloud-agents/surface-in-place.test.tsx).
 *  - The session list searches titles that it has beside messages that it reads, and Add project looks up paths
 *    (modals/session-picker/session-list-readings.test.tsx).
 *  - Available models goes back to the choice of an account when the profile changes
 *    (modals/auth/auth-modal-model-ordering.test.ts).
 *  - The workflow card and the agent and child viewers follow live domains through their own navigation
 *    (components/workflow-agent-viewer.test.tsx, child-viewer/child-session-viewer.test.tsx).
 *  - Doctor, Reclaim storage, Agents and commands, Context and the module views each read one scope while they are open. */

const terminal = terminals()
const CHATS = ["a", "b", "work"] as const
type Scope = (typeof CHATS)[number]
/** Chats without a tab, which the session list previews, below the others. */
const UNOPENED = ["unopened a", "unopened work", "unopened b"]
const scopeOf = (id: string | undefined): Scope => CHATS.find((chat) => chat === id) ?? "a"
const SPENT = { a: 1, b: 2, work: 3 } as const
const CHAT = { kind: "role", roleId: "chat" } as const
/** Keeps a failure on the screen: a live reading reads again by itself within a second, which a busy machine takes to
 *  draw the failure. */
const withoutRereads = () => spyOn(liveness, "reconnectBackoffMs").mockReturnValue(3_600_000)
/** How often the Stats and Usage surfaces ask again while they are open. */
const POLL_MS = 2_000
/** Opens a surface whose poll never comes due. On a slow host the answer of a poll would otherwise take the place of what
 *  a test failed or held. */
async function withoutPolls(open: () => Promise<void>): Promise<void> {
  const every = globalThis.setInterval
  using _polls = spyOn(globalThis, "setInterval").mockImplementation(Object.assign((handler: () => void, ms?: number, ...args: []) => every(handler, ms === POLL_MS ? 3_600_000 : ms, ...args), every))
  await open()
}
/** Chats `a` and `b` share a profile, and `work` has another. */
const profileOf = (scope: string | undefined) => scope === "work" ? "Work" : "Home"
const PROFILES = ["Home", "Work"].map((id) => ({ id, displayName: id }))

function authOf(scope: string | undefined): RuntimeAuthView {
  const base = usageAuth(profileOf(scope))
  const [provider] = NO_PROVIDER.providers
  return {
    ...base, eligibilityRevision: 1, profile: { ...base.profile, availableProfiles: PROFILES },
    providers: [{ ...provider!, displayName: "Anthropic", source: "stored_key", accounts: [{ instanceId: "one", accountCorrelationId: "one", identity: "one", displayLabel: "Account one", expired: false, source: "stored_key" }] }],
  }
}

async function mount() {
  const late = lateAnswers()
  const fed = accountFeed()
  const t = await terminal(({ alpha: { queries, mutations, setSessions } }) => {
    setSessions([...CHATS, ...UNOPENED].map((id) => catalogRow(id, `Chat ${id}`)))
    const modules = ["subscription-usage"] as const
    const idOf = (scope: Extract<RuntimeQuery, { readonly type: "authStatusSnapshot" }>["scope"]) => scope.kind === "session" ? scope.sessionId : undefined
    queries.commandCatalog = async () => ({ revision: 1, builtInCommands: publishedCommands(), offCommands: [], snapshotPosition: 0 })
    queries.configSnapshot = () => ({ config: { status: { kind: "valid" }, revision: 1, warnings: [], diagnostics: [], values: configValues({ theme: "flywheel" }) }, snapshotPosition: 0 })
    queries.moduleSnapshot = () => ({ capabilities: { ...NOTIFICATIONS, capabilities: modules, moduleIds: modules, modules: moduleProtocolRows(modules) }, snapshotPosition: 0 })
    queries.authStatusSnapshot = ({ scope }) => {
      const answer = () => ({ auth: authOf(idOf(scope)), snapshotPosition: 0 })
      return scope.kind === "session" ? late.reply("authStatusSnapshot", answer) : answer()
    }
    queries.outputRange = ({ sessionId, request }) => late.reply("outputRange", () => rangeOf("alpha", sessionId, request)).then((range) => range)
    queries.promptSections = ({ sessionId }) => late.reply("promptSections", answersOf(sessionId).sections)
    queries.projectFiles = ({ request: { query } }) => late.reply("projectFiles", () => ({ entries: ["one", "two"].map((name) => ({ path: `${name}-${query}.ts`, directory: false })), total: 2 }))
    queries["usage.stats"] = ({ sessionId }) => late.reply("usage.stats", answersOf(sessionId).stats)
    queries["usage.accounts"] = ({ scope }) => ({ ...usageAccounts, profileId: profileOf(idOf(scope)) })
    queries["usage.spend"] = ({ range = "Month", scope }) => late.reply("usage.spend", () => ({
      ...usageSpend, range, profileId: profileOf(idOf(scope)), estimatedBilledUsd: SPENT[scopeOf(idOf(scope))],
      sources: usageSpend.sources.slice(0, 1).map((source) => ({ ...source, models: [usageModel(`spend-of-${idOf(scope)}`, 100, 1)] })),
    }))
    queries.modelAssignments = ({ scope }) => late.reply("modelAssignments", () => [{
      slot: CHAT, label: "Main agent", model: `model-of-${scope.kind}`, effort: "high", modelSource: "explicit", matchesInheritedPair: false, configured: { kind: "value", value: { model: "saved", effort: null } },
    }])
    mutations["usage.open"] = () => usageOpenResult
    mutations["usage.refresh"] = () => usageRefreshResult
    mutations["auth.catalog.refresh"] = () => ({ ok: true })
  }, {
    ...handed, tabs: CHATS.map((sessionId) => ({ project: ALPHA, sessionId, title: `Chat ${sessionId}` })),
    places: handed.places.slice(0, 1).map((place) => ({ ...place, foreground: "a", drafts: {} })),
  }, fed.feed)
  fed.send(...whole(ALPHA, { state: { kind: "open" }, attended: true }, ...["a", "work", "b", ...UNOPENED].map((id, index) => chatLine(ALPHA, id, { title: `Chat ${id}`, lastActiveAt: 9 - index }))), { kind: "ready" })
  t.renderer.resize(120, 50)
  await t.settle()
  /** Waits until the terminal draws nothing more. */
  const settle = async () => { for (let round = 0; round < 40 && (round < 4 || t.renderer.isRunning); round++) await t.settle() }
  const texts = (words: string): readonly TextRenderable[] => {
    const within = (from: Renderable): readonly TextRenderable[] => [...from instanceof TextRenderable && from.plainText.includes(words) ? [from] : [], ...from.getChildren().flatMap(within)]
    return within(t.renderer.root)
  }
  return {
    ...t, late, settle, texts,
    keys: async (...names: readonly string[]) => {
      for (const name of names) {
        if (name === "enter") t.mockInput.pressEnter()
        else if (name === "tab") t.mockInput.pressTab()
        else if (name === "up" || name === "down" || name === "left" || name === "right") t.mockInput.pressArrow(name)
        else if (name.startsWith("ctrl+")) t.mockInput.pressKey(name.slice("ctrl+".length), { ctrl: true })
        else t.mockInput.pressKey(name)
        await settle()
      }
    },
    type: async (text: string) => { await t.mockInput.typeText(text); await settle() },
    /** Runs `change` and waits until the surface asks `type`, which some do only after a pause. */
    asks: async (type: string, change: () => void | Promise<void>) => {
      const count = () => t.alpha.asked.filter((asked) => asked === type).length
      const before = count()
      await change()
      while (count() === before) await t.settle()
      await settle()
    },
    command: async (name: string) => {
      await t.mockInput.pasteBracketedText(`/${name}`)
      await waitUntil(t, `> /${name}`)
      t.mockInput.pressEnter()
      await settle()
    },
    front: async (sessionId: Scope) => { t.projects.places.setFront({ project: ALPHA, target: { kind: "session", sessionId } }); await settle() },
    /** Answers each read of `type` that waits, and lets the later ones answer at once. */
    answer: async (type: string) => { late.held.delete(type); while (late.waiting(type) > 0) late.take(type).answer(); await settle() },
    fail: async (type: string) => { late.held.delete(type); while (late.waiting(type) > 0) late.take(type).fail(new Error("offline")); await settle() },
  }
}
type Mounted = Awaited<ReturnType<typeof mount>>

interface RegisteredSurface {
  readonly surface: string
  readonly open: (t: Mounted) => Promise<void>
  /** The query that the content waits for. */
  readonly read: RuntimeQuery["type"]
  /** What the surface could not read, as its reason names it. Undefined where the frame has room for the reason alone. */
  readonly what?: string
  /** Words that only the content of this scope has. */
  readonly says: (scope: Scope) => string
  /** For figures, which hide while another scope's stand in (PI-INTERACTION-126): words of the content that stay. */
  readonly besideFigures?: string
  /** Words of a line that every scope has, which keeps its place. */
  readonly line: string
  /** What leaves with the content when a first read fails: that line, or also rows of the frame (F4). */
  readonly leaves?: "line" | "rows"
  /** Asks for the content of another scope. Without it another chat comes to the front. */
  readonly change?: (t: Mounted, scope: Scope) => Promise<void>
  /** The keys that act on the content. Absent when the content only shows. */
  readonly act?: readonly string[]
  /** The key of Retry. */
  readonly retry?: string
}

/** Each way in which a surface marks content that newer content replaces. The border of the preview names the chat. */
const UPDATING = /Updating(\.\.\.|…)|· opening Chat/
const CACHED = { a: "0.0%", b: "50.0%", work: "75.0%" } as const
const TYPED = { a: "a", work: "ab", b: "abc" } as const

const SURFACES: readonly RegisteredSurface[] = [
  { surface: "Settings", open: (t) => t.command("settings"), read: "authStatusSnapshot", what: "the active profile", says: (scope) => `Available models · ${profileOf(scope)}`, line: "All settings" },
  { surface: "Authentication", open: (t) => t.command("auth"), read: "authStatusSnapshot", what: "authentication", says: (scope) => `Profile: ${profileOf(scope)}`, line: "API keys and servers", leaves: "line", act: ["d"] },
  { surface: "Active profile", open: (t) => t.command("profile"), read: "authStatusSnapshot", says: (scope) => `${profileOf(scope)} This session`, line: "Active profile", act: ["enter"] },
  { surface: "Models", open: (t) => t.command("model"), read: "modelAssignments", what: "the model assignments", says: (scope) => `model-of-${scope === "work" ? "defaults" : "session"}`, line: "Available models", change: (t) => t.keys("g"), act: ["enter"] },
  { surface: "Built-in instructions", open: async (t) => { await t.command("settings"); await t.type("built-in"); await t.keys("enter") }, read: "promptSections", what: "the text", says: (scope) => `text-of-${scope}`, line: "Finish without asking", retry: "r" },
  { surface: "Stats", open: (t) => t.command("stats"), read: "usage.stats", what: "statistics", says: (scope) => `${CACHED[scope]} from cache`, besideFigures: "Tool calls", line: "Tool calls", leaves: "rows", retry: "r" },
  { surface: "Usage", open: async (t) => { await t.command("usage"); await t.keys("tab") }, read: "usage.spend", what: "usage", says: (scope) => `spend-of-${scope}`, line: "[Spend]", act: ["enter"], retry: "r" },
  { surface: "Status", open: async (t) => { await t.command("status"); await t.keys("up") }, read: "usage.spend", what: "the subscription-usage status", says: (scope) => `$${SPENT[scope]}.00 this month`, line: "Project root", leaves: "rows", act: ["enter"] },
  { surface: "Session preview", open: async (t) => { await t.front("b"); await t.keys("ctrl+s", "down") }, read: "outputRange", what: "the messages", says: (scope) => `The words of alpha unopened ${scope}.`, line: "Search", change: (t) => t.keys("down"), retry: "ctrl+f" },
  { surface: "@ files", open: (t) => t.type("@a"), read: "projectFiles", what: "files", says: (scope) => `one-${TYPED[scope]}.ts`, line: "ctrl+n new", leaves: "rows", change: (t, scope) => t.type(TYPED[scope].at(-1)!), act: ["enter"], retry: "enter" },
]

/** Compares nodes by identity, because two mounts of one line are deeply equal. */
function expectSame(actual: readonly Renderable[], expected: readonly Renderable[]): void {
  expect(expected.length, "there must be content to compare").toBeGreaterThan(0)
  expect(actual.length === expected.length && actual.every((node, index) => node === expected[index]), "the content keeps its nodes").toBe(true)
}

for (const { surface, open, read, what, says, line, leaves, act, besideFigures, retry = "ctrl+r", change = (t: Mounted, scope: Scope) => t.front(scope) } of SURFACES) {
  /** The lines of the content that the reading replaces. */
  const content = (t: Mounted) => t.texts(besideFigures ?? says("a"))
  const shared = (name: string, run: (t: Mounted, places: () => readonly number[]) => Promise<void>) => test(`${surface}: ${name}`, async () => {
    const t = await mount()
    await withoutPolls(() => open(t))
    await waitUntil(t, says("a"))
    // The rows of the frame's edges and of a line that every scope has.
    const places = () => { const lines = t.screen().split("\n"); return ["╭", "╰", line].map((mark) => lines.findIndex((text) => text.includes(mark))) }
    expect(places()).not.toContain(-1)
    await run(t, places)
  })

  shared("a late answer keeps the content, marks it and lets no action through, and the answer takes its place", async (t, places) => {
    const [before, nodes] = [places(), content(t)]
    t.late.held.add(read)
    await t.asks(read, () => change(t, "work"))
    expect(places()).toEqual(before)
    expectSame(content(t), nodes)
    expect(t.screen().includes(says("a"))).toBe(besideFigures === undefined)
    expect(t.screen()).toMatch(UPDATING)
    const [shown, sent] = [t.screen(), t.alpha.commands.length]
    if (act) await t.keys(...act)
    expect(t.screen()).toBe(shown)
    expect(t.alpha.commands).toHaveLength(sent)
    await t.answer(read)
    expect(t.screen()).toContain(says("work"))
    expect(t.screen()).not.toMatch(UPDATING)
    if (act === undefined) return
    const settled = t.screen()
    await t.keys(...act)
    expect(t.screen() !== settled || t.alpha.commands.length > sent, "the action works on content of the wanted scope").toBe(true)
  })

  shared("a second change drops the late answer of the first", async (t, places) => {
    const [before, nodes] = [places(), content(t)]
    t.late.held.add(read)
    await t.asks(read, () => change(t, "work"))
    await t.asks(read, () => change(t, "b"))
    if (t.late.waiting(read) > 1) t.late.take(read).answer()
    await t.settle()
    expect(places()).toEqual(before)
    expectSame(content(t), nodes)
    expect(t.screen()).not.toContain(says("work"))
    await t.answer(read)
    expect(t.screen()).toContain(says("b"))
    expect(t.screen()).not.toMatch(UPDATING)
  })

  shared("a first read that fails says why, offers Retry and moves nothing that stays", async (t, places) => {
    using _backoff = withoutRereads()
    const before = places()
    t.late.held.add(read)
    await t.asks(read, () => change(t, "work"))
    await t.fail(read)
    await waitUntil(t, what === undefined ? "offline" : `${read === "projectFiles" ? "Could not list" : "Could not read"} ${what}: offline`)
    expect(t.screen()).not.toContain(says("a"))
    if (leaves === undefined) expect(places()).toEqual(before)
    else if (leaves === "line") expect(places().slice(0, 2)).toEqual(before.slice(0, 2))
    await t.keys(retry)
    await waitUntil(t, says("work"))
    expect(t.screen()).not.toContain("offline")
  })

  shared("a reread that fails keeps the content and says why, and an equal answer keeps every node", async (t) => {
    using _backoff = withoutRereads()
    const [shown, nodes] = [t.screen(), content(t)]
    t.late.held.add(read)
    await t.asks(read, () => t.alpha.openLane())
    expect(t.screen()).toContain(says("a"))
    await t.fail(read)
    expect(t.screen()).toContain(says("a"))
    expectSame(content(t), nodes)
    expect(t.screen()).toMatch(/offline|refresh failed|update delayed/)
    await t.asks(read, () => t.alpha.openLane())
    expect(t.screen()).toBe(shown)
    expectSame(content(t), nodes)
  })
}
