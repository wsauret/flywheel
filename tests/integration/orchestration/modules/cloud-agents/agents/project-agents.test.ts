import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createMachineHolds, runHeld } from "../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import { runMachine, terminateMachine } from "../../../../../../src/orchestration/modules/cloud-agents/aws/machines.js"
import { changeCloudAgentsProject } from "../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { capturesFolder } from "../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-state.js"
import { createLiveStore } from "../../../../../../src/orchestration/modules/cloud-agents/agents/live/live-store.js"
import { createAccessStore } from "../../../../../../src/orchestration/modules/cloud-agents/control/access-store.js"
import { createImageStore } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import { readConversationBackgroundNotifications } from "../../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { withLine } from "../landing/_landing-harness.js"
import { agentOf, cloudProjects, PARENT, until } from "./_cloud-project.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { ACCOUNT, REGION } from "../../../../../unit/orchestration/modules/cloud-agents/_fake-aws.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { noAccountRequests } from "../../../../../helpers/account-requests.js"
import { repoDefinitions } from "../../../../../helpers/project-definitions.js"
import { withExecutionEnvironments } from "../../../../../helpers/work-copy.js"
import { makeContext, TEST_RATIONALE } from "../../../../../unit/orchestration/agent-runtime/subagent/_fixtures.js"
import { createRoot, heldRunner, subagentChildHarnesses, waitForSettled } from "../../../../../unit/orchestration/modules/subagents/_subagent-child-fixtures.js"

/** The machines of a project across its runtimes. A machine runs Linux, so none of this runs on Windows. */

setDefaultTimeout(60_000)
const directory = temporaryDirectories()
const cloudProject = cloudProjects()
type CloudProject = Awaited<ReturnType<typeof cloudProject>>

/** An agent whose capture stayed here, because its last landing met a line that the person changed and now took back. */
async function keptOf({ root, runtime, started }: CloudProject): Promise<string> {
  const first = runtime()
  const { id, write, environment } = await started(first, 1)
  const lines = join(root, "lines.txt")
  const text = readFileSync(lines, "utf8")
  write("lines.txt", withLine(2, "agent"))
  writeFileSync(lines, withLine(2, "person"))
  expect(await environment.workCopy?.land("pause")).toMatchObject({ kind: "unlanded" })
  writeFileSync(lines, text)
  await first.leave()
  return id
}

const dispatchHarness = subagentChildHarnesses()

test.skipIf(process.platform === "win32")("a managed chat dispatches two separate machines from its edit and reads both returns on its original machine", async () => {
  const { home, runtime, running, machineOf, machineAt, own: { config } } = await cloudProject()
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
  test.each(["completed", "partial", "failed"] as const)("lands %s work from the original machine and ends it", async (status) => {
    const { home, runtime, started, completes, running, left } = await cloudProject()
    const first = runtime()
    const { write } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await first.leave()
    await completes(1, status)
    expect(home.text("lines.txt")).not.toContain("agent")

    const next = runtime(false, status === "completed" ? "installed" : "dev")
    await until("the machine ends", () => running().length === 0)
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
    await until("the state goes", async () => (await left(1)).length === 0)
    expect(next.told).toEqual([])
    expect(next.calls).toContainEqual({ origin: "installed", action: "TerminateMicrovm" })
    if (status !== "completed") {
      const resumed = await started(next, 1, { continued: true })
      expect(resumed.text("lines.txt")).toBe(withLine(2, "agent"))
      expect(await left(1)).toMatchObject([{ owner: { lane: "installed" } }])
    }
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
  test("land when the project opens although its machine, its hold, and the project's image are gone", async () => {
    const made = await cloudProject()
    const { home, own: { userDataRoot }, store, reader, arn, aws, runtime, completes, left } = made
    await terminateMachine(aws, await keptOf(made))
    await completes(1)
    for (const { key } of await reader.readInFlight(agentOf(1), "cloud-machine.hold")) store.dropInFlight(agentOf(1), "cloud-machine.hold", key)
    await createImageStore(userDataRoot, "installed").update(arn, () => undefined)
    runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
  })

  test("stay with the project when a copy of its folder opens, which drops them there", async () => {
    const made = await cloudProject()
    const { home, runtime, reopen, completes, left } = made
    await keptOf(made)
    await completes(1)
    const text = home.text("lines.txt")
    const copy = join(dirname(home.root), "copy")
    await reopen(copy, { change: () => { cpSync(home.root, copy, { recursive: true }) } })
    const there = runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    await there.leave()
    expect(await made.reader.readInFlight(agentOf(1), "cloud-machine.hold")).toEqual([])
    expect([readFileSync(join(copy, "lines.txt"), "utf8"), home.text("lines.txt"), there.told]).toEqual([text, text, []])

    await reopen(home.root)
    runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    expect([readFileSync(join(copy, "lines.txt"), "utf8"), home.text("lines.txt")]).toEqual([text, withLine(2, "agent")])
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

  test.each([
    ["dev", "installed", false], ["dev", "installed", true],
    ["installed", "dev", false], ["installed", "dev", true],
  ] as const)("reattaches commands from %s in %s and back with a destination image: %p", async (origin, destination, both) => {
    const project = await cloudProject({ data: "entry", lane: origin })
    const { home, own, runtime, started, reopen, running, left } = project
    if (both) await own.setUp(home.root, destination)
    const first = runtime()
    const remote = await started(first, 1)
    const edit = withLine(2, "agent")
    remote.write("lines.txt", edit)
    const notices: string[] = []
    const registry = () => createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text) } })
    await project.runsCommand(remote.environment, 1, registry(), { command: "make", summary: "Build the app" })
    const file = join(capturesFolder(project.directories.stateDir), agentOf(1))
    await until("the edit is captured", () => existsSync(file))
    await first.leave()
    await reopen()
    const owner = { lane: origin, installation: createImageStore(own.userDataRoot, origin).installation() }
    const other = runtime(false, destination)
    const adopted = registry()
    const resumed = await started(other, 1, { continued: true, commands: () => adopted })
    expect(resumed.id).toBe(remote.id)
    expect([...adopted.liveCommands().values()].map(({ meta }) => meta.summary)).toEqual(["Build the app"])
    await other.leave()
    expect(await left(1)).toMatchObject([{ owner, placedOn: { commands: { [agentOf(1)]: ["Build the app"] } } }])
    expect(running()).toEqual([remote.id])

    await reopen()
    const commands = registry()
    const back = await started(runtime(), 1, { continued: true, commands: () => commands })
    expect(back.id).toBe(remote.id)
    expect([...commands.liveCommands().values()].map(({ meta }) => meta.summary)).toEqual(["Build the app"])
    remote.endCommands()
    await until("the command ends", () => commands.liveCommands().size === 0)
    expect(notices).toHaveLength(1)
    expect(await back.environment.workCopy?.land("handoff")).toEqual({ kind: "landed" })
    expect(home.text("lines.txt")).toBe(edit)
  })

  test("a paused agent replaces its expired machine through the origin and comes back with the same owner", async () => {
    const project = await cloudProject({ lane: "dev" })
    const { home, own, runtime, aws, started, running, left, reader, arn, cloud } = project
    const expired = await keptOf(project)
    await terminateMachine(aws, expired)
    await own.setUp(home.root, "installed")
    for (const lane of ["dev", "installed"] as const) {
      await createAccessStore(own.userDataRoot, lane).assess(home.root, { account: ACCOUNT, region: REGION }, { digest: lane, proposals: [], gaps: [`Unavailable in ${lane}.`] })
    }
    const orphan = await runMachine(aws, { imageArn: arn, imageVersion: "1.0", clientToken: "orphan", maximumSeconds: 28_800, idle: { suspendAfterSeconds: 300, endAfterSeconds: 3_600 } })
    const next = runtime(false, "installed")
    const fresh = await started(next, 2)
    const before = next.calls.length
    const resumed = await started(next, 1, { continued: true })
    expect(next.calls.slice(before)).toContainEqual({ origin: "dev", action: "RunMicrovm" })
    expect(next.calls.filter(call => call.action === "ListMicrovms")).toEqual([{ origin: "installed", action: "ListMicrovms" }])
    expect(resumed.text("lines.txt")).toBe(withLine(2, "agent"))
    expect(cloud.machines.find(m => m.microvmId === fresh.id)?.imageArn).not.toBe(arn)
    expect(running()).toEqual([orphan.microvmId, fresh.id, resumed.id])
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
    const result = await project.runsCommand(resumed.environment, 1, tasks, { command: "make", summary: "Build the app" })
    expect(JSON.stringify(result)).toContain("Unavailable in dev.")
    resumed.endCommands()
    await until("the build ends", () => tasks.liveCommands().size === 0)
    resumed.environment.workCopy?.release("paused")
    await next.leave()
    const owner = { installation: createImageStore(own.userDataRoot, "dev").installation(), lane: "dev" }
    expect(await left(1)).toMatchObject([{ owner, placedOn: { phase: "rested" } }])
    expect(await reader.readInFlight(agentOf(1), "cloud-machine.hold")).toMatchObject([{ payload: { owner, imageArn: arn, machineId: resumed.id } }])
    const back = await started(runtime(), 1, { continued: true })
    expect(back.id).toBe(resumed.id)
    expect(await back.environment.workCopy?.land("end")).toEqual({ kind: "landed" })
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
  })

  test.each(["original", "legacy"] as const)("uses the %s placement after a crash before either machine record", async (format) => {
    const { home, runtime, own, started, left, arn, cloud, store } = await cloudProject({ lane: "dev" })
    if (format === "original") {
      const first = runtime()
      expect(await started(first, 1, { signal: AbortSignal.abort() }).catch(String)).toContain("Abort")
      await first.leave()
      await own.setUp(home.root, "installed")
    } else {
      store.append({
        aggregateId: `session:${agentOf(1)}`, sessionId: agentOf(1), actor: "flywheel", timestamp: Date.now(), type: "cloud_machine.placed", version: 1,
        payload: { place: "cloud-machine", account: ACCOUNT, region: REGION, workTree: home.root },
      })
    }
    expect(await left(1)).toEqual([])
    expect(cloud.machines).toEqual([])
    const resumed = await started(runtime(false, "installed"), 1, { continued: true })
    expect(cloud.machines).toMatchObject([{ microvmId: resumed.id, imageArn: arn }])
  })

  test("an unanswered launch repeats its token through the origin before the agent has a state", async () => {
    const { runtime, started, running, store, reader, left, own, home, arn, aws } = await cloudProject()
    const first = runtime()
    expect(await started(first, 1, { signal: AbortSignal.abort() }).catch(String)).toContain("Abort")
    await first.leave()
    const owner = { projectRoot: home.root, installation: createImageStore(own.userDataRoot, "installed").installation(), lane: "installed" } as const
    const holds = createMachineHolds({ reader, writer: asAsyncEventWriter(store), owner })
    const hold = await holds.write({ sessionId: agentOf(1), imageArn: arn, imageVersion: "1.0" })
    // AWS accepted the request but the runtime exited before it could name or connect to the machine.
    const { microvmId: id } = await runHeld(aws, hold)
    expect(await left(1)).toEqual([])
    const next = await started(runtime(false, "dev"), 1, { continued: true })
    expect([next.id, running()]).toEqual([id, [id]])
    expect(await left(1)).toMatchObject([{ owner }])
    expect(await reader.readInFlight(agentOf(1), "cloud-machine.hold")).toMatchObject([{ key: hold.clientToken, payload: { owner, machineId: id } }])
  })

  test.each(["missing", "malformed", "wrong image", "wrong machine", "mixed owners", "refused"] as const)("preserves a capture when the origin is %s", async (fault) => {
    const project = await cloudProject({ lane: "dev" })
    const { home, own, runtime, left, running, store, reader, cloud } = project
    const id = await keptOf(project)
    await own.setUp(home.root, "installed")
    const path = join(own.userDataRoot, "cloud-agents", "dev.json")
    const capture = join(capturesFolder(project.directories.stateDir), agentOf(1))
    const saved = [await left(1), readFileSync(capture)]
    const [hold] = await reader.readInFlight(agentOf(1), "cloud-machine.hold")
    if (!hold) throw new Error("Missing request")
    switch (fault) {
      case "refused": cloud.denied.add("lambda:GetMicrovm"); break
      case "missing": renameSync(path, path + ".saved"); break
      case "malformed": writeFileSync(path, "{"); break
      case "wrong image": store.putInFlight(agentOf(1), "cloud-machine.hold", hold.key, { ...hold.payload, imageArn: cloud.arnOf("flywheel-another") }); break
      case "wrong machine": cloud.machines[0]!.imageArn = cloud.arnOf("flywheel-another"); break
      case "mixed owners": store.putInFlight(agentOf(1), "cloud-machine.hold", "ambiguous", { ...hold.payload, owner: { projectRoot: home.root, lane: "installed", installation: createImageStore(own.userDataRoot, "installed").installation()! } }); break
    }
    const before = await reader.readInFlight(agentOf(1), "cloud-machine.hold")
    const other = runtime(false, "installed")
    expect(await other.open(1, { continued: true }).catch(String)).toMatch(fault === "refused" ? /GetMicrovm.*dev.*retry/i : /original.*retry/i)
    await other.leave()
    expect(createLiveStore(own.userDataRoot, "installed").read().get(home.root)?.refused).toBeUndefined()
    expect([await left(1), readFileSync(capture)]).toEqual(saved)
    expect(await reader.readInFlight(agentOf(1), "cloud-machine.hold")).toEqual(before)
    expect(running()).toEqual([id])
  })

  test("keeps the origin on an unconfirmed end and retries only that end with the same identity", async () => {
    const { runtime, started, completes, reader, running, own, cloud } = await cloudProject()
    const first = runtime()
    const { id } = await started(first, 1)
    await first.leave()
    await completes(1)
    cloud.denied.add("lambda:TerminateMicrovm")
    const next = runtime(false, "dev")
    await until("the end was requested", () => next.calls.some(call => call.action === "TerminateMicrovm"))
    await next.leave()
    const owner = { installation: createImageStore(own.userDataRoot, "installed").installation(), lane: "installed" }
    expect(await reader.readInFlight(agentOf(1), "cloud-machine.hold")).toMatchObject([{ payload: { owner, machineId: id, ending: true } }])
    cloud.denied.clear()
    const again = runtime(false, "dev")
    await until("the machine ended", () => running().length === 0)
    expect(again.calls).toContainEqual({ origin: "installed", action: "TerminateMicrovm" })
    expect(again.calls.some(call => call.action === "ListMicrovms")).toBeFalse()
  })

  test("an unverified request without agent state blocks only its own launch", async () => {
    const { home, own, runtime, started, store, running, left } = await cloudProject()
    const first = runtime()
    const { id } = await started(first, 1)
    await first.leave()
    // A request can be durable before the first directory capture.
    store.dropInFlight(agentOf(1), "cloud-machine.agent", "agent")
    await own.setUp(home.root, "dev")
    writeFileSync(join(own.userDataRoot, "cloud-agents", "installed.json"), "unreadable")
    const other = runtime(false, "dev")
    expect(await other.open(1, { continued: true }).catch(String)).toMatch(/original.*retry/i)
    const next = await started(other, 2)
    expect(running()).toEqual([id, next.id])
    expect(await left(1)).toEqual([])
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
  const { home, runtime, started, own: { userDataRoot } } = await cloudProject()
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
  const { home, runtime, started, own: { userDataRoot } } = await cloudProject()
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

describe.skipIf(process.platform === "win32").each(["folder", "entry"] as const)("a project whose folder was renamed while its data is in its %s", (data) => {
  /** Renames the folder of the closed project, and answers its new path. */
  const rename = async ({ home, reopen }: CloudProject): Promise<string> => {
    const renamed = join(dirname(home.root), "renamed")
    await reopen(renamed, { change: () => { renameSync(home.root, renamed) } })
    return renamed
  }

  test("gets the work that did not land, in the renamed folder", async () => {
    const made = await cloudProject({ data })
    const { home, runtime, completes, running, left } = made
    await keptOf(made)
    await completes(1)
    const renamed = await rename(made)
    const next = runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    expect([readFileSync(join(renamed, "lines.txt"), "utf8"), next.told, existsSync(home.root)]).toEqual([withLine(2, "agent"), [], false])
    await until("the machine ends", () => running().length === 0)
  })

  test("brings the files of the machine that still runs to one with the new paths, and starts new agents on its image", async () => {
    const made = await cloudProject({ data })
    const { runtime, started, running } = made
    const first = runtime()
    const { id, write } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await first.leave()
    const renamed = await rename(made)
    const later = runtime()
    const next = await started(later, 1, { continued: true })
    expect(next.id).not.toBe(id)
    expect(running()).toEqual([next.id])
    expect(next.text("lines.txt")).toBe(withLine(2, "agent"))
    // The agent first hears of the other machine.
    expect(await next.environment.workCopy?.land("handoff")).toMatchObject({ kind: "refused" })
    expect(await next.environment.workCopy?.land("handoff")).toEqual({ kind: "landed" })
    expect(readFileSync(join(renamed, "lines.txt"), "utf8")).toBe(withLine(2, "agent"))
    expect((await started(later, 2)).text("lines.txt")).toBe(withLine(2, "agent"))
  })

  test("keeps the machine while a command runs there, and brings its scratch files before the machine ends", async () => {
    const made = await cloudProject({ data })
    const { runtime, started, running, runsCommand, directories: before } = made
    const first = runtime()
    const { environment, id, write, endCommands } = await started(first, 1)
    write("lines.txt", withLine(2, "agent"))
    await runsCommand(environment, 1, createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }), { command: "make", summary: "Build the app" })
    await first.leave()
    const renamed = await rename(made)

    const notices: string[] = []
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text) } })
    const again = await runtime().open(1, { continued: true, commands: () => registry })
    const call = () => again.mutationPath(join(renamed, "lines.txt"))
    expect([...registry.liveCommands().values()].map(({ meta }) => meta.summary)).toEqual(["Build the app"])
    expect(await call().catch(String)).toContain("- Build the app")
    expect(running()).toEqual([id])

    // The disk of the machine has the former paths, and this computer has the project's folder nowhere there.
    const scratch = join("sessions", agentOf(1), "scratch")
    mkdirSync(join(before.stateDir, scratch), { recursive: true })
    writeFileSync(join(before.stateDir, scratch, "note.md"), "from the machine\n")
    endCommands()
    await until("the command ends", () => registry.liveCommands().size === 0)
    await call()
    expect(notices).toHaveLength(1)
    expect(running()).toHaveLength(1)
    expect(running()).not.toContain(id)
    expect(readFileSync(join(made.directories.stateDir, scratch, "note.md"), "utf8")).toBe("from the machine\n")
    expect(await again.workCopy?.land("end")).toEqual({ kind: "landed" })
    expect(readFileSync(join(renamed, "lines.txt"), "utf8")).toBe(withLine(2, "agent"))
  })

  test("goes on with its kept changes on another machine when the first one is gone", async () => {
    const made = await cloudProject({ data })
    const { aws, runtime, started } = made
    await terminateMachine(aws, await keptOf(made))
    const renamed = await rename(made)
    writeFileSync(join(renamed, "later.txt"), "later\n")
    const next = await started(runtime(), 1, { continued: true })
    expect(next.text("lines.txt")).toBe(withLine(2, "agent"))
    expect(await next.environment.workCopy?.land("handoff")).toMatchObject({ kind: "refused" })
    expect(await next.environment.workCopy?.land("end")).toEqual({ kind: "landed" })
    expect(readFileSync(join(renamed, "lines.txt"), "utf8")).toBe(withLine(2, "agent"))
  })
})

test.skipIf(process.platform === "win32")("a folder that is copied to the first path of a renamed project takes over nothing of it", async () => {
  const made = await cloudProject()
  const { home, runtime, reopen, completes, left } = made
  await keptOf(made)
  await completes(1)
  const text = home.text("lines.txt")
  const renamed = join(dirname(home.root), "renamed")
  await reopen(renamed, { change: () => { renameSync(home.root, renamed) } })
  await reopen(home.root, { change: () => { cpSync(renamed, home.root, { recursive: true }) } })
  const there = runtime()
  await until("the state goes", async () => (await left(1)).length === 0)
  await there.leave()
  expect([home.text("lines.txt"), there.told]).toEqual([text, []])
  await reopen(renamed)
  runtime()
  await until("the state goes", async () => (await left(1)).length === 0)
  expect(readFileSync(join(renamed, "lines.txt"), "utf8")).toBe(withLine(2, "agent"))
})

describe.skipIf(process.platform === "win32").each([
  ["the same path", true], ["another path", true], ["another path", false],
] as const)("a second store of a container that had the project at %s, where the person's Flywheel has cloud agents: %p", (path, isSetUp) => {
  test("brings the work of its agents that did not land", async () => {
    const made = await cloudProject({ data: "entry", isSetUp })
    const { home, own, flywheel, runtime, started, reopen, completes, left, running } = made
    if (isSetUp) {
      // The person's Flywheel has a private Git directory of the same work tree.
      const only = runtime()
      const { environment } = await started(only, 2)
      expect(await environment.workCopy?.land("end")).toEqual({ kind: "landed" })
      environment.workCopy?.release("settled")
      await only.leave()
    }
    const container = await flywheel("folder")
    const there = path === "the same path" ? home.root : join(dirname(home.root), "in-container")
    await container.setUp(there)
    await reopen(there, { by: container, change: () => { if (there !== home.root) cpSync(home.root, there, { recursive: true }) } })
    const id = await keptOf(made)
    await completes(1)
    await reopen(home.root, { by: own, change: () => { if (there !== home.root) renameSync(join(there, ".flywheel"), join(home.root, ".flywheel")) } })
    expect(await left(1)).toHaveLength(1)

    const next = runtime()
    await until("the state goes", async () => (await left(1)).length === 0)
    expect([home.text("lines.txt"), next.told]).toEqual([withLine(2, "agent"), []])
    // Only the identity that started the machine can end it, so AWS ends it for its silence. Until then the project knows it.
    expect(running()).toEqual([id])
    expect((await made.reader.readInFlight(agentOf(1), "cloud-machine.hold")).map(({ payload }) => payload)).toMatchObject([{ machineId: id, owner: { lane: "installed", projectRoot: home.root } }])
    expect(existsSync(join(home.root, ".flywheel", "cloud-agents"))).toBe(false)
    expect(readdirSync(join(made.directories.stateDir, "cloud-agents", "git")).filter((name) => name.includes("joined"))).toEqual([])
  })
})
