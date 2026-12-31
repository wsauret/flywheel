import { arriving } from "../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../tests/helpers/current-held.js"
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { createMemo, createRoot } from "solid-js"

import type { FrontendMutation } from "../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import { RuntimeLaneLost } from "../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeProtocolError } from "../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { actionKey, controlActionKey } from "./action-key.js"
import { createClientActions } from "./actions.js"
import { createCommandRoster } from "./commands/command-choices.js"
import type { SessionView } from "./session/session-state.js"
import { fakePanelSettings, fakeSessionView, type SessionMembers } from "../app/client-context-fixture.js"
import { fakeRuntimeConnection } from "../test-support/runtime-connection-fixture.js"
import type { PanelSeat } from "./session-settings.js"
import { settingKeys } from "./settings-actions.js"
import { createSurfaceOpener, type CaptureSurfaceOpener } from "../../../src/protocol/client/commands/surface-presentation.js"
import type { CommandOutcome } from "../../../src/protocol/commands/command-catalog-protocol-types.js"
import { createWorkspaceNavigation } from "../app/screens/workspace-navigation.js"

/** The actions layer owns every running action: a person who taps a control
 *  sees that it works until the result arrives, and a second tap joins the
 *  first instead of repeating it. */

function deferred() {
  let resolve!: () => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** An idle real session with `members` in place of its own, open on
 *  `chat-1` unless `members` names another. Its session id reads through to
 *  `members`, so a test that moves `members` to another session after the
 *  actions start moves the session. */
function liveSession(members: SessionMembers): SessionView {
  return Object.defineProperty(fakeSessionView(members), "sessionId", { configurable: true, get: () => "sessionId" in members ? members.sessionId : "chat-1" })
}

function actionsFixture(session: SessionMembers = {}, connection: RuntimeConnection = fakeRuntimeConnection(), captureSurfaceOpener: CaptureSurfaceOpener = () => () => {}) {
  const reports: string[] = []
  // Tests move the session they pass, so attach the default roster in place.
  const shared = { recordCommandUse: async () => {}, ...session.workspace }
  if (shared.commands === undefined) {
    const commands = createCommandRoster()
    commands.accept({ revision: 1, builtInCommands: ["review", "first", "second"].map(id => ({ id, title: id, description: id, aliases: [] })), offCommands: [] })
    shared.commands = commands
  }
  const live = liveSession(Object.assign(session, { workspace: shared }))
  const actions = createClientActions({
    session: live,
    connection,
    capabilities: {},
    report: (_severity, message) => reports.push(message),
    captureSurfaceOpener,
  })
  return { actions, reports, disposeSession: () => { live.workspace.dispose() } }
}

/** The chat seat of the session `seatSessionId`, as the panel steers it. */
const seatOf = (seatSessionId: string) => currentHeld<PanelSeat>({ seatSlot: { kind: "role", roleId: "chat" }, seatSessionId })

const flush = async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve() }

describe("action owner", () => {
  test("an empty mark unread shows the runtime's notice", async () => {
    const connection = fakeRuntimeConnection({ mutations: { "chat.mark_unread": () => ({ ok: true, notice: "This session has nothing to mark unread." }) } })
    const { actions, reports, disposeSession } = actionsFixture({}, connection)
    try {
      actions.markUnread("chat-1")
      await flush()
      assert.deepEqual(reports, ["This session has nothing to mark unread."])
    } finally { disposeSession() }
  })

  test("paging at a new position in the same chat does not join the abandoned page", async () => {
    for (const method of ["loadOlder", "loadNewer"] as const) {
      const previous = Promise.withResolvers<boolean>()
      const next = Promise.withResolvers<boolean>()
      let request = previous
      const { actions, disposeSession } = actionsFixture({ [method]: () => request.promise })
      const key = actionKey(method === "loadOlder" ? "load-older" : "load-newer", "chat-1")
      try {
        const old = actions[method]()
        request = next
        const current = actions[method]()
        previous.resolve(false)
        assert.equal(await old, false)
        assert.equal(actions.working(key), true, "only the new window can finish its own page")
        next.resolve(true)
        assert.equal(await current, true)
        assert.equal(actions.working(key), false)
      } finally { next.resolve(false); disposeSession() }
    }
  })

  test("delayed command surfaces retain their placement and yield to newer opening intent", async () => {
    for (const scenario of ["matching", "switch", "return", "sheet", "invocation", "global", "global-sheet", "mismatch"] as const) {
      const gate = Promise.withResolvers<CommandOutcome>()
      const opened: string[] = []
      const navigation = createWorkspaceNavigation(() => false)
      const session: SessionMembers = {
        sessionId: "chat-1", navigationVersion: 0,
        invokeCommand: () => gate.promise,
      }
      const captureSurfaceOpener = createSurfaceOpener({
        sessionId: () => session.sessionId, placement: () => session.navigationVersion ?? 0,
        surfaces: () => [navigation.sheet(), navigation.workspace()],
        openSurface: (surface) => opened.push(surface),
      })
      const { actions, disposeSession } = actionsFixture(session, fakeRuntimeConnection(), captureSurfaceOpener)
      actions.invokeCommand("first")
      if (scenario === "switch" || scenario === "return" || scenario === "global") Object.assign(session, { sessionId: "chat-2", navigationVersion: 1 })
      if (scenario === "return") Object.assign(session, { sessionId: "chat-1", navigationVersion: 2 })
      if (scenario === "sheet" || scenario === "global-sheet") navigation.open("settings")
      if (scenario === "invocation") actions.invokeCommand("second")
      gate.resolve({ kind: "open", surface: "background", ...(scenario === "global" || scenario === "global-sheet" ? {} : { sessionId: scenario === "mismatch" ? "chat-2" : "chat-1" }) })
      await flush()
      assert.deepEqual(opened, scenario === "matching" || scenario === "global" || scenario === "invocation" ? ["background"] : [])
      disposeSession()
    }
  })
  test("a repeated call under the same key joins the running work and the key reads working until it settles", async () => {
    const { actions } = actionsFixture()
    const gate = deferred()
    let starts = 0
    const key = actionKey("profile-select", "work")
    const work = () => { starts += 1; return gate.promise }
    const working = createRoot(() => createMemo(() => actions.working(key)))

    assert.equal(working(), false)
    const first = actions.run(key, work)
    const second = actions.run(key, work)
    assert.equal(starts, 1)
    assert.equal(working(), true)
    assert.equal(actions.working(actionKey("profile-select", "home")), false)

    gate.resolve()
    assert.deepEqual(await Promise.all([first, second]), [true, true])
    assert.equal(working(), false)
    // A later call starts the work again, because nothing is running.
    await actions.run(key, async () => { starts += 1 })
    assert.equal(starts, 2)
  })

  test("a failure clears the working state and is reported once to every joined caller", async () => {
    const { actions, reports } = actionsFixture()
    const gate = deferred()
    const key = actionKey("capability", "web")
    const first = actions.run(key, () => gate.promise)
    const second = actions.run(key, () => gate.promise)

    gate.reject(new Error("the runtime refused the change"))
    assert.deepEqual(await Promise.all([first, second]), [false, false])
    assert.equal(actions.working(key), false)
    assert.deepEqual(reports, ["Flywheel could not complete that action: the runtime refused the change"])
  })

  test("a surface's own words for a failure replace the generic report", async () => {
    const { actions, reports } = actionsFixture()
    const said: string[] = []
    const ok = await actions.run(actionKey("mcp.authenticate", "docs"), () => Promise.reject(new Error("token lapsed")), (cause) => said.push(String(cause)))
    assert.equal(ok, false)
    assert.deepEqual(said, ["Error: token lapsed"])
    assert.deepEqual(reports, [])
  })

  test("a shell command whose dispatch rejects is reported as unconfirmed and is sent once", async () => {
    const lost = [
      new RuntimeLaneLost(new Error("the lane the call ran on ended")),
      new RuntimeProtocolError({ kind: "internal", message: "project execution channel detached" }),
    ]
    for (const cause of lost) {
      const sent: FrontendMutation[] = []
      const { actions, reports, disposeSession } = actionsFixture({}, fakeRuntimeConnection({
        onDispatch: (mutation) => { sent.push(mutation) },
        mutations: { "bash.run": () => Promise.reject(cause) },
      }))
      try {
        assert.equal(await actions.runShell("chat-1", "pwd"), undefined)
        assert.deepEqual(sent, [{ type: "bash.run", sessionId: "chat-1", command: "pwd" }])
        assert.deepEqual(reports, ["Could not confirm the command. Check the transcript before running it again."])
      } finally { disposeSession() }
    }
  })

  test("a shell command that the host refuses reports only the host's words", async () => {
    const { actions, reports, disposeSession } = actionsFixture({}, fakeRuntimeConnection({
      mutations: { "bash.run": async () => ({ ok: false, error: "Shell unavailable" }) },
    }))
    try {
      assert.equal(await actions.runShell("chat-1", "pwd"), undefined)
      assert.deepEqual(reports, ["Shell unavailable"])
    } finally { disposeSession() }
  })

  test("Stop joins calls for the same session without waking unrelated working readers", async () => {
    const gate = deferred()
    const stopped: string[] = []
    const { actions, disposeSession } = actionsFixture({
      stop: (sessionId) => { stopped.push(sessionId); return gate.promise },
    })

    let reads = 0
    const [working, dispose] = createRoot(end => [createMemo(() => { reads += 1; return actions.working(actionKey("compact", "chat-1")) }), end] as const)
    try {
      assert.equal(working(), false)
      actions.stop("child-1")
      actions.stop("child-1")
      actions.stop("child-2")
      assert.deepEqual(stopped, ["child-1", "child-2"])
      assert.equal(actions.working(actionKey("stop", "child-1")), true)
      assert.equal(actions.sessionWorking("child-1"), true)
      assert.equal(actions.sessionWorking("chat-1"), false)
      gate.resolve()
      await flush()
      assert.equal(actions.working(actionKey("stop", "child-1")), false)
      assert.equal(actions.sessionWorking("child-1"), false)
      assert.equal(reads, 1)
    } finally {
      dispose()
      disposeSession()
    }
  })

  test("workflow controls join only the same target set and expose that scope as working", async () => {
    const gate = deferred()
    const interrupted: (readonly string[] | undefined)[] = []
    const resumed: (readonly string[] | undefined)[] = []
    const { actions, disposeSession } = actionsFixture({
      interrupt: (targets) => { interrupted.push(targets); return gate.promise },
      resume: (targets) => { resumed.push(targets); return gate.promise.then(() => undefined) },
    })
    for (const control of ["interrupt", "resume"] as const) {
      actions[control](["json", "yaml"])
      actions[control](["yaml", "json", "json"])
      actions[control](["json"])
      actions[control]()
      assert.equal(actions.working(controlActionKey(control, "chat-1", ["yaml", "json"])), true)
      assert.equal(actions.working(controlActionKey(control, "chat-1", ["json"])), true)
      assert.equal(actions.working(actionKey(control, "chat-1")), true)
      assert.equal(actions.working(controlActionKey(control, "chat-1", ["other"])), false)
    }
    assert.deepEqual(interrupted, [["json", "yaml"], ["json"], undefined])
    assert.deepEqual(resumed, [["json", "yaml"], ["json"], undefined])
    gate.resolve()
    await flush()
    assert.equal(actions.working(controlActionKey("interrupt", "chat-1", ["json"])), false)
    assert.equal(actions.working(controlActionKey("resume", "chat-1", ["yaml", "json"])), false)
    disposeSession()
  })

  test("every New session tap reaches the session, which moves the pane and joins the one creation, and the control works until it ends", async () => {
    const gate = deferred()
    let taps = 0
    // The session answers every tap with the one running creation.
    const { actions, reports } = actionsFixture({ openNew: () => { taps += 1; return gate.promise } })

    actions.newSession()
    actions.newSession()
    assert.equal(taps, 2)
    assert.equal(actions.working(actionKey("new-chat")), true)
    gate.reject(new Error("the runtime refused"))
    await flush()
    assert.equal(actions.working(actionKey("new-chat")), false)
    assert.deepEqual(reports, ["Flywheel could not complete that action: the runtime refused"])
  })

  test("New session focuses the prompt when the pane stays on the unused session in front, and only then", () => {
    const front = { sessionId: "chat-1" }
    let next = "chat-1"
    let focused = 0
    const session = liveSession(Object.assign(front, { openNew: async () => { front.sessionId = next } }))
    const actions = createClientActions({
      session, connection: fakeRuntimeConnection(), capabilities: {}, report: () => {},
      captureSurfaceOpener: () => () => {}, focusPrompt: () => { focused += 1 },
    })
    actions.newSession()
    assert.equal(focused, 1)
    next = "chat-2"
    actions.newSession()
    assert.equal(focused, 1)
    session.workspace.dispose()
  })

  test("Reconnect works until the connection answers again", async () => {
    const listeners = new Set<(state: RuntimeConnection["state"]) => void>()
    let wakes = 0
    const { actions } = actionsFixture({}, fakeRuntimeConnection({}, {
      state: "connected",
      onStateChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      reconnect: () => { wakes += 1 },
    }))
    const publish = (state: RuntimeConnection["state"]) => { for (const listener of listeners) listener(state) }

    actions.reconnect()
    actions.reconnect()
    assert.equal(wakes, 1)
    assert.equal(actions.working(actionKey("reconnect")), true)
    publish("recovering")
    assert.equal(actions.working(actionKey("reconnect")), true)
    publish("connected")
    await flush()
    assert.equal(actions.working(actionKey("reconnect")), false)
    assert.equal(listeners.size, 0)
  })

  test("a direct set of another value runs after the running write, so the latest choice lands last", async () => {
    const writes: number[] = []
    const gates: (() => void)[] = []
    // The runtime refuses a write whose expected value is stale, so each
    // write must read the value the one before it left.
    let threshold = 50_000
    const { actions } = actionsFixture({
      get panelSettings() { return currentHeld(fakePanelSettings({ compactionThreshold: threshold })) },
      workspace: { refreshSettings: async () => { threshold = writes.at(-1) ?? threshold } },
    }, fakeRuntimeConnection({
      onDispatch: async (mutation) => {
        if (mutation.type !== "config.mutate" || mutation.setting.id !== "proactiveCompactionThreshold") throw new Error("unexpected write")
        assert.deepEqual(mutation.setting.expected, { kind: "value", value: threshold })
        writes.push(Number(mutation.setting.desired))
        await new Promise<void>((resolve) => { gates.push(resolve) })
      },
      mutations: { "config.mutate": () => ({ kind: "committed", revision: writes.length }) },
    }))
    const set = (tokens: number) => ({ kind: "set-compaction-threshold", tokens }) as const

    void actions.applySetting(set(60_000))
    void actions.applySetting(set(70_000))
    // The value already running is chosen again after another one: it is
    // the latest choice, so it runs again last instead of joining.
    void actions.applySetting(set(60_000))
    // A repeat of the newest choice joins it.
    void actions.applySetting(set(60_000))
    await flush()
    assert.deepEqual(writes, [60_000])
    assert.equal(actions.working(settingKeys(set(70_000)).write), true)
    assert.equal(actions.working(settingKeys(set(80_000)).write), false)
    assert.equal(actions.working(settingKeys(set(80_000)).row), true)
    for (let index = 0; index < 3; index += 1) {
      gates.shift()?.()
      await flush()
    }
    assert.deepEqual(writes, [60_000, 70_000, 60_000])
    assert.equal(threshold, 60_000)
    assert.equal(actions.working(settingKeys(set(80_000)).row), false)
  })

  test("a profile switch reports a joined warning once and distinguishes a saved default from a refusal", async () => {
    const warning = "This project still uses Personal."
    const error = "Profile change refused"
    const { actions, reports } = actionsFixture({
      workspace: { refreshSettings: async () => {}, refreshAuth: async () => {} },
    }, fakeRuntimeConnection({
      mutations: { "auth.profile.select": ({ id }) => id === "work" ? { id, warning } : { ok: false, error } },
    }))
    const select = (profileId: string) => actions.applySetting({ kind: "set-profile", profileId, scope: { kind: "defaults" } })
    const saved = select("work")
    assert.equal(saved, select("work"))
    assert.equal((await saved).kind, "applied")
    assert.equal((await select("other")).kind, "notice")
    assert.deepEqual(reports, [warning, error])
  })

  test("a pending profile switch keeps its follow-up on that tab and does not absorb another tab's choice", async () => {
    const gate = deferred()
    const writes: FrontendMutation[] = []
    const refreshed: unknown[] = []
    let tab = "first"
    const { actions } = actionsFixture({
      get panelSettings() { return currentHeld(fakePanelSettings()) },
      get seat() { return seatOf(tab) },
      workspace: {
        refreshAuth: async (scope) => { refreshed.push(scope) },
        refreshSettings: async () => {},
      },
    }, fakeRuntimeConnection({
      onDispatch: async (mutation) => { writes.push(mutation); await gate.promise },
      mutations: { "auth.profile.select": ({ id }) => ({ id }) },
    }))
    const select = () => actions.applySetting({ kind: "set-profile", profileId: "work", scope: { kind: "session", sessionId: tab } })
    const first = select()
    tab = "second"
    const second = select()
    gate.resolve()
    await Promise.all([first, second])
    const scopes = ["first", "second"].map((sessionId) => ({ kind: "session", sessionId }))
    assert.deepEqual(writes, scopes.map((scope) => ({ type: "auth.profile.select", id: "work", scope })))
    assert.deepEqual(refreshed, scopes)
  })

  test("a queued profile toggle cannot write another profile after a tab change", async () => {
    const gate = deferred()
    const writes: FrontendMutation[] = []
    let tab = "one"
    let settings = fakePanelSettings({ profileId: "first" })
    const { actions } = actionsFixture({
      get panelSettings() { return currentHeld(settings) },
      get seat() { return seatOf(tab) },
      workspace: { refreshSettings: async () => {} },
    }, fakeRuntimeConnection({
      onDispatch: async (mutation) => { writes.push(mutation); await gate.promise },
      mutations: { "config.mutate": () => ({ kind: "committed", revision: 1 }) },
    }))
    const first = actions.applySetting({ kind: "set-allow-training-routes", on: true })
    const second = actions.applySetting({ kind: "set-allow-training-routes", on: false })
    tab = "two"
    settings = fakePanelSettings({ profileId: "second", allowTrainingRoutes: true })
    gate.resolve()
    await first
    assert.equal((await second).kind, "notice")
    assert.deepEqual(writes, [{
      type: "config.mutate", target: { kind: "profile", profileId: "first" },
      setting: { id: "allowTrainingRoutes", expected: { kind: "value", value: false }, desired: true },
    }])
  })

  test("a toggle repeated while it runs joins it", async () => {
    const gate = deferred()
    const dispatched: FrontendMutation[] = []
    const { actions } = actionsFixture({
      panelSettings: currentHeld(fakePanelSettings({ persistentProcesses: { persisted: false, effective: false, forcedByCli: false } })),
      workspace: { refreshSettings: async () => {} },
    }, fakeRuntimeConnection({
      onDispatch: async (mutation) => { dispatched.push(mutation); await gate.promise },
      mutations: { "settings.set_persistent_processes": () => ({ ok: true }) },
    }))
    const first = actions.applySetting({ kind: "toggle-persistent-processes" })
    const repeat = actions.applySetting({ kind: "toggle-persistent-processes" })
    await flush()
    assert.equal(dispatched.length, 1)
    gate.resolve()
    await Promise.all([first, repeat])
    assert.equal(dispatched.length, 1, "a repeat must not queue a second toggle")
  })

  test("a command and a notice dismissal act on the session they were tapped in", async () => {
    const gate = deferred()
    const invoked: string[] = []
    const dismissed: string[] = []
    const session: SessionMembers = { sessionId: undefined }
    const { actions } = actionsFixture(Object.assign(session, {
      invokeCommand: async (sessionId: string, name: string) => { invoked.push(`${sessionId}:${name}`); await gate.promise; return { kind: "none" } },
      dismissNotice: async (sessionId: string | undefined, scope: string) => { dismissed.push(`${sessionId ?? "none"}:${scope}`); await gate.promise },
    }))
    actions.dismissNotice("client.pane-move")
    Object.assign(session, { sessionId: "chat-1" })
    actions.invokeCommand("review")
    actions.dismissNotice("budget")
    Object.assign(session, { sessionId: "chat-2" })
    actions.invokeCommand("review")
    actions.dismissNotice("budget")
    await flush()
    assert.deepEqual(invoked, ["chat-1:review", "chat-2:review"])
    assert.deepEqual(dismissed, ["none:client.pane-move", "chat-1:budget", "chat-2:budget"])
    assert.equal(actions.working(actionKey("command", "chat-2", "review")), true)
    assert.equal(actions.working(actionKey("dismiss-notice", "chat-1", "budget")), true)
    gate.resolve()
    await flush()
    assert.equal(actions.working(actionKey("command", "chat-1", "review")), false)
  })

  test("a surface opens without a chat and loss of its usage record does not report a failed command", async () => {
    const opened: string[] = []
    const asked: string[] = []
    const commands = createCommandRoster()
    commands.accept({ revision: 3, offCommands: [], builtInCommands: [{ id: "remote", title: "Remote access", description: "Pair a phone", aliases: ["pair"], opens: "remote" }] })
    const session: SessionMembers = {
      sessionId: undefined,
      newChat: async () => { asked.push("newChat"); throw new Error("An error occurred during Write: the channel closed") },
      invokeCommand: async () => { asked.push("invoke"); throw new Error("An error occurred during Write: the channel closed") },
      workspace: {
        commands,
        recordCommandUse: async name => { asked.push(name); throw new Error("Disconnected") },
      },
    }
    const { actions, reports } = actionsFixture(session, fakeRuntimeConnection(), () => (surface) => { opened.push(surface) })
    actions.invokeCommand("pair", undefined, () => asked.push("refused"))
    await flush()
    assert.deepEqual(opened, ["remote"])
    assert.deepEqual(asked, ["pair"])
    assert.deepEqual(reports, [])
  })

  test("a host command that arrives before the catalog waits for it, then opens its surface at its target", async () => {
    const opened: unknown[] = []
    const asked: string[] = []
    const commands = createCommandRoster()
    const session: SessionMembers = {
      sessionId: "chat-1",
      invokeCommand: async () => { asked.push("invoke"); return { kind: "none" } },
      workspace: { commands },
    }
    const { actions } = actionsFixture(session, fakeRuntimeConnection(), () => (surface, _sessionId, opening) => { opened.push([surface, opening]) })
    actions.invokeCommand("auth")
    await flush()
    assert.deepEqual([opened, asked], [[], []])
    commands.accept({ revision: 1, offCommands: [], builtInCommands: [{ id: "auth", title: "Authentication", description: "Sign in", aliases: ["login"], opens: "settings", target: { kind: "place", place: "authentication" } }] })
    await flush()
    assert.deepEqual(opened, [["settings", { target: { kind: "place", place: "authentication" } }]])
    assert.deepEqual(asked, [])
  })

  test("a command during New session joins the creation, then a repeat joins it in the created chat", async () => {
    const created = Promise.withResolvers<string>()
    const gate = deferred()
    const invoked: string[] = []
    const session: SessionMembers = { sessionId: undefined, opening: { label: "New session" } }
    const { actions } = actionsFixture(Object.assign(session, {
      newChat: () => created.promise,
      invokeCommand: async (sessionId: string, name: string) => { invoked.push(`${sessionId}:${name}`); await gate.promise; return { kind: "none" } },
    }))
    actions.invokeCommand("review")
    actions.invokeCommand("review")
    assert.equal(actions.commandWorking(undefined, "review"), true)
    // The pane moves to the created chat in the same step that answers its id.
    Object.assign(session, { sessionId: "created" })
    created.resolve("created")
    await flush()
    assert.equal(actions.commandWorking("created", "review"), true)
    assert.equal(actions.commandWorking("other", "review"), false)
    // The key of no session covers only the wait for the chat, so a tap on a
    // later New session starts the command there.
    assert.equal(actions.commandWorking(undefined, "review"), false)
    actions.invokeCommand("review")
    await flush()
    assert.deepEqual(invoked, ["created:review"])
    gate.resolve()
    await flush()
    assert.equal(actions.commandWorking("created", "review"), false)
    assert.equal(actions.commandWorking(undefined, "review"), false)
  })

  test("a catalog change during New session refuses the old command instead of running the replacement", async () => {
    const commands = createCommandRoster()
    const published = { revision: 1, builtInCommands: [{ id: "review", title: "Review", description: "Review", aliases: [] }], offCommands: [] }
    commands.accept(published)
    const created = Promise.withResolvers<string>()
    const invoked: string[] = []
    const session: SessionMembers = {
      sessionId: undefined, opening: { label: "New session" },
      newChat: () => created.promise,
      invokeCommand: async (_, id) => { invoked.push(id); return { kind: "none" } },
      workspace: { commands },
    }
    const { actions, reports, disposeSession } = actionsFixture(session)
    let refused = false
    actions.invokeCommand("review", undefined, () => { refused = true })
    commands.accept({ ...published, revision: 2 })
    Object.assign(session, { sessionId: "created" })
    created.resolve("created")
    await flush()
    assert.deepEqual(invoked, [])
    assert.deepEqual(reports, ["Commands changed, try again"])
    assert.equal(refused, true)
    disposeSession()
  })

  test("a stale or failed invocation reports once and refuses each joined draft", async () => {
    for (const reason of ["stale", "failed"]) {
      const { actions, reports, disposeSession } = actionsFixture({
        invokeCommand: async () => {
          if (reason === "failed") throw new Error("broken connection")
          return { kind: "stale" }
        },
      })
      const drafts: number[] = []
      actions.invokeCommand("review", undefined, () => drafts.push(1))
      actions.invokeCommand("review", undefined, () => drafts.push(2))
      await flush()
      assert.equal(reports.length, 1)
      assert.match(reports[0]!, reason === "failed" ? /broken connection/ : /Commands changed/)
      assert.deepEqual(drafts, [1, 2])
      disposeSession()
    }
  })

  test("a queued-message recall works until it answers, and a repeat joins", async () => {
    const recall = deferred()
    let recalls = 0
    const { actions } = actionsFixture({
      recallQueued: async () => { recalls += 1; await recall.promise; return { kind: "input", input: { text: "queued words" } } },
    })
    const recalled = [actions.recallQueued(), actions.recallQueued()]
    assert.equal(recalls, 1)
    assert.equal(actions.working(actionKey("recall-queued", "chat-1")), true)
    recall.resolve()
    assert.deepEqual(await Promise.all(recalled), [{ kind: "input", input: { text: "queued words" } }, { kind: "input", input: { text: "queued words" } }])
    assert.equal(actions.working(actionKey("recall-queued", "chat-1")), false)
  })

  test("a recall that keeps the message says why once, and a failed one keeps its warning", async () => {
    for (const [recallQueued, report] of [
      [() => ({ kind: "kept", notice: "The agent has it." }), "The agent has it."],
      [async () => ({ kind: "kept", notice: "The agent has it." }), "The agent has it."],
      [async () => { throw new Error("broken connection") }, "Flywheel could not recall the queued message: broken connection"],
    ] satisfies [SessionView["recallQueued"], string][]) {
      const { actions, reports } = actionsFixture({ recallQueued })
      assert.equal((await actions.recallQueued()).kind, "kept")
      assert.deepEqual(reports, [report])
      assert.equal(actions.working(actionKey("recall-queued", "chat-1")), false)
    }
  })

  test("a write in order waits for the running writes of its queue, and a failure does not stop the next", async () => {
    const { actions, reports } = actionsFixture()
    const first = deferred()
    const order: string[] = []
    const queue = actionKey("provider-models", "account")
    const one = actions.runInOrder(queue, actionKey("provider-model", "account", "a"), async () => { order.push("a"); await first.promise })
    const two = actions.runInOrder(queue, actionKey("provider-model", "account", "b"), async () => { order.push("b") })
    await flush()
    assert.deepEqual(order, ["a"])
    assert.equal(actions.working(queue), true)
    first.reject(new Error("stale"))
    assert.deepEqual(await Promise.all([one, two]), [false, true])
    assert.deepEqual(order, ["a", "b"])
    assert.deepEqual(reports, ["Flywheel could not complete that action: stale"])
  })

  test("a setting change before the settings are read says why and reads them, instead of doing nothing", async () => {
    let refreshes = 0
    const { actions, reports } = actionsFixture({ panelSettings: arriving<never>(undefined), workspace: { refreshSettings: async () => { refreshes += 1 } } })
    const outcome = await actions.applySetting({ kind: "set-workflow-mode", mode: "on" })
    const message = "Flywheel did not change that setting: it has not read the settings yet. Try again in a moment."
    assert.deepEqual(outcome, { kind: "notice", severity: "warning", message })
    assert.deepEqual(reports, [message])
    assert.equal(refreshes, 1)
  })

  test("Delete marks only the selected session busy until removal settles", async () => {
    const gate = deferred()
    const { actions } = actionsFixture({ workspace: { remove: () => gate.promise } })
    const working = createRoot(() => createMemo(() => actions.sessionWorking("chat-1")))
    assert.equal(working(), false)
    actions.removeSession("chat-1")
    assert.equal(working(), true)
    assert.equal(actions.sessionWorking("chat-2"), false)
    gate.resolve()
    await flush()
    assert.equal(working(), false)
  })

  test("disposed actions wake no reader again", async () => {
    const gate = deferred()
    const { actions, disposeSession } = actionsFixture({ compact: () => gate.promise })
    const working = createRoot(() => createMemo(() => actions.working(actionKey("compact", "chat-1"))))
    disposeSession()
    actions.compact()
    assert.equal(working(), false)
    gate.resolve()
    await flush()
  })
})
