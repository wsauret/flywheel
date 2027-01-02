import { afterEach, expect, test } from "bun:test"
import { mkdirSync, rmdirSync } from "node:fs"
import { join } from "node:path"
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js"
import { SECRET_REPLACEMENT } from "../../../../../src/infra/redact-secrets.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { composeModuleProtocolRuntimes } from "../../../../../src/orchestration/app-service/module-protocol-host.js"
import { createRuntimeUiBus } from "../../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { createSettledRuntimeDispatch } from "../../../../../src/orchestration/app-service/supervisor/runtime-work-settlement.js"
import { createChatRunner } from "../../../../../src/orchestration/chat/runner.js"
import { bashModule } from "../../../../../src/orchestration/modules/bash/module.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, supervisorWithRunner } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { capabilityAccessHolding, testGrant } from "../../agent-runtime/tools/_fixtures.js"
import { makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../../agent-runtime/tools/bash/_bash-fixtures.js"
import { publishTestSubagent } from "../../session/_session-manager-fixtures.js"

let cleanup = new AsyncDisposableStack()
afterEach(async () => {
  await cleanup.disposeAsync()
  cleanup = new AsyncDisposableStack()
})

async function project() {
  const ctx = createSupervisorTestContext()
  cleanup.defer(() => disposeSupervisorTestContext(ctx))
  const { manager, sessionStore, store } = ctx
  const { projectRoot } = testDirectories(ctx.baseDir)
  const moved = join(projectRoot, "other")
  mkdirSync(moved)
  const conversationId = "chat-conversation"
  const sessionId = await manager.createChat({ id: "chat", conversationId, executionCwd: moved })
  const exited = Promise.withResolvers<OwnedExit>()
  const probe = ownedSpawnProbe(() => makeMockOwnedProcess({
    exited: exited.promise,
    terminate: async () => {
      exited.resolve({ code: 1, signal: null, statusOf: "payload", ownership: "surrendered" })
      return exited.promise
    },
  }))
  const selection = { enabled: true, admitted: true, guarded: true, fail: false }
  const held = capabilityAccessHolding(["bash"])
  const agentDirectories: string[] = []
  const supervisor = supervisorWithRunner(ctx, async (deps) => {
    agentDirectories.push(deps.executionCwd)
    const auth = await deps.authAdmission.admit(sessionId)
    return createChatRunner({
      ...deps,
      authAdmission: {
        ...deps.authAdmission,
        admit: async () => ({ ...auth, workflowDeps: { ...auth.workflowDeps, enforcedShellWriteGuard: async () => selection.guarded } }),
      },
      capabilities: {
        state: () => testGrant("shell", [], ["bash"]),
        admit: (request) => selection.admitted ? held.admit(request) : capabilityAccessHolding([]).admit(request),
      },
      launcher: { ...refusingLauncher, spawnOwned: (...args) => {
        if (selection.fail) throw new Error("private launcher diagnostic")
        return probe.spawnOwned(...args)
      } },
    })
  })
  cleanup.defer(() => supervisor.disposeAll())
  const reader = asAsyncEventReadSurface(store)
  const bus = createRuntimeUiBus()
  const protocol = composeModuleProtocolRuntimes([bashModule], {
    eventStore: reader, projectionReader: reader, eventWriter: asAsyncEventWriter(store),
    manager, sessionStore, definitions: repoDefinitions(), modules: NO_MODULE_SERVICES,
    publish: bus.publish, snapshotPosition: bus.snapshotPosition, onStored: store.onStored, onSelectionChanged: () => () => {},
    hasLiveSession: () => false, interruptSession: async () => { throw new Error("Unexpected interrupt") },
    backgroundQuery: async () => { throw new Error("Unexpected background query") },
    background: async () => { throw new Error("Unexpected background read") },
    openCommandHost: async (id) => await supervisor.activateSession(id, { forCommand: true }) ? sessionStore.get(id)?.runner ?? undefined : undefined,
  }, () => selection.enabled ? ["bash"] : [])
  cleanup.defer(() => protocol.dispose())
  const dispatch = createSettledRuntimeDispatch({
    manager, sessionStore, eventReader: reader, supervisor,
    client: {
      dispatch: runtimeDispatch({ "bash.run": (command) => protocol.mutate(command) }),
      query: async () => { throw new Error("Unexpected query") }, subscribe: () => () => {}, close: async () => {},
    },
  })
  const run = (command: string, id = sessionId) => dispatch({ type: "bash.run", sessionId: id, command })
  const branch = async () => {
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer: asAsyncEventWriter(store) })
    try { return await tree?.getBranch() ?? [] } finally { tree?.dispose() }
  }
  return { run, branch, manager, store, sessionStore, sessionId, projectRoot, moved, agentDirectories, selection, probe, held, supervisor }
}

test("a person's first command opens an idle chat, owns a redacted row at the project root, and stops by that row", async () => {
  const { run, projectRoot, moved, agentDirectories, sessionStore, sessionId, branch, probe, held, supervisor } = await project()
  expect(sessionStore.get(sessionId)).toBeUndefined()
  const token = "ghp_" + "a".repeat(30)
  expect(await run(`echo ${token}\\ `)).toEqual({ ok: true })
  const chat = sessionStore.get(sessionId)
  expect(agentDirectories).toEqual([moved])
  expect(chat?.runner?.holdsRunningTurn()).toBe(false)
  expect(probe.launches).toMatchObject([{ cwd: projectRoot, stdin: "ignore", handover: true, priority: "background" }])
  expect(await Bun.file(probe.launches[0]!.cmd.at(-1)!).text()).toContain(`echo ${token}\\ `)
  const [active] = chat?.activeBackgroundCommands ?? []
  expect(chat?.outputBlocks()).toMatchObject([{
    kind: "tool", id: active?.toolUseId, executionCwd: projectRoot, personShell: { shell: process.platform === "win32" ? "PowerShell" : "Bash" },
  }])
  expect(active?.toolUseId).toStartWith("person-shell:")
  expect(JSON.stringify(active)).not.toContain(token)
  const entries = await branch()
  expect(entries).toMatchObject([{
    id: active?.toolUseId, displayOnly: true,
    message: { kind: "system", content: JSON.stringify({ shell: process.platform === "win32" ? "PowerShell" : "Bash", projectRoot, command: `echo ${SECRET_REPLACEMENT}\\ ` }) },
  }])
  expect(held.admissions).toHaveLength(1)
  await supervisor.releaseSession(sessionId)
  expect(probe.terminated).toEqual([])
  expect(await supervisor.activateSession(sessionId)).toBe(true)
  expect(probe.launches).toHaveLength(1)
  await supervisor.terminateBackgroundWork(sessionId, active!.toolUseId)
  expect(probe.terminated).toHaveLength(1)
})

test("losing the agent directory does not prevent a command or move agent work to the project", async () => {
  const { run, supervisor, sessionId, projectRoot, moved, probe, sessionStore } = await project()
  rmdirSync(moved)
  expect(await run("pwd")).toEqual({ ok: true })
  expect(probe.launches).toMatchObject([{ cwd: projectRoot }])
  const chat = sessionStore.get(sessionId)
  expect(chat?.runner?.holdsRunningTurn()).toBe(false)
  await expect(supervisor.ensureChatRunner(sessionId)).rejects.toThrow(moved)
  await supervisor.terminateBackgroundWork(sessionId, chat!.activeBackgroundCommands[0]!.toolUseId)
  expect(probe.terminated).toHaveLength(1)
})

test("disabled, non-chat, hidden and unsafe inputs cannot start a command or send a message", async () => {
  const { run, selection, manager, sessionId, sessionStore, projectRoot, branch, probe } = await project()
  const child = await publishTestSubagent(manager, projectRoot, "child", sessionId)
  expect((await run("pwd", child)).ok).toBe(false)
  expect((await run("pwd", "missing")).ok).toBe(false)
  selection.enabled = false
  expect((await run("pwd")).ok).toBe(false)
  selection.enabled = true
  for (const command of [" ", "pwd\rwhoami", "pwd\nwhoami", "pwd\0"]) expect((await run(command)).ok).toBe(false)
  expect(sessionStore.get(sessionId)?.runner).toBeNull()
  const jobs = process.platform === "win32" ? ["Start-Job { pwd }", "Start-Process cmd"] : ["nohup pwd", "disown", "env /usr/bin/nohup pwd"]
  for (const command of ["pwd &", ...jobs, "vim", "echo no > ../outside"]) expect((await run(command)).ok).toBe(false)
  selection.admitted = false
  expect((await run("pwd")).ok).toBe(false)
  expect(probe.launches).toEqual([])
  expect(await branch()).toEqual([])
  selection.admitted = true
  selection.guarded = false
  expect(await run("echo yes > ../outside")).toEqual({ ok: true })
  expect(probe.launches).toHaveLength(1)
})

test("the execution gate follows session policy even before an agent is assembled", async () => {
  const { run, store, sessionId, projectRoot, branch, probe } = await project()
  const mode = (active: boolean) => store.append({
    aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now(), actor: "flywheel",
    type: "experiment.mode.changed", version: 1, payload: { active, workDir: projectRoot },
  })
  await mode(true)
  expect(await run("pwd")).toMatchObject({ ok: false, error: expect.stringContaining("experiment guard") })
  expect(probe.launches).toHaveLength(0)
  expect(await branch()).toEqual([])
  await mode(false)
  expect(await run("pwd")).toEqual({ ok: true })
  expect(probe.launches).toHaveLength(1)
})

test("a failed launch does not report a running process or forward internal errors to chat", async () => {
  const { run, selection, sessionStore, sessionId } = await project()
  selection.fail = true
  const answer = await run("pwd")
  expect(answer).toMatchObject({ ok: false })
  expect(JSON.stringify(answer)).not.toContain("private launcher diagnostic")
  expect(sessionStore.get(sessionId)?.activeBackgroundCommands).toEqual([])
  expect(sessionStore.get(sessionId)?.outputBlocks()).toMatchObject([{
    kind: "tool", personShell: { outcome: "failed" },
  }])
  expect(sessionStore.get(sessionId)?.runner?.holdsRunningTurn()).toBe(false)
})
