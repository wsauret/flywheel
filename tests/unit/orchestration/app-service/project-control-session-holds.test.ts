import { describe, expect, test } from "bun:test"
import { createProjectRuntime } from "../../../../src/orchestration/app-service/account/projects/project-runtime.js"
import { onFakeClock } from "../../../helpers/fake-clock.js"
import { Rpc } from "effect/rpc"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createProjectControlClient, type ProjectControlClientOptions } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { ProjectExecutionChannelDetached, ProjectExecutionStopping } from "../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import type { SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { sessionCursor } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { projectSessionCatalogRow } from "../../../../src/orchestration/session/control/session-catalog-row.js"
import { durableRow } from "./_frontend-projection-fixtures.js"
import { fixture, privateExecutor } from "./_project-control-client-fixture.js"
import { fixture as generationsFixture, servedAfter, settle } from "./_executor-generations-fixture.js"
import { statusCursor } from "../../../../src/protocol/session/status-protocol-types.js"
import { canonicalTestDirectory, temporaryDirectories } from "../../../helpers/directories.js"
import { statusView } from "../../../helpers/runtime-views.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../helpers/runtime-dispatch.js"

const directory = temporaryDirectories()

/** An executor that attaches every runner it is asked for and takes every release. */
function holdingExecutor() {
  const executor = privateExecutor()
  executor.client.dispatch = recordedDispatch((command) => { executor.commands.push(command) }, runtimeDispatch({
    "session.activate": async (command) => ({ ok: true, sessionId: command.sessionId }),
    "session.release": async () => ({ ok: true }),
    "session.close": async (command) => ({ ok: true, sessionId: command.sessionId }),
    "session.discard_transient": async (command) => ({ ok: true, sessionId: command.sessionId, sessionRemoved: true }),
  }))
  // The account asks this executor only for the detail of the sessions it holds, which it does not know.
  executor.client.query = runtimeQuery({ sessionDetail: async () => ({ view: null }) })
  return executor
}

const runnerChanges = (executor: ReturnType<typeof privateExecutor>, sessionId: string) =>
  executor.commands.flatMap((command) => "sessionId" in command && command.sessionId === sessionId ? [command.type] : [])
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const twentyMinutes = 20 * 60 * 1000

/** The hold grace's timers, which a test runs out, and the project holds the
 *  account takes for a connection that ended. */
function graceClock(projectIdleGraceMs?: number) {
  const timers = new Set<() => void>()
  const delays: number[] = []
  let projectHolds = 0
  const sessionHolds: ProjectControlClientOptions["sessionHolds"] = {
    projectIdleGraceMs,
    setTimer(fire, delayMs) {
      timers.add(fire)
      delays.push(delayMs)
      return () => { timers.delete(fire) }
    },
    holdProject() {
      projectHolds++
      let held = true
      return () => {
        if (held) projectHolds--
        held = false
      }
    },
  }
  return {
    options: { sessionHolds },
    delays,
    pending: () => timers.size,
    projectHolds: () => projectHolds,
    runOut() {
      const due = [...timers]
      timers.clear()
      for (const fire of due) fire()
    },
  }
}

describe("account project control client session holds", () => {
  test.each([
    ["release", 1_000, undefined],
    ["disconnect", 30_000, undefined],
    ["release", 200, 200],
    ["disconnect", 200, 200],
    ["release", 0, 0],
  ] as const)("last session %s with idle %d uses one return window without adding an idle grace", async (departure, idleGraceMs, projectIdleGraceMs) => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    await onFakeClock(async () => {
      const closed = Promise.withResolvers<number>()
      const runtime = createProjectRuntime({
        projectRoot: "/project", idleGraceMs,
        blockers: async () => [],
        onIdle: async () => { closed.resolve(Date.now()) },
        closeEndpoint: async () => {}, closeTransports: async () => {}, runShutdownBarrier: async () => {},
      })
      const client = createProjectControlClient({ ...f.options, sessionHolds: {
        holdProject: runtime.holdIfOpen, projectIdleGraceMs, returnBy: runtime.expectReturn,
      } })
      try {
        const leave = runtime.holdClient()
        const terminal = new Rpc.ServerClient(1)
        await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
        const departed = Date.now()
        if (departure === "release") await client.dispatch({ type: "session.release", sessionId: "chat" }, terminal)
        client.disconnect(terminal)
        leave()
        await settled()
        expect(runnerChanges(executor, "chat").at(-1)).toBe(departure === "release" ? "session.release" : "hide")
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
        const look = new Rpc.ServerClient(2)
        await client.query({ type: "sessionDetailSnapshot", sessionIds: ["chat"] }, { connection: look })
        client.disconnect(look)
        if (projectIdleGraceMs === 0) {
          await settled()
          expect(await Promise.race([closed.promise, Promise.resolve("open")])).toBe("open")
        } else expect((await closed.promise) - departed).toBe(projectIdleGraceMs ?? twentyMinutes)
      } finally {
        await client.close()
        await runtime.dispose()
        await executor.bus.clear()
      }
    })
  })

  test("held settled child detail owns its git directory without an executor or store entry, and the client places follow it", async () => {
    const projectRoot = canonicalTestDirectory(directory("fw-held-project-"))
    const executionCwd = canonicalTestDirectory(directory("fw-held-child-"))
    mkdirSync(join(projectRoot, ".git"))
    writeFileSync(join(projectRoot, ".git", "HEAD"), "ref: refs/heads/main\n")
    mkdirSync(join(executionCwd, ".git"))
    writeFileSync(join(executionCwd, ".git", "HEAD"), "ref: refs/heads/child\n")
    const f = fixture()
    f.metadata.set("child", durableRow("child", { kind: "subagent", executionCwd, parentSessionId: "root" }))
    f.options.history.sessionDetail = async ({ sessionId }) => {
      const metadata = f.metadata.get(sessionId)
      if (!metadata) return { view: null }
      const row = projectSessionCatalogRow(metadata)
      if (row.kind !== "subagent") throw new Error("Expected child detail")
      return { view: { id: sessionId, kind: "subagent", source: "durable", conversationId: "conv-child", budget: null, row, status: {
        activity: "absent", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", workingChildCount: 0, activeBackgroundCommands: [],
        activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
        accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
      } } }
    }
    const client = createProjectControlClient({ ...f.options, directories: { projectRoot } })
    const terminal = new Rpc.ServerClient(1)
    const browser = new Rpc.ServerClient(2)
    const { places } = client
    const seen: string[] = []
    const stopPlaces = places.subscribe(() => { seen.push(`${places.attached() ? "attached" : "detached"} ${places.directoryOf("child") === executionCwd ? "held" : "free"} ${[...places.present()].join(",") || "nobody"}`) })
    try {
      const detach = client.subscribe(() => {})
      expect(seen.splice(0)).toEqual(["attached free nobody"])
      await client.query({ type: "sessionDetailSnapshot", sessionIds: ["child"] }, { connection: terminal })
      expect(seen.splice(0).at(-1)).toBe("attached held nobody")
      expect(places.directories()[executionCwd]).toEqual({ branch: "child" })
      await client.dispatch({ type: "chat.presence", sessionId: "child" }, terminal)
      expect(seen.splice(0)).toEqual(["attached held child"])
      await client.dispatch({ type: "chat.presence" }, terminal)
      detach()
      expect(seen.splice(0)).toEqual(["attached held nobody", "detached held nobody"])
      stopPlaces()
      await client.query({ type: "sessionDetailSnapshot", sessionIds: ["child"] }, { connection: browser })
      expect((await client.query({ type: "gitSnapshot" })).git.directories[executionCwd]).toEqual({ branch: "child" })
      await client.dispatch({ type: "session_detail.release", sessionId: "child" }, terminal)
      expect((await client.query({ type: "gitSnapshot" })).git.directories[executionCwd]).toEqual({ branch: "child" })
      await client.dispatch({ type: "session_detail.release", sessionId: "child" }, browser)
      expect((await client.query({ type: "gitSnapshot" })).git.directories).toEqual({ [projectRoot]: { branch: "main" } })
      expect(f.failures).toEqual([])
    } finally { await client.close() }
  })

  test("the executor hears one background release when the last connection that follows a session's index lets go, by its release or its end", async () => {
    const executor = privateExecutor()
    executor.client.dispatch = recordedDispatch((command) => { executor.commands.push(command) }, runtimeDispatch({ "background.release": async () => ({ ok: true }) }))
    executor.client.query = runtimeQuery({ sessionBackgroundWork: async () => ({ snapshotPosition: 0, rows: [] }) })
    const f = fixture(executor.client)
    const client = createProjectControlClient(f.options)
    const terminal = new Rpc.ServerClient(1)
    const browser = new Rpc.ServerClient(2)
    try {
      await client.query({ type: "sessionBackgroundWork", sessionId: "chat" }, { connection: terminal })
      await client.query({ type: "sessionBackgroundWork", sessionId: "chat" }, { connection: browser })
      await client.query({ type: "sessionBackgroundWork", sessionId: "child" }, { connection: terminal })
      expect(await client.dispatch({ type: "background.release", sessionId: "chat" }, browser)).toEqual({ ok: true })
      await settled()
      // The terminal still follows the chat's index.
      expect(runnerChanges(executor, "chat")).toEqual([])

      client.disconnect(terminal)
      await settled()
      expect(runnerChanges(executor, "chat")).toEqual(["background.release"])
      expect(runnerChanges(executor, "child")).toEqual(["background.release"])
      expect(f.failures).toEqual([])
    } finally { await client.close() }
  })

  test("the executor hears one release when the last connection that shows a session lets go, and the chat stays", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat", { label: "New session", name: "New session" }))
    const clock = graceClock()
    const returns: number[] = []
    const client = createProjectControlClient({ ...f.options, sessionHolds: {
      ...clock.options.sessionHolds,
      returnBy(until) { if (until !== undefined) returns.push(until) },
    } })
    const terminal = new Rpc.ServerClient(1)
    const browser = new Rpc.ServerClient(2)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, browser)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, browser)
    expect(await client.dispatch({ type: "session.release", sessionId: "chat" }, browser)).toEqual({ ok: true })
    await settled()
    // The terminal still shows the session, so its runner stays.
    expect(returns).toHaveLength(0)
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "session.activate", "session.activate"])

    client.disconnect(terminal)
    client.disconnect(terminal)
    await settled()
    // The terminal's hold outlives its connection for the grace, and the
    // project stays open on its behalf. No client shows the session, so the
    // executor hides it at once.
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "session.activate", "session.activate", "hide"])
    expect(clock.delays).toEqual([twentyMinutes])
    expect(clock.projectHolds()).toBe(1)
    clock.runOut()
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "session.activate", "session.activate", "hide", "session.release"])
    expect(clock.projectHolds()).toBe(0)

    expect(returns).toHaveLength(1)
    // A release never closes, renames, or removes the chat, an empty one included.
    expect(f.metadata.get("chat")).toMatchObject({ lifecycleState: "active", label: "New session" })
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("release, tab close, disconnect and the removal of an empty chat wait for the pending activation of each session", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    f.metadata.set("other", durableRow("other"))
    f.metadata.set("empty", durableRow("empty"))
    const metadataRead = Promise.withResolvers<void>()
    const sessions: ProjectControlClientOptions["state"]["sessions"] = {
      ...f.options.state.sessions,
      read: async (id) => { await metadataRead.promise; return f.options.state.sessions.read(id) },
    }
    const clock = graceClock(2 * twentyMinutes)
    const client = createProjectControlClient({ ...f.options, ...clock.options, state: { ...f.options.state, sessions } })
    const terminal = new Rpc.ServerClient(1)
    const browser = new Rpc.ServerClient(2)
    const activations = Promise.all([
      client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal),
      client.dispatch({ type: "session.activate", sessionId: "other" }, browser),
      client.dispatch({ type: "session.activate", sessionId: "empty" }, terminal),
    ])
    await client.dispatch({ type: "session.release", sessionId: "chat" }, terminal)
    const close = client.dispatch({ type: "session.close", sessionId: "chat", atRest: true }, terminal)
    const discard = client.dispatch({ type: "session.discard_transient", sessionId: "empty" }, terminal)
    client.disconnect(browser)
    expect(clock.delays).toEqual([twentyMinutes])
    await settled()
    expect(executor.commands).toEqual([])

    metadataRead.resolve()
    expect((await activations).map((result) => result.ok)).toEqual([true, true, true])
    expect(await close).toEqual({ ok: true, sessionId: "chat" })
    expect(await discard).toEqual({ ok: true, sessionId: "empty", sessionRemoved: true })
    clock.runOut()
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "session.release", "session.close"])
    expect(runnerChanges(executor, "other")).toEqual(["session.activate", "hide", "session.release"])
    expect(runnerChanges(executor, "empty")).toEqual(["session.activate", "session.discard_transient"])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a connection that ends hides its sessions at once, an activation from any connection inside the grace shows one again and keeps its runner, and the returned connection's release ends it at once", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    f.metadata.set("other", durableRow("other"))
    // A harness that closes projects after a second shortens the grace too.
    const clock = graceClock(1_000)
    const client = createProjectControlClient({ ...f.options, ...clock.options })
    const phone = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, phone)
    await client.dispatch({ type: "session.activate", sessionId: "other" }, phone)
    client.disconnect(phone)
    expect(clock.projectHolds()).toBe(1)
    expect(clock.delays).toEqual([1_000])
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "hide"])
    expect(runnerChanges(executor, "other")).toEqual(["session.activate", "hide"])

    // The phone comes back on a new connection and shows one of its sessions.
    const returned = new Rpc.ServerClient(2)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, returned)
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "hide", "session.activate"])
    expect(clock.projectHolds()).toBe(1)

    // The grace runs out for the session nobody showed again, and only it ends.
    clock.runOut()
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "hide", "session.activate"])
    expect(runnerChanges(executor, "other")).toEqual(["session.activate", "hide", "session.release"])
    expect(clock.projectHolds()).toBe(0)

    await client.dispatch({ type: "session.release", sessionId: "chat" }, returned)
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "hide", "session.activate", "session.release"])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a hide that its transport cut reaches the same generation once the transport reattaches, before a later activation", async () => {
    const executor = holdingExecutor()
    const g = generationsFixture()
    const generation = g.latest()
    const reattached = Promise.withResolvers<void>()
    let sends = 0
    // The first send is in flight when its socket resets. The channel holds
    // a send made while it is detached until a socket reattaches.
    generation.runtime.hideSession = async (sessionId) => {
      sends += 1
      if (sends === 1) throw new ProjectExecutionChannelDetached(new Error("socket reset"))
      await reattached.promise
      executor.commands.push({ type: "hide", sessionId })
    }
    executor.client.hideSession = (sessionId) => g.generations.withdraw((runtime) => runtime.hideSession(sessionId))
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const clock = graceClock()
    const client = createProjectControlClient({ ...f.options, ...clock.options })
    await settle()
    const phone = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, phone)
    client.disconnect(phone)
    await settled()
    // The phone comes back while the hide waits for its socket.
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, new Rpc.ServerClient(2))
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate"])

    reattached.resolve()
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "hide", "session.activate"])
    expect(clock.pending()).toBe(0)
    expect(clock.projectHolds()).toBe(0)
    expect(sends).toBe(2)
    expect(g.executors).toHaveLength(1)
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a hide is complete when its generation ends while the transport is detached, and reaches no successor", async () => {
    const executor = holdingExecutor()
    const g = generationsFixture()
    const first = g.latest()
    let sends = 0
    // The end closes the channel, which fails the send it held.
    first.runtime.hideSession = async () => {
      sends += 1
      if (sends === 1) throw new ProjectExecutionChannelDetached(new Error("socket reset"))
      first.die("lost its connection to Flywheel", false)
      throw new Error("project execution channel closed")
    }
    executor.client.hideSession = (sessionId) => g.generations.withdraw((runtime) => runtime.hideSession(sessionId))
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const client = createProjectControlClient({ ...f.options, ...graceClock().options })
    await settle()
    const phone = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, phone)
    client.disconnect(phone)
    await settled()
    await servedAfter(g)
    await settled()
    expect(sends).toBe(2)
    expect(g.executors.map((generation) => generation.hidden())).toEqual([[], []])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a hide that a stopping generation refused never reaches its successor, where a client's activation keeps the session shown", async () => {
    const executor = holdingExecutor()
    const g = generationsFixture()
    const first = g.latest()
    const shown = new Map<number, Set<string>>()
    // Each activation is served by the generation that serves now, which a
    // paused project's activation restarts.
    executor.client.dispatch = recordedDispatch((command) => { executor.commands.push(command) }, runtimeDispatch({
      "session.activate": async (command) => {
        const { generation } = await g.generations.serving("surface")
        shown.set(generation, new Set([...shown.get(generation) ?? [], command.sessionId]))
        return { ok: true, sessionId: command.sessionId }
      },
      "session.release": async () => ({ ok: true }),
    }))
    // The first generation begins its own stop as the hide reaches it.
    first.runtime.hideSession = async () => {
      first.beginEnding("exited with code 0")
      throw new ProjectExecutionStopping()
    }
    executor.client.hideSession = (sessionId) => g.generations.withdraw((runtime) => runtime.hideSession(sessionId))
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const client = createProjectControlClient({ ...f.options, ...graceClock().options, executionPaused: () => g.generations.current.recovery !== undefined })
    await settle()
    const phone = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, phone)
    client.disconnect(phone)
    await settled()

    // The phone comes back while the project is paused, and its activation
    // restarts the executor.
    const activation = client.dispatch({ type: "session.activate", sessionId: "chat" }, new Rpc.ServerClient(2))
    first.close({ settled: true, cause: "exited with code 0" })
    await settle()
    await g.clock.advance(1_000)
    expect((await activation).ok).toBe(true)
    await settled()
    expect(g.executors).toHaveLength(2)
    expect(shown.get(2)).toEqual(new Set(["chat"]))
    expect(g.latest().hidden()).toEqual([])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a stale disconnect does not hide the returned session, and a new activation follows its release in order", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const clock = graceClock()
    const client = createProjectControlClient({ ...f.options, ...clock.options })
    const stale = new Rpc.ServerClient(1)
    const returned = new Rpc.ServerClient(2)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, stale)
    // The phone comes back before the account sees its old connection end.
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, returned)
    client.disconnect(stale)
    expect(clock.pending()).toBe(0)
    expect(clock.projectHolds()).toBe(0)

    await client.dispatch({ type: "session.release", sessionId: "chat" }, returned)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, returned)
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate", "session.activate", "session.release", "session.activate"])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a chat that a client discards stays while another client shows it or is about to return to it, and the discard follows the client's own activation", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const client = createProjectControlClient({ ...f.options, ...graceClock().options })
    const page = new Rpc.ServerClient(1)
    const terminal = new Rpc.ServerClient(2)
    const discard = () => client.dispatch({ type: "session.discard_transient", sessionId: "chat" }, page)
    const kept = { ok: true, sessionId: "chat", sessionRemoved: false } as const
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, page)
    expect(await discard()).toEqual(kept)
    await client.dispatch({ type: "session.release", sessionId: "chat" }, page)
    client.disconnect(terminal)
    expect(await discard()).toEqual(kept)
    expect(runnerChanges(executor, "chat")).not.toContain("session.discard_transient")

    // This page's activation takes over the hold of the connection that ended.
    void client.dispatch({ type: "session.activate", sessionId: "chat" }, page)
    expect(await discard()).toEqual({ ...kept, sessionRemoved: true })
    expect(runnerChanges(executor, "chat").slice(-2)).toEqual(["session.activate", "session.discard_transient"])
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a closed tab leaves an empty chat that another client shows, and closes a chat that the person named or that nobody else shows", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("empty", durableRow("empty"))
    f.metadata.set("named", durableRow("named"))
    const { read } = f.options.state.sessions
    f.options.state.sessions.read = async (id) => {
      const session = await read(id)
      return session && id === "named" ? { ...session, userNamed: true } : session
    }
    const client = createProjectControlClient({ ...f.options, ...graceClock().options })
    const closing = new Rpc.ServerClient(1)
    const other = new Rpc.ServerClient(2)
    const closeTab = (sessionId: string, connection: Rpc.ServerClient) => client.dispatch({ type: "session.close", sessionId, atRest: true }, connection)
    for (const sessionId of ["empty", "named"]) {
      for (const connection of [closing, other]) await client.dispatch({ type: "session.activate", sessionId }, connection)
      expect(await closeTab(sessionId, closing)).toEqual({ ok: true, sessionId })
      await client.dispatch({ type: "session.release", sessionId }, closing)
    }
    expect(runnerChanges(executor, "empty")).not.toContain("session.close")
    expect(runnerChanges(executor, "named")).toContain("session.close")

    await closeTab("empty", other)
    expect(runnerChanges(executor, "empty")).toContain("session.close")
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a connection that ends with no session shown takes no grace, and a close ends every grace with no release and takes no new one", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    f.metadata.set("other", durableRow("other"))
    const clock = graceClock(0)
    const client = createProjectControlClient({ ...f.options, ...clock.options })
    client.disconnect(new Rpc.ServerClient(1))
    expect(clock.pending()).toBe(0)
    expect(clock.projectHolds()).toBe(0)

    const phone = new Rpc.ServerClient(2)
    const terminal = new Rpc.ServerClient(3)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, phone)
    await client.dispatch({ type: "session.activate", sessionId: "other" }, terminal)
    await settled()
    client.disconnect(phone)
    expect(clock.delays).toEqual([twentyMinutes])
    expect(clock.pending()).toBe(1)
    expect(clock.projectHolds()).toBe(1)
    await client.close()
    expect(clock.pending()).toBe(0)
    expect(clock.projectHolds()).toBe(0)
    // A connection whose stream ends after the close takes no grace.
    client.disconnect(terminal)
    expect(clock.pending()).toBe(0)
    expect(clock.projectHolds()).toBe(0)
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate"])
    expect(runnerChanges(executor, "other")).toEqual(["session.activate"])
    await executor.bus.clear()
  })

  test("a chat a connection shows lists the Resume its detail admits, and is not read once the connection lets go", async () => {
    const f = fixture()
    f.metadata.set("chat", durableRow("chat"))
    let interrupted = true
    let reads = 0
    f.options.history.sessionDetail = async ({ sessionId }) => {
      reads++
      const metadata = f.metadata.get(sessionId)
      if (!metadata) return { view: null }
      const listed = projectSessionCatalogRow(metadata)
      if (listed.kind !== "chat") throw new Error("Expected chat detail")
      const row: Extract<SessionRow, { kind: "chat" }> = { ...listed, admittedActions: interrupted ? ["chat.interrupt", "chat.resume", "session.delete"] : ["chat.interrupt", "session.delete"] }
      return { view: { id: sessionId, kind: "chat", source: "durable", conversationId: "conv-1", budget: null, row, status: {
        activity: "absent", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", workingChildCount: 0, activeBackgroundCommands: [],
        activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
        accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
      } } }
    }
    const client = createProjectControlClient(f.options)
    const listedActions = async () => (await client.query({ type: "snapshot" })).rows.find((row) => row.id === "chat")?.admittedActions
    const terminal = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
    await settled()
    expect(await listedActions()).toContain("chat.resume")

    interrupted = false
    f.notify({ kind: "changed", sessionIds: ["chat"] })
    await settled()
    expect(await listedActions()).not.toContain("chat.resume")

    await client.dispatch({ type: "session.release", sessionId: "chat" }, terminal)
    const read = reads
    f.notify({ kind: "changed", sessionIds: ["chat"] })
    await settled()
    expect(reads).toBe(read)
    expect(f.failures).toEqual([])
    await client.close()
  })

  test("an interrupted chat that no client shows lists its Resume while its agents publish steps, until its turn runs again", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const listed = projectSessionCatalogRow(durableRow("chat"))
    if (listed.kind !== "chat") throw new Error("Expected chat detail")
    const idle = { ...statusView("idle"), workingChildCount: 1 }
    const row: Extract<SessionRow, { kind: "chat" }> = { ...listed, admittedActions: ["chat.interrupt", "chat.resume", "session.delete"] }
    executor.client.query = runtimeQuery({ sessionDetail: async () => ({ view: { id: "chat", kind: "chat", source: "durable", conversationId: "conv-1", budget: null, row, status: idle } }) })
    const client = createProjectControlClient(f.options)
    const terminal = new Rpc.ServerClient(1)
    const status = async (view: typeof idle) => { executor.bus.publish({ cursor: statusCursor("chat"), payload: { kind: "status.updated", status: view } }); await settled() }
    const resumes = async (step: string) => {
      executor.bus.publish({ cursor: sessionCursor("chat"), payload: { kind: "session.updated", row: { ...listed, step, admittedActions: ["chat.interrupt", "session.delete"] } } })
      await settled()
      return (await client.query({ type: "snapshot" })).rows.find(({ id }) => id === "chat")?.admittedActions?.includes("chat.resume")
    }
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
    await status(idle)
    expect(await resumes("1 agent: Reading the feed")).toBe(true)
    await client.dispatch({ type: "session.release", sessionId: "chat" }, terminal)
    await settled()
    expect(await resumes("1 agent: Running the tests")).toBe(true)
    await status({ ...statusView("generating"), workingChildCount: 1 })
    await status(idle)
    expect(await resumes("1 agent: Writing the report")).toBe(false)
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("a connection that lets go of a chat's read detail keeps the chat's runner and the Resume its row lists", async () => {
    const executor = holdingExecutor()
    const f = fixture(executor.client)
    f.metadata.set("chat", durableRow("chat"))
    const listed = projectSessionCatalogRow(durableRow("chat"))
    if (listed.kind !== "chat") throw new Error("Expected chat detail")
    const interrupted: Extract<SessionRow, { kind: "chat" }> = { ...listed, admittedActions: ["chat.interrupt", "chat.resume", "session.delete"] }
    // The account asks this executor only for the detail of the chat it holds.
    executor.client.query = runtimeQuery({ sessionDetail: async () => ({ view: { id: "chat", kind: "chat", source: "durable", conversationId: "conv-1", budget: null, row: interrupted, status: {
      activity: "absent", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", workingChildCount: 0, activeBackgroundCommands: [],
      activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
      accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
    } } }) })
    const client = createProjectControlClient(f.options)
    const terminal = new Rpc.ServerClient(1)
    await client.dispatch({ type: "session.activate", sessionId: "chat" }, terminal)
    // A fork the terminal showed before the catalog listed it: its surface
    // read the detail, then let go of it once the row arrived.
    await client.query({ type: "sessionDetailSnapshot", sessionIds: ["chat"] }, { connection: terminal })
    expect(await client.dispatch({ type: "session_detail.release", sessionId: "chat" }, terminal)).toEqual({ ok: true })
    await settled()
    expect(runnerChanges(executor, "chat")).toEqual(["session.activate"])
    expect((await client.query({ type: "snapshot" })).rows.find((row) => row.id === "chat")?.admittedActions).toContain("chat.resume")
    // A live row of the executor keeps its own step and the admission that the held detail lays over it.
    executor.bus.publish({ cursor: sessionCursor("chat"), payload: { kind: "session.updated", row: { ...listed, step: "2 agents: Reading the watcher tests", admittedActions: ["chat.interrupt", "session.delete"] } } })
    await settled()
    expect((await client.query({ type: "snapshot" })).rows.find((row) => row.id === "chat")).toMatchObject({ step: "2 agents: Reading the watcher tests", admittedActions: expect.arrayContaining(["chat.resume"]) })
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })
})
