import assert from "node:assert/strict"
import { test } from "node:test"

import { createWorkspace } from "../session/client-workspace.js"
import { createClientActions } from "../actions.js"
import { selectionConnection } from "../session/navigation/session-selection-fixture.js"
import type { FrontendMutation, SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { CommandOutcome } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { UNKNOWN_COMMAND_NOTICE } from "../../../../src/protocol/client/commands/slash-route.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { authView, settle } from "../../test-support/session-connection-fixture.js"

interface ForkConnection extends RuntimeConnection {
  readonly dispatched: readonly FrontendMutation[]
  readonly sequence: readonly string[]
}

function chatRow(id: string, title: string): SessionCatalogRow {
  return { id, kind: "chat", title, shortTitle: title, lifecycleState: "inactive", activity: "idle", inputMode: { kind: "chat" }, createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/workspace", notices: [], totalsLoading: true }
}

/** The id a `chat.open` names its chat by, which has a session id's shape. */
function assertNamedOpen(command: unknown): string {
  const sessionId = typeof command === "object" && command !== null && "sessionId" in command ? command.sessionId : undefined
  assert.ok(typeof sessionId === "string" && /^[0-9a-f]{12}$/.test(sessionId), "the open names its chat")
  return sessionId
}

const FORK_CATALOG = {
  revision: 3, snapshotPosition: 0,
  commands: [{ name: "ship", title: "Ship", description: "Commit and push", aliases: [] }],
  builtInCommands: [{ id: "fork", title: "Fork", description: "Fork this session", aliases: ["branch"] }], offCommands: [],
}

function forkConnection(rows: readonly SessionCatalogRow[], forkResult: CommandOutcome): ForkConnection {
  const dispatched: FrontendMutation[] = []
  const sequence: string[] = []
  let snapshots = 0
  let opened = false
  const connection = fakeRuntimeConnection({
    queries: {
      snapshot: () => {
        snapshots += 1
        sequence.push(`snapshot:${snapshots}`)
        const destination = snapshots > 1 && forkResult.kind === "focus-session" ? [chatRow(forkResult.sessionId, "Forked chat")] : []
        return {
          rows: [...rows, ...(opened ? [chatRow("opened", "Opened chat")] : []), ...destination], activeRuntimeCount: 0, errors: [], snapshotPosition: snapshots,
          runtimeVersion: "test", runtimeBuildId: null, projectRoot: "/workspace", projectShell: "Bash", chatDefault: { kind: "none" }, executor: { kind: "serving" }, service: { kind: "serving" },
        }
      },
      commandCatalog: () => {
        sequence.push("commandCatalog")
        return FORK_CATALOG
      },
      authStatusSnapshot: () => ({ snapshotPosition: 0, auth: authView([]) }),
      outputWindow: (request) => {
        sequence.push(`transcript:${request.sessionId}`)
        return { snapshotPosition: 0, totalBlocks: 0, visibleMessageCount: 0, range: {
          kind: "ok", consistencyToken: "fixture", anchor: { kind: "tail" }, streamingToolText: {}, streamingOutputChars: 0, blocks: [],
          window: { startBlockIndex: 0, endBlockIndex: -1, hasBefore: false, hasAfter: false, contentBytes: 0 },
        } }
      },
    },
    mutations: {
      "chat.open": () => {
        opened = true
        return { ok: true, sessionId: "opened" }
      },
      "session.activate": () => ({ ok: true }),
      "command.invoke": () => forkResult,
      "command_usage.record": () => ({ ok: true }),
    },
    onDispatch: (command) => {
      dispatched.push(command)
      sequence.push(`dispatch:${command.type}`)
    },
  })
  return { ...connection, dispatched, sequence }
}

test("a built-in invokes through the runtime with the rendered revision and opens the session its outcome focuses before refreshing", async () => {
  const source = chatRow("source", "Source")
  const connection = forkConnection([source], { kind: "focus-session", sessionId: "destination" })
  const session = createWorkspace({ connection }).openView()
  await settle()

  const outcome = await session.invokeCommand("source", "branch")

  assert.deepEqual(outcome, { kind: "focus-session", sessionId: "destination" })
  assert.deepEqual(connection.dispatched, [{ type: "session.activate", sessionId: "source" }, { type: "command.invoke", id: "fork", revision: 3, sessionId: "source" }, { type: "session.activate", sessionId: "destination" }])
  assert.equal(session.sessionId, "destination")
  const transcript = connection.sequence.indexOf("transcript:destination")
  assert.ok(transcript >= 0 && transcript < connection.sequence.indexOf("snapshot:2"))
  session.workspace.dispose()
})

test("a built-in runs in an explicitly opened new chat", async () => {
  const connection = forkConnection([], { kind: "none" })
  const session = createWorkspace({ connection }).openView()
  await settle()

  const outcome = await session.invokeCommand(await session.newChat(), "fork")

  assert.deepEqual(outcome, { kind: "none" })
  assert.deepEqual(connection.dispatched, [{ type: "chat.open", sessionId: assertNamedOpen(connection.dispatched[0]) }, { type: "session.activate", sessionId: "opened" }, { type: "command.invoke", id: "fork", revision: 3, sessionId: "opened" }])
  assert.equal(session.sessionId, "opened")
  session.workspace.dispose()
})

test("a runtime command without a chat keeps the argument, joins aliases and returns each refused draft", async () => {
  const connection = forkConnection([], { kind: "unavailable", message: "Open a chat first" })
  const session = createWorkspace({ connection }).openView()
  const reports: string[] = []
  const actions = createClientActions({ connection, session, capabilities: {}, report: (_, message) => reports.push(message), captureSurfaceOpener: () => () => {} })
  try {
    await settle()
    const drafts: string[] = []
    actions.invokeCommand("BrAnCh", "Keep Case", () => drafts.push("alias"))
    actions.invokeCommand("fork", "Keep Case", () => drafts.push("id"))
    assert.equal(actions.commandWorking(undefined, "fork", "Keep Case"), true)
    await settle()
    assert.deepEqual(connection.dispatched, [
      { type: "command_usage.record", name: "branch" },
      { type: "command.invoke", id: "fork", revision: 3, argument: "Keep Case" },
    ])
    assert.deepEqual(reports, ["Open a chat first"])
    assert.deepEqual(drafts, ["alias", "id"])
    assert.equal(session.sessionId, undefined)
  } finally { session.workspace.dispose() }
})

test("only a transcript handler reaches the selected editable agent, never its parent", async () => {
  const connection = selectionConnection()
  const session = createWorkspace({ connection }).openView()
  const reports: string[] = []
  const actions = createClientActions({ connection, session, capabilities: {}, report: (_, message) => reports.push(message), captureSurfaceOpener: () => () => {} })
  try {
    await settle()
    await session.select("cold-workflow")
    actions.invokeCommand("mode", "off")
    await session.select("cold-chat")
    session.workspace.commands.accept({ revision: 7, offCommands: [], builtInCommands: [
      { id: "review", title: "Review", description: "", aliases: [] },
      { id: "mode", title: "Mode", description: "", aliases: [], target: { kind: "transcript-in-view" } },
    ] })
    await settle()
    assert.deepEqual(reports, ["The view changed before the command ran. Try again."])
    assert.equal(connection.dispatched.some(command => command.type === "command.invoke"), false)
    for (const [sessionId, view] of [["cold-workflow", "workflow agent"], ["cold-subagent", "subagent"]] as const) {
      await session.select(sessionId)
      connection.clearDispatched()
      assert.deepEqual(await session.invokeCommand(sessionId, "review"), { kind: "unavailable", message: `/review works in a session, not in this ${view}` })
      actions.invokeCommand("mode", "on")
      await settle()
      assert.deepEqual(connection.dispatched.filter(command => command.type === "command.invoke"), [
        { type: "command.invoke", id: "mode", revision: 7, sessionId, argument: "on" },
      ])
      connection.clearDispatched()
      connection.publishStatus(sessionId, "idle")
      await settle()
      assert.deepEqual(await session.invokeCommand(sessionId, "mode"), { kind: "unavailable", message: "This agent is read-only" })
      assert.equal(connection.dispatched.some(command => command.type === "command.invoke"), false)
    }
  } finally { session.workspace.dispose() }
})

test("a refused outcome retains the source and opens no destination", async () => {
  const source = chatRow("source", "Source")
  const connection = forkConnection([source], { kind: "warning", message: "Fork rejected" })
  const session = createWorkspace({ connection }).openView()
  await settle()

  assert.deepEqual(await session.invokeCommand("source", "fork"), { kind: "warning", message: "Fork rejected" })

  assert.equal(session.sessionId, "source")
  assert.deepEqual(connection.sequence.filter(step => step.startsWith("transcript:")), ["transcript:source"])
  session.workspace.dispose()
})

test("a stale outcome re-reads the catalog", async () => {
  const source = chatRow("source", "Source")
  const connection = forkConnection([source], { kind: "stale" })
  const session = createWorkspace({ connection }).openView()
  await settle()
  const catalogReads = connection.sequence.filter((step) => step === "commandCatalog").length

  assert.deepEqual(await session.invokeCommand("source", "fork"), { kind: "stale" })

  assert.equal(connection.sequence.filter((step) => step === "commandCatalog").length, catalogReads + 1)
  session.workspace.dispose()
})

test("unpublished commands stay local and distinguish unknown tokens from disabled modules", async () => {
  const source = chatRow("source", "Source")
  const connection = forkConnection([source], { kind: "none" })
  const session = createWorkspace({ connection }).openView()
  await settle()

  assert.deepEqual(await session.invokeCommand("source", "ship", "carefully"), { kind: "unavailable", message: UNKNOWN_COMMAND_NOTICE })
  session.workspace.commands.accept({ revision: 4, builtInCommands: [], offCommands: [{ id: "review", aliases: ["probe"], modules: ["Learning"] }] })
  assert.deepEqual(await session.invokeCommand("source", "review"), { kind: "unavailable", message: '"/review" needs the Learning module, which is off. Turn it on in Settings.' })
  assert.deepEqual(await session.invokeCommand("source", "probe"), { kind: "unavailable", message: '"/probe" needs the Learning module, which is off. Turn it on in Settings.' })

  assert.deepEqual(connection.dispatched, [{ type: "session.activate", sessionId: "source" }])
  session.workspace.dispose()
})
