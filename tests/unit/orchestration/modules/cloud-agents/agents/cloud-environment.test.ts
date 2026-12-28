import { expect, test } from "bun:test"
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EnvironmentUnavailable, fromStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { FileReadLedger } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js"
import { createChatEnvironment } from "../../../../../../src/orchestration/modules/cloud-agents/agents/chat-machine.js"
import { createCloudEnvironment } from "../../../../../../src/orchestration/modules/cloud-agents/agents/cloud-environment.js"
import { MachineChanged, type AgentMachine } from "../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-machine.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { projectFolders, temporaryDirectories } from "../../../../../helpers/directories.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js"
import { createNestedToolDispatchBatch } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { createToolConcurrencyGate } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js"
import { codeModeServices, codeToolOver } from "../../../../../helpers/code-mode-worker.js"
import { eventually, onSharedDisk, oneMachine } from "../_in-memory-machine.js"
import { capabilityAccessHolding } from "../../../agent-runtime/tools/_fixtures.js"
import type { RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import { bashExecution, dispatchTool, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"

const directory = temporaryDirectories()

const codeService = codeModeServices()

test("direct and scripted account commands use the project shell and its policy, without a call to a machine", async () => {
  const made = environment({ call: async () => { throw new MachineChanged("machine unavailable") } })
  const probe = ownedSpawnProbe()
  const tool = made.tool("bash", createBashDefinition({ ...bashExecution(), operations: makeMockOps() }), kernel)
  const here = { ...context, executionEnvironment: made, scratchDir: directory("project-shell-"), spawnOwned: probe.spawnOwned }
  const request = { summary: "Check account", needs_this_computer: true, command: "check-account" }
  const first = await dispatchTool(tool, request, here)
  expect(first).toMatchObject({ outcome: "ok", details: { exitCode: 0 } })
  const script = codeToolOver(new Map([["bash", tool]]), codeService())
  here.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
    ...options, context: here, gate: createToolConcurrencyGate(1), executionAdmission: () => ({ ok: true }),
    publisher: { input: () => {}, validation: () => {}, output: () => {}, result: () => {} },
  })
  const nested = await script.execute({ source: `return (await tools.bash(${JSON.stringify(request)})).exit_code` }, here)
  expect(nested).toMatchObject({ outcome: "ok", content: "0" })
  const denied = await dispatchTool(tool, { ...request, background: true }, { ...here, capabilityAccess: capabilityAccessHolding([]) })
  expect(denied.content).toContain("background")
  const blocked = await dispatchTool(tool, { ...request, command: "vim" }, here)
  expect(blocked.content).toContain("Interactive command")
  for (const invalid of [{ mutates: true }, { persist_after_exit: true }, { cwd: "/project" }, { needs_this_computer: false, input_files: ["a"] }]) {
    expect((await dispatchTool(tool, { ...request, ...invalid }, here)).outcome).toBe("error")
  }
  expect(probe.launches).toHaveLength(2)
  expect(probe.launches[0]?.cwd).not.toBe(probe.launches[1]?.cwd)
  for (const { cwd } of probe.launches) {
    expect(cwd).not.toBe(here.executionCwd)
    expect(existsSync(cwd!)).toBe(false)
  }
})

function commandFixture(readOnly = false, immediate = false, operations = makeMockOps()) {
  const root = realpathSync(directory("machine-files-"))
  const host = oneMachine(root)
  const home = host.home()
  const { registry, foregroundBashHold, scratchDir, session } = home
  const agent = testAgent({ workTree: root, call: async (_id, _registry, _options, act) => await act(session) })
  const machine = environment(agent)
  const exits: PromiseWithResolvers<OwnedExit>[] = []
  const probe = ownedSpawnProbe(() => {
    const exit = Promise.withResolvers<OwnedExit>()
    if (readOnly || immediate) exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
    exits.push(exit)
    return makeMockOwnedProcess({ exited: exit.promise, terminate: async () => {
      exit.resolve({ code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" })
      return exit.promise
    } })
  })
  const tool = machine.tool("bash", createBashDefinition({ ...bashExecution(registry, foregroundBashHold), readOnly, operations }),
    { ...kernel, readOnly, backgroundTasks: registry, foregroundBashHold })
  const here = { ...context, executionCwd: root, projectRoot: root, executionEnvironment: machine, scratchDir, spawnOwned: probe.spawnOwned, capabilityAccess: capabilityAccessHolding(["background-commands"]) }
  const call = (args: RuntimeToolInput, signal?: AbortSignal) => dispatchTool(tool, { summary: "Check account", command: "check-account", needs_this_computer: true, ...args }, here, signal)
  const exit = (index: number, code = 0) => exits[index]?.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" })
  return {
    root, call, registry, probe, exit, foregroundBashHold, stored: home.stored, agent, here,
    async folder(index: number) {
      await eventually("the local launch", () => probe.launches.length > index)
      return probe.launches[index]!.cwd!
    },
    async [Symbol.asyncDispose]() {
      host.close()
      for (const index of exits.keys()) exit(index)
      await eventually("the command folders to close", () => probe.launches.every(({ cwd }) => !existsSync(cwd!)))
    },
  }
}

onSharedDisk("the command sees the current input and returns only the named new file before its result", async () => {
  await using run = commandFixture()
  const name = "request data/input"
  mkdirSync(join(run.root, "request data"))
  const request = { input_files: [`./${name}`] }
  for (const i of [0, 1]) {
    writeFileSync(join(run.root, name), `version ${i}`)
    const result = run.call({ ...request, command: `check-account > result/${i}`, output_files: [`result/${i}`] })
    const cwd = await run.folder(i)
    expect(readFileSync(join(cwd, name), "utf8")).toBe(`version ${i}`)
    writeFileSync(join(cwd, `result/${i}`), new Uint8Array([0, 255]))
    writeFileSync(join(cwd, "other"), "local")
    run.exit(i)
    expect((await result).outcome).toBe("ok")
    expect(existsSync(cwd)).toBe(false)
    expect([...readFileSync(join(run.root, `result/${i}`))]).toEqual([0, 255])
    expect(existsSync(join(run.root, "other"))).toBe(false)
  }
})

onSharedDisk("unsafe transfers, absent or oversized input and known collisions refuse before launch", async () => {
  await using run = commandFixture(false, true)
  const large = join(run.root, "large")
  writeFileSync(large, "")
  truncateSync(large, 50 * 1024 * 1024)
  symlinkSync(run.root, join(run.root, "alias"))
  symlinkSync("not-here", join(run.root, "dangling"))
  for (const args of [
    ...["..\\a", "/root", "C:\\root", ".git/config", ".flywheel/state", ".env.local", "x/../a"].map(path => ({ output_files: [path] })),
    { input_files: ["absent"] }, { input_files: ["a.txt", "large"] }, { input_files: ["alias/a.txt"] },
    { output_files: ["alias/result"] }, { output_files: ["dangling"] }, { output_files: ["a.txt"] },
    { output_files: ["a", "a/nested"] }, { input_files: ["a.txt"], output_files: ["a.txt"] },
  ]) {
    const result = await run.call(args)
    expect(result.outcome).toBe("error")
  }
  expect(run.probe.launches).toHaveLength(0)
})

onSharedDisk("a read-only agent cannot return a project file", async () => {
  await using run = commandFixture(true)
  expect((await run.call({ output_files: ["x"] })).content).toContain("read-only")
  expect(run.probe.launches).toHaveLength(0)
})

onSharedDisk("Detach and background keep different folders until exit and never replace a racing output", async () => {
  await using run = commandFixture()
  const args = { output_files: ["reply"] }
  const detached = run.call(args)
  const first = await run.folder(0)
  expect(run.foregroundBashHold.release("call-1")).toBe(true)
  expect(await detached).toMatchObject({ details: { releaseReason: "user_detach" } })
  expect(await run.call({ ...args, background: true })).toMatchObject({ details: { background: true } })
  const second = await run.folder(1)
  expect(first).not.toBe(second)
  writeFileSync(join(first, "reply"), "first")
  writeFileSync(join(second, "reply"), "second")
  run.exit(1)
  await eventually("second completion", () => run.stored.notices.size === 1)
  expect(existsSync(first)).toBe(true)
  expect(existsSync(second)).toBe(false)
  run.exit(0)
  await eventually("both completions", () => run.stored.notices.size === 2)
  expect(readFileSync(join(run.root, "reply"), "utf8")).toBe("second")
  expect([...run.stored.notices.values()].join(" ")).toContain("already exists")
  expect(run.probe.launches).toHaveLength(2)
})

onSharedDisk("an interrupt after staging prevents the project command from starting", async () => {
  const turn = new AbortController()
  const cleaned = Promise.withResolvers<void>()
  await using run = commandFixture(false, true, makeMockOps({
    writeScript: async () => { turn.abort(); return 0 },
    deleteScript: async () => cleaned.resolve(),
  }))
  const result = await run.call({ input_files: ["a.txt"] }, turn.signal)
  expect(turn.signal.aborted).toBe(true)
  await cleaned.promise
  expect(run.probe.launches).toHaveLength(0)
  expect(result.outcome).toBe("interrupted")
})

onSharedDisk("interrupting a held command ends the process once and discards its output", async () => {
  await using run = commandFixture()
  const turn = new AbortController()
  const result = run.call({ output_files: ["reply"] }, turn.signal)
  const cwd = await run.folder(0)
  writeFileSync(join(cwd, "reply"), "partial")
  turn.abort()
  expect((await result).outcome).toBe("interrupted")
  expect(run.probe.terminated).toHaveLength(1)
  expect(existsSync(cwd)).toBe(false)
  expect(existsSync(join(run.root, "reply"))).toBe(false)
})

onSharedDisk("a parked chat retains the staging machine through a background output transfer", async () => {
  await using run = commandFixture()
  const { root, registry, foregroundBashHold } = run
  const events: string[] = []
  const chat = await createChatEnvironment({
    workTree: root, projectRoot: root, userDataRoot: "/account", registry, continued: false, sessionId: "agent", signal: undefined,
    onFailure: message => { events.push(message) },
    claim: async () => {
      events.push("claim")
      const agent = testAgent({
        ...run.agent,
        land: async purpose => { events.push(purpose); return { kind: "landed" } },
        release: async cause => { events.push(cause) },
      })
      return { agent, release: agent.release }
    },
  })
  const tool = chat.tool("bash", createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps() }),
    { ...kernel, backgroundTasks: registry, foregroundBashHold })
  const result = await dispatchTool(tool, { summary: "Check account", command: "check-account", needs_this_computer: true, background: true, output_files: ["reply"] }, { ...run.here, executionEnvironment: chat })
  expect(result.outcome).toBe("ok")
  await chat.park?.()
  writeFileSync(join(await run.folder(0), "reply"), "done")
  run.exit(0)
  await eventually("the output to land", () => events.includes("settled") && registry.liveCommands().size === 0)
  expect(readFileSync(join(root, "reply"), "utf8")).toBe("done")
  expect(events).toEqual(["claim", "child", "end", "settled"])
})

onSharedDisk("a stopped watch discards its partial file", async () => {
  await using run = commandFixture()
  expect((await run.call({ watch: true, output_files: ["reply"] })).outcome).toBe("ok")
  const folder = await run.folder(0)
  writeFileSync(join(folder, "reply"), "partial")
  const [command] = run.registry.activeBackgroundCommands()
  expect(run.registry.liveCommands().get(command!.id)?.meta.summary).toBe("Project computer: Check account")
  expect(run.registry.terminateProcess(command!.id, "user")).toBe("requested")
  await eventually("watch completion", () => run.stored.notices.size === 1)
  expect(existsSync(folder)).toBe(false)
  expect(existsSync(join(run.root, "reply"))).toBe(false)
})

onSharedDisk("linked, missing, oversized or failed outputs never reach the machine or repeat a command", async () => {
  await using run = commandFixture()
  for (const [index, kind] of ["symlink", "hardlink", "missing", "large", "failed"].entries()) {
    const result = run.call({ output_files: ["first", "last"] })
    const cwd = await run.folder(index)
    writeFileSync(join(cwd, "first"), "first")
    const last = join(cwd, "last")
    if (kind === "symlink") symlinkSync(join(run.root, "a.txt"), last)
    if (kind === "hardlink") linkSync(join(cwd, "first"), last)
    if (kind === "large" || kind === "failed") writeFileSync(last, "partial")
    if (kind === "large") truncateSync(last, 50 * 1024 * 1024)
    run.exit(index, kind === "failed" ? 1 : 0)
    const ended = await result
    expect(ended.content).toContain("Do not repeat")
    expect(ended).toMatchObject({ outcome: "error", details: { exitCode: kind === "failed" ? 1 : 0 } })
    expect(existsSync(join(run.root, "first"))).toBe(false)
    expect(existsSync(join(run.root, "last"))).toBe(false)
  }
  expect(run.probe.launches).toHaveLength(5)
})

/** An environment whose machine never starts, unless `agent` says something else. */
function environment(agent: Partial<AgentMachine> = {}) {
  return createCloudEnvironment({ projectRoot: "/project", userDataRoot: "/account", release: () => {}, agent: testAgent(agent) })
}
function testAgent(agent: Partial<AgentMachine>): AgentMachine {
  const never = (): Promise<never> => new Promise(() => {})
  return {
    workTree: "/project", begin: () => {}, failure: undefined, inspect: never, call: never, news: () => undefined, continues: async () => {}, leaves: () => {},
    leftBehind: async () => undefined, land: never, kept: () => ({ files: [] }), release: async () => {}, ...agent,
  }
}
const kernel = testKernelToolDeps({ sessionId: "agent", backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }) })
const bash = createBashDefinition(bashExecution())
const context = dispatchedToolContext({ executionCwd: "/project", ...projectFolders("/project"), userDataRoot: "/account", sessionId: "agent", artifactScopeId: "agent", retrievalSessionId: "agent", scratchDir: "/scratch", readLedger: new FileReadLedger(), capabilityAccess: { available: () => true, admit: async () => { throw new Error("not asked") } } })

test("the agent's facts state the machine, and no model request waits for it", async () => {
  const made = environment()
  expect(made.label).toBe("cloud")
  expect(await made.facts("/project/src")).toEqual({ kind: "environment", workingDirectory: "/project/src", isGitRepo: true, isWorktree: false, platform: "linux", shell: "bash", osVersion: "Linux", remote: true })
  const { envBlock } = await made.snapshot({ projectRoot: "/project", executionCwd: "/project" }, async () => ({ envBlock: `Repo snapshot: a.txt\nArchitecture: ${process.arch}` }))
  expect(envBlock).toBe("Repo snapshot: a.txt\nArchitecture: arm64")
})

test("a child in a directory that only the machine has reads the block of the nearest directory here", async () => {
  const workTree = directory("cloud-environment-")
  mkdirSync(join(workTree, "src"))
  const { envBlock } = await environment({ workTree }).snapshot({ projectRoot: workTree, executionCwd: join(workTree, "src", "new", "deep") }, async ({ executionCwd }) => ({ envBlock: executionCwd }))
  expect(envBlock).toBe(join(workTree, "src"))
})

test("an agent that gets no machine any more fails at its next model request with the reason, which no model route reads as its own failure", async () => {
  const error: unknown = await environment({ failure: new Error("AWS refuses the identity.") }).facts("/project").catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(EnvironmentUnavailable)
  expect(error).toHaveProperty("message", "AWS refuses the identity.")
  expect(() => fromStreamError(error)).toThrow(EnvironmentUnavailable)
})

test("a tool on the machine sends a model the same bytes as on the project's computer", () => {
  const { name, description, inputSchema } = bash
  const own = environment().tool("bash", bash, kernel)
  expect({ name: own.name, description: own.description, inputSchema: own.inputSchema }).toEqual({ name, description, inputSchema })
  expect(own.execute).not.toBe(bash.execute)
})

test("a call that a lost machine cut answers with what the agent must know, and does not end its turn", async () => {
  const own = environment({ call: async () => { throw new MachineChanged("Your cloud machine was lost.") } }).tool("bash", bash, kernel)
  expect(await own.execute({ command: "ls", summary: "List" }, context)).toEqual({ content: "Your cloud machine was lost.", outcome: "error" })
})
