import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createCliLauncher } from "../../../../../../src/cli/account-service/runtime-launch.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { abortableSleep } from "../../../../../../src/infra/timing/abort.js"
import type { ExecutionEnvironment } from "../../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import { createCloudEnvironments } from "../../../../../../src/orchestration/modules/cloud-agents/agents/contribution.js"
import { startFilesOf } from "../../../../../../src/orchestration/modules/cloud-agents/landing/start-files.js"
import { createAwsClient } from "../../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { runMachine, terminateMachine } from "../../../../../../src/orchestration/modules/cloud-agents/aws/machines.js"
import { changeCloudAgentsProject } from "../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { createLiveStore } from "../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-store.js"
import { CLOUD_BASE, imageInputsOf } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import { createImageStore } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import { createHostWork } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-work.js"
import { hostDirectories } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-directories.js"
import type { ToolHost } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/tool-host.js"
import type { ExecutionEnvironmentLaunch } from "../../../../../../src/orchestration/module-contract/module-execution-environments.js"
import { buildSubagentCompleted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { readConversationBackgroundNotifications } from "../../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "../../../../../unit/orchestration/modules/cloud-agents/_fake-aws.js"
import { inMemorySockets, toolHost } from "../../../../../unit/orchestration/modules/cloud-agents/_in-memory-machine.js"
import { addSubagentChild } from "../../../../../unit/orchestration/session/_child-session-reconciliation-fixtures.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { noAccountRequests } from "../../../../../helpers/account-requests.js"
import { repoDefinitions } from "../../../../../helpers/project-definitions.js"
import { withExecutionEnvironments } from "../../../../../helpers/work-copy.js"
import { makeContext, TEST_RATIONALE } from "../../../../../unit/orchestration/agent-runtime/subagent/_fixtures.js"
import { createRoot, heldRunner, subagentChildHarnesses, waitForSettled } from "../../../../../unit/orchestration/modules/subagents/_subagent-child-fixtures.js"
import { landingHarness, withLine } from "../landing/_landing-harness.js"

/** The machines of a project across its runtimes, with real Git, real landings, the real store, and a real tool host for
 *  each machine, whose files are a second directory here. A machine runs Linux, so none of this runs on Windows. */

setDefaultTimeout(60_000)
const project = landingHarness()
const directory = temporaryDirectories()
let launcher: Awaited<ReturnType<typeof createCliLauncher>>
let run: OwnedCommandRunner
beforeAll(async () => {
  launcher = await createCliLauncher()
  run = ownedCommandRunner(launcher.scope)
})
afterAll(async () => { await launcher.dispose() })
const closers: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of closers.splice(0).toReversed()) await close() })

const PARENT = { sessionId: "chat", conversationId: "chat-conversation" }
const agentOf = (index: number): string => `child-${index}`

async function cloudProject() {
  const home = await project()
  const userDataRoot = directory("cloud-user-data-")
  const store = createSqliteEventStore(join(directory("cloud-store-"), "store.sqlite"))
  store.append(buildSessionMetadataAppend(PARENT.sessionId, buildSessionCreatedFact({
    kind: "chat", command: "chat", label: "Chat", lifecycleState: "active", executionCwd: home.root, conversationId: PARENT.conversationId, lastUpdated: "2026-01-01T00:00:00.000Z",
  })))
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const stop = new AbortController()
  const cloud = fakeAws()
  const aws = createAwsClient({ region: REGION, signal: stop.signal, credentials: signIn(), openBucket: cloud.openBucket, sleep: async () => {}, fetch: cloud.fetch })
  closers.push(() => {
    stop.abort()
    store.close()
  })

  const bundle = { digest: "0123456789abcdef", sha256: "0".repeat(64), bytes: 1, runtime: CLOUD_BASE.runtime, path: "/bundle" }
  const image = await home.capture("image")
  const packs = directory("cloud-image-")
  await home.landings.packInto(packs, image.directory, image.commit)
  const arn = cloud.arnOf("flywheel-project")
  await createImageStore(userDataRoot, "installed").update(arn, () => ({
    projectRoot: home.root, active: { version: "1.0", builtAt: 1, inputs: imageInputsOf(image, bundle) },
  }))
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  closers.push(async () => { await config.dispose() })
  await changeCloudAgentsProject(config, home.root, () => ({ profile: "work", region: REGION, account: ACCOUNT, agents: "cloud-machines", environment_files: [] }))

  interface TestMachine { readonly root: string; readonly sockets: ReturnType<typeof inMemorySockets>; readonly ready: Promise<ToolHost> }
  const machines = new Map<string, TestMachine>()
  /** The machine at an address, which boots from the image at its first socket. */
  const machineAt = (id: string): TestMachine => {
    const known = machines.get(id)
    if (known) return known
    const top = directory("cloud-machine-")
    const root = join(top, "project")
    let host: ToolHost | undefined
    const boot = async (): Promise<ToolHost> => {
      const work = createHostWork({ home: top, run, path: () => process.env.PATH, setupRan: async () => {} })
      await work.start(startFilesOf(image, { workTree: root, runsSetup: false }), { directory: packs })
      host = toolHost({ directories: hostDirectories, work: { ...work, start: (files, objects) => work.start({ ...files, workTree: root }, objects) } })
      return host
    }
    const made: TestMachine = { root, ready: boot(), sockets: inMemorySockets(() => {
      if (!host) throw new Error("the machine boots")
      return host
    }) }
    machines.set(id, made)
    return made
  }

  const machineOf = async (sessionId: string): Promise<string | undefined> => {
    for (const { payload } of await reader.readInFlight(sessionId, "cloud-machine.hold")) {
      if (typeof payload === "object" && payload !== null && "machineId" in payload && !("ending" in payload)) return String(payload.machineId)
    }
    return undefined
  }

  /** One runtime of Flywheel. Its `leave` is a planned exit. */
  const runtime = (managed = false) => {
    const told: string[] = []
    const environments = createCloudEnvironments("installed", {
      managedHost: async () => managed, aws: () => aws, bundle: async () => bundle,
      sleep: async (ms, signal) => { await abortableSleep(ms > 60_000 ? ms : 5, signal) },
      connection: {
        openSocket: (address, events) => machineAt(new URL(address.url).hostname.split(".")[0] ?? "").sockets.openSocket(address, events),
        timings: { tickMs: 5, reopenMs: 60_000, askMs: 60_000, retryMs: 5, longestRetryMs: 5, firstRetryMs: 5 },
      },
    })
    const served = environments.serve({
      directories: { projectRoot: home.root, userDataRoot }, projectionReader: reader, eventWriter: writer, launcher: launcher.scope,
      config, skillPackages: () => [], deliverNotification: async (_parent, { text }) => { told.push(text); return true },
    })
    let left: Promise<void> | undefined
    const leave = (): Promise<void> => {
      left ??= served.dispose()
      return left
    }
    closers.push(leave)
    const open = async (index: number, options: Partial<ExecutionEnvironmentLaunch> = {}): Promise<ExecutionEnvironment> => {
      const environment = await environments.open({
        sessionId: agentOf(index), projectRoot: home.root, executionCwd: home.root, publishes: false, needsThisComputer: false, continued: false, headless: false,
        repeatsMeasurement: async () => false, onWait: () => {}, ...options,
      })
      if (!environment) throw new Error("the agent works on the project's computer")
      return environment
    }
    return { told, leave, open, environments }
  }

  return {
    home, userDataRoot, store, reader, cloud, aws, arn, runtime, machineOf, machineAt, config,
    running: (): string[] => cloud.machines.filter(({ state }) => state === "RUNNING").map(({ microvmId }) => microvmId),
    /** Starts an agent whose machine has its files, and answers the environment and the folder of its files there. */
    async started(from: ReturnType<typeof runtime>, index: number, options: Partial<ExecutionEnvironmentLaunch> = {}) {
      if (!options.continued) await addSubagentChild(store, writer, home.root, PARENT.sessionId, PARENT.conversationId, index, "created")
      const environment = await from.open(index, options)
      await environment.mutationPath(join(options.executionCwd ?? home.root, "lines.txt"))
      const id = await machineOf(agentOf(index)) ?? ""
      const { root } = machineAt(id)
      return {
        environment, id,
        write: (path: string, text: string): void => { writeFileSync(join(root, path), text) },
        text: (path: string): string => readFileSync(join(root, path), "utf8"),
      }
    },
    /** The run of an agent ends while no runtime hears of it. */
    async completes(index: number): Promise<void> {
      const child = createSessionFactWriter({ sessionId: agentOf(index), writer })
      await child.record(buildSubagentCompleted({ childRunId: `run-${index}`, status: "completed", isError: false, content: "Done.", durationMs: 1 }))
      child.dispose()
    },
    left: async (index: number): Promise<readonly unknown[]> => (await reader.readInFlight(agentOf(index), "cloud-machine.agent")).map(({ payload }) => payload),
  }
}

async function until(what: string, holds: () => Promise<boolean> | boolean): Promise<void> {
  for (let turn = 0; turn < 1_000; turn += 1) {
    if (await holds()) return
    await Bun.sleep(10)
  }
  throw new Error(`never: ${what}`)
}

const dispatchHarness = subagentChildHarnesses()

test.skipIf(process.platform === "win32")("a managed chat dispatches two separate machines from its edit and reads both returns on its original machine", async () => {
  const { home, runtime, running, machineOf, machineAt, config } = await cloudProject()
  const place = (agents: "this-computer" | "cloud-machines") => changeCloudAgentsProject(config, home.root, () => ({ profile: "work", region: REGION, account: ACCOUNT, agents, environment_files: [] }))
  await place("this-computer")
  const { environments } = runtime(true)
  const runner = heldRunner()
  const harness = dispatchHarness(runner.createAgent)
  try {
    const { sessionId, conversationId } = await createRoot(harness.manager)
    const failures: string[] = []
    const chat = await environments.open({
      sessionId, projectRoot: home.root, executionCwd: home.root, publishes: false, needsThisComputer: false, headless: false, continued: false,
      chat: { onFailure: message => { failures.push(message) } }, commands: () => harness.backgroundTasks, repeatsMeasurement: async () => false, onWait: () => {},
    })
    if (!chat) throw new Error("The chat did not get a workspace")
    await chat.mutationPath(home.at("local.txt"))
    expect(running()).toEqual([])
    await chat.park?.()
    await place("cloud-machines")
    await chat.mutationPath(home.at("root.txt"))
    const id = await machineOf(sessionId)
    if (!id) throw new Error("No machine for the first edit")
    const root = machineAt(id).root
    writeFileSync(join(root, "root.txt"), "chat edit")
    const composition = withExecutionEnvironments(composeFirstPartyModules(), environments.open)
    const tool = harness.tool(sessionId, {
      agentRegistry: repoDefinitions().personas(), moduleSelection: () => composition,
      inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: chat },
    })
    const launches = await Promise.all(["first", "second"].map(toolUseId => tool.execute(
      { persona: "general", prompt: "Make an edit.", rationale: TEST_RATIONALE },
      makeContext({ projectRoot: home.root, executionCwd: home.root, conversationId, toolUseId, availableTools: new Set(["read"]) }),
    )))
    expect(launches.map(item => item.outcome)).toEqual(["ok", "ok"])
    await until("both children run", () => runner.options.length === 2)
    const children = await Promise.all(runner.options.map(async ({ conversation, runtimeSurfaces }, index) => {
      if (conversation.kind !== "durable-tree") throw new Error("Missing child identity")
      await runtimeSurfaces?.executionEnvironment?.mutationPath(home.at("root.txt"))
      const child = await machineOf(conversation.sessionId)
      if (!child) throw new Error("Missing child machine")
      const childRoot = machineAt(child).root
      expect(readFileSync(join(childRoot, "root.txt"), "utf8")).toBe("chat edit")
      writeFileSync(join(childRoot, index + ".txt"), "child " + index)
      return child
    }))
    expect(new Set([id, ...children]).size).toBe(3)
    for (const result of runner.results) result.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await waitForSettled(harness, sessionId)
    await place("this-computer")
    await chat.mutationPath(home.at("root.txt"))
    expect(await machineOf(sessionId)).toBe(id)
    for (const index of [0, 1]) expect(readFileSync(join(root, index + ".txt"), "utf8")).toBe("child " + index)
    await chat.park?.()
    await until("all machines released", () => running().length === 0)
    await chat.mutationPath(home.at("local.txt"))
    expect(running()).toEqual([])
    expect(failures).toEqual([])
  } finally {
    await harness.close()
  }
})

describe.skipIf(process.platform === "win32")("an agent that ended while no runtime ran", () => {
  test("has its work landed from its machine when the project opens, and then the machine ends", async () => {
    const { home, runtime, started, completes, running, left } = await cloudProject()
    const first = runtime()
    const { write } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await first.leave()
    await completes(1)
    expect(home.text("lines.txt")).not.toContain("agent")

    const next = runtime()
    await until("the machine ends", () => running().length === 0)
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
    await until("the state goes", async () => (await left(1)).length === 0)
    expect(next.told).toEqual([])
  })

  test("has its parent told of work that does not land, whose copy stays after the machine ended", async () => {
    const { home, runtime, started, completes, running, left, reader } = await cloudProject()
    const first = runtime()
    const { write } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await first.leave()
    await completes(1)
    home.write("lines.txt", withLine(2, "person"))

    const next = runtime()
    await until("the parent is told", () => next.told.length > 0)
    expect(next.told).toEqual([expect.stringMatching(/ended before its last changes reached the project[\s\S]*lines\.txt/)])
    expect(await readConversationBackgroundNotifications(reader, PARENT.sessionId, PARENT.conversationId)).toHaveLength(1)
    expect(home.text("lines.txt")).toBe(withLine(2, "person"))
    await until("the machine ends", () => running().length === 0)
    expect(await left(1)).toMatchObject([{ settled: true }])
  })
})

describe.skipIf(process.platform === "win32")("the kept changes of an agent", () => {
  /** An agent whose capture stayed here, because its last landing met a line that the person changed and now took back. */
  const keptOf = async (of: Awaited<ReturnType<typeof cloudProject>>): Promise<string> => {
    const { home, runtime, started } = of
    const first = runtime()
    const { id, write, environment } = await started(first, 1)
    const text = home.text("lines.txt")
    write("lines.txt", withLine(2, "agent"))
    home.write("lines.txt", withLine(2, "person"))
    expect(await environment.workCopy?.land("pause")).toMatchObject({ kind: "unlanded" })
    home.write("lines.txt", text)
    await first.leave()
    return id
  }

  test("land when the project opens although its machine, its hold, and the project's image are gone", async () => {
    const made = await cloudProject()
    const { home, store, reader, userDataRoot, arn, aws, runtime, completes, left } = made
    await terminateMachine(aws, await keptOf(made))
    await completes(1)
    for (const { key } of await reader.readInFlight(agentOf(1), "cloud-machine.hold")) store.dropInFlight(agentOf(1), "cloud-machine.hold", key)
    await createImageStore(userDataRoot, "installed").update(arn, () => undefined)
    runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
  })

  test("stay out of the project's directory when a copy of the project opens", async () => {
    const made = await cloudProject()
    const { home, store, reader, runtime, completes, left } = made
    await keptOf(made)
    await completes(1)
    for (const kind of ["cloud-machine.agent", "cloud-machine.hold"]) {
      for (const { key, payload } of await reader.readInFlight(agentOf(1), kind)) store.putInFlight(agentOf(1), kind, key, { ...payload, owner: { installation: "here", lane: "installed", projectRoot: "/source" } })
    }
    const text = home.text("lines.txt")
    const copy = runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    await copy.leave()
    expect([home.text("lines.txt"), copy.told]).toEqual([text, []])
  })

  test("land before a Resume that comes while the project opens gets its files", async () => {
    const made = await cloudProject()
    const { home, runtime, started, completes, running } = made
    const id = await keptOf(made)
    await completes(1)
    const next = runtime()
    const resumed = await started(next, 1, { continued: true })
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
    expect(resumed.text("lines.txt")).toBe(withLine(2, "agent"))
    await until("only the machine of the Resume runs", () => running().length === 1)
    expect([resumed.id === id, running(), next.told]).toEqual([false, [resumed.id], []])
  })

  test("land for a Cancel that a Resume overtakes, which then gets a machine of its own", async () => {
    const made = await cloudProject()
    const { runtime, started } = made
    await keptOf(made)
    const next = runtime()
    const canceled = await next.open(1, { continued: true, settles: true })
    const resumed = started(next, 1, { continued: true })
    expect(await Promise.race([resumed.then(() => "opened"), Bun.sleep(50).then(() => "waits")])).toBe("waits")
    expect(await canceled.workCopy?.land("end")).toEqual({ kind: "landed" })
    canceled.workCopy?.release("settled")
    expect((await resumed).text("lines.txt")).toBe(withLine(2, "agent"))
  })
})

describe.skipIf(process.platform === "win32")("a runtime that opens a project", () => {
  test("ends the machines that nobody holds, and spares that of an agent that waits and that of another image", async () => {
    const { runtime, started, running, aws, arn, cloud } = await cloudProject()
    const first = runtime()
    const { id } = await started(first, 1)
    await first.leave()
    const request = async (imageArn: string, clientToken: string): Promise<string> =>
      (await runMachine(aws, { imageArn, imageVersion: "1.0", clientToken, maximumSeconds: 28_800, idle: { suspendAfterSeconds: 300, endAfterSeconds: 3_600 } })).microvmId
    const orphan = await request(arn, "orphan")
    const foreign = await request(cloud.arnOf("flywheel-another"), "foreign")

    runtime()
    await until("the sweep", () => !running().includes(orphan))
    expect(running()).toEqual([id, foreign])
  })

  test("continues an agent on its machine with its files", async () => {
    const { home, runtime, started, running } = await cloudProject()
    const first = runtime()
    const { id, write } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await first.leave()

    const next = await started(runtime(), 1, { continued: true })
    expect([next.id, running()]).toEqual([id, [id]])
    expect(next.text("lines.txt")).toBe(withLine(2, "agent"))
    expect(await next.environment.workCopy?.land("handoff")).toEqual({ kind: "landed" })
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
  })
})

describe.skipIf(process.platform === "win32")("work that did not land", () => {
  test("goes to the machine of the attempt that replaces the agent", async () => {
    const { home, runtime, started, running } = await cloudProject()
    const only = runtime()
    const { write, environment } = await started(only, 1)
    write("lines.txt", withLine(2, "agent"))
    home.write("lines.txt", withLine(2, "person"))
    expect(await environment.workCopy?.land("end")).toMatchObject({ kind: "unlanded" })
    environment.workCopy?.release("settled")

    const next = await started(only, 2, { replacedSession: async () => agentOf(1) })
    expect(next.text("lines.txt")).toBe(withLine(2, "agent"))
    await until("only the new machine runs", () => running().length === 1)
  })

  test("waits for a Resume that overtakes the end of the run before it", async () => {
    const { home, runtime, started } = await cloudProject()
    const only = runtime()
    const { write, environment, id } = await started(only, 1)
    write("lines.txt", withLine(2, "agent"))
    home.write("lines.txt", withLine(2, "person"))
    await environment.workCopy?.land("end")
    environment.workCopy?.release("settled")
    const next = await started(only, 1, { continued: true })
    expect(next.id).not.toBe(id)
    expect(next.text("lines.txt")).toBe(withLine(2, "agent"))
  })
})

test.skipIf(process.platform === "win32")("agents that start together share one reading of the directory, and a later one sees what changed since", async () => {
  const { home, runtime, started, userDataRoot } = await cloudProject()
  const only = runtime()
  home.write("first.txt", "first\n")
  const together = await Promise.all([started(only, 1), started(only, 2), started(only, 3)])
  expect(together.map(({ text }) => text("first.txt"))).toEqual(["first\n", "first\n", "first\n"])
  home.write("second.txt", "second\n")
  expect((await started(only, 4)).text("second.txt")).toBe("second\n")
  await only.leave()
  const live = createLiveStore(userDataRoot, "installed").read().get(home.root)
  expect(live).toBeDefined()
  expect(live?.outdated).toBeUndefined()
})

test.skipIf(process.platform === "win32")("only the project's own setup changes its image, but another checkout runs its own script", async () => {
  const { home, runtime, started, userDataRoot } = await cloudProject()
  const store = createLiveStore(userDataRoot, "installed")
  const other = directory("cloud-checkout-")
  await home.git("worktree", "add", "--detach", other)
  home.write(".agents/setup", "echo main > installed.txt\n")
  const first = runtime()
  mkdirSync(join(other, ".agents"))
  writeFileSync(join(other, ".agents", "setup"), "echo other > installed.txt\n")
  const alternate = await started(first, 1, { executionCwd: other })
  expect(alternate.text("installed.txt")).toBe("other\n")
  await first.leave()
  expect(store.read().get(home.root)?.outdated).toBeUndefined()

  const next = runtime()
  expect((await started(next, 2)).text("installed.txt")).toBe("main\n")
  await next.leave()
  expect(store.read().get(home.root)?.outdated?.reasons).toEqual(["setup-script"])
})
