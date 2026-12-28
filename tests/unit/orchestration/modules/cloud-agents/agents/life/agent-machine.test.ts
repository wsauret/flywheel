import { describe, expect, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../../../src/infra/diagnostics/debug-log.js"
import { MachineChanged } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/agent-machine.js"
import { runHeld } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import { createBackgroundWorkRegistry } from "../../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { projectEntryDir, stateInEntry } from "../../../../../../../src/infra/platform/files/project-state-directory.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { eventually } from "../../_in-memory-machine.js"
import { AGENT, commitOf, hours, machineFixture, PLACE, trackBuild, type Agent, type Project, type Runtime } from "./_agent-project.js"

const directory = temporaryDirectories()
const { project, runtimeOf, agentOf, closers } = machineFixture()

async function freshAgent() {
  const home = project()
  const runtime = runtimeOf(home)
  return { home, runtime, agent: await agentOf(runtime) }
}

const captureOf = async (runtime: Runtime, files: string): Promise<void> => {
  for (let turn = 0; turn < 400; turn += 1) {
    if ((await runtime.states.capture(AGENT))?.work === commitOf(files)) return
    await Bun.sleep(2)
  }
  throw new Error(`no capture of ${files}`)
}
const lossOf = async (call: Promise<unknown>): Promise<string> => {
  const error = await call.then(() => undefined, (reason: unknown) => reason)
  if (!(error instanceof MachineChanged)) throw new TypeError(`no loss: ${String(error)}`)
  return error.message
}
/** A call that the machine never answers. */
const hangs = (agent: Agent, runtime: Runtime) => {
  const call = agent.call(AGENT, runtime.registry, {}, async () => await agent.inspect(async ({ work }) => await work.leftovers()))
  call.catch(() => {})
  return call
}

describe("an agent's machine", () => {
  test("starts with the directory's files while the agent thinks, and only a call waits for it", async () => {
    const home = project()
    const runtime = runtimeOf(home)
    const order: string[] = []
    home.answers.start = async () => { order.push("setup") }
    runtime.project.access = async (place, install) => {
      expect(place).toEqual(PLACE)
      if (install) order.push("access")
      return "A project credential is unavailable."
    }
    const agent = await agentOf(runtime)
    agent.begin()
    expect(await agent.read()).toBe("start")
    expect(order).toEqual(["setup", "access"])
    expect(agent.news(AGENT)).toContain("project credential is unavailable")
    expect(home.cloud.machines).toHaveLength(1)
    expect(runtime.waits).toEqual(["Starting machine", undefined])
    expect(await runtime.holds.of(AGENT)).toMatchObject([{ machineId: home.running()[0] }])
  })

  test.each([
    { problem: "oversized", omitted: ["build.bin"], unread: [], file: "build.bin" },
    { problem: "unreadable", omitted: [], unread: ["report.txt"], file: "report.txt" },
  ])("a chat can repair an $problem file while newer project changes wait", async ({ omitted, unread, file }) => {
    const home = project()
    const runtime = runtimeOf(home, { askMs: 60_000 })
    const chat = await agentOf(runtime, { chat: true })
    const machine = await chat.inspect(async placed => placed)
    trackBuild(runtime)
    home.directory.files = "child"
    {
      using _capture = spyOn(machine.work, "capture").mockResolvedValue({
        value: { kind: "unchanged", omitted, unread, unresolved: [] },
        bytes: new Uint8Array(),
      })
      expect(await chat.read()).toBe("start")
      expect(chat.news(AGENT)).toContain(file)
      expect(await chat.land("child")).toMatchObject({ kind: "refused", text: expect.stringContaining(file) })
      expect(home.landed).toHaveLength(0)
      await chat.write("start")
    }
    expect(await chat.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining("a.txt") })
    expect(home.landed).toHaveLength(0)
    expect(await chat.read()).toBe("child")
    expect(await chat.land("handoff")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("child")
  })

  test("tells each session once per increase in Linux kills without refusing a handoff", async () => {
    const { home, agent } = await freshAgent()
    const machine = home.machineAt(await agent.write("half"))
    await agent.continues("child", createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }))
    home.memory.kills += 2
    machine.host.sampleMemory()
    await agent.land("pause")
    for (const id of [AGENT, "child"]) {
      expect(agent.news(id)).toContain("Linux ended 2 processes because memory ran out. The machine has 8 GB in total. Commands share less than that.")
      expect(agent.news(id)).toBeUndefined()
    }
    home.memory.usedMiB += 512
    machine.host.sampleMemory()
    home.memory.kills++
    machine.host.sampleMemory()
    expect(await agent.land("handoff")).toEqual({ kind: "landed" })
    expect(agent.news(AGENT)).toStartWith("[Linux ended 1 process because memory ran out.")
    expect(Object.values(home.live.values().next().value?.machines ?? {})).toMatchObject([{ memory: { kills: 3 } }])
  })

  test("records memory once for each machine it leaves, not when another runtime takes over", async () => {
    using records = spyOn(DebugLog, "record")
    const home = project()
    const first = await runtimeOf(home).agent()
    const rested = await first.write("first")
    await first.release("handed_over")
    const runtime = runtimeOf(home)
    const agent = await agentOf(runtime)
    await agent.continues(AGENT, runtime.registry)
    await agent.land("pause")
    home.kill(rested)
    await agent.continues(AGENT, runtime.registry)
    const old = await agent.write("second")
    home.clock.now += hours(7.6)
    await agent.read()
    const lost = await agent.write("third")
    home.kill(lost)
    await lossOf(hangs(agent, runtime))
    const last = await agent.write("fourth")
    home.memory.kills++
    home.machineAt(last).host.sampleMemory()
    await agent.read()
    await agent.release("settled")
    const payloads = records.mock.calls.flatMap(([entry]) => entry.type === "cloud_machine.memory.settled" && entry.sessionId === AGENT ? [entry.payload] : [])
    expect(payloads).toEqual([[rested, "rested"], [old, "limit"], [lost, "lost"], [last, "settled"]].map(([machineId, cause]) => ({
      machineId, cause, peakBytes: 512 * 2 ** 20, totalBytes: 8 * 2 ** 30, kills: machineId === last ? 1 : 0,
    })))
  })

  test("lands its files, and ends with its agent once nothing is left to land", async () => {
    const { home, runtime, agent } = await freshAgent()
    await agent.write("done")
    expect(await agent.land("handoff")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("done")
    await agent.release("settled")
    await runtime.ends.settled()
    expect([home.running(), await runtime.holds.of(AGENT), await runtime.states.read(AGENT)]).toEqual([[], [], undefined])
  })

  test("that a pause lets rest goes on for a Resume in time, with its files", async () => {
    const { home, agent } = await freshAgent()
    const machine = await agent.write("half")
    await agent.land("pause")
    expect(home.directory.files).toBe("half")
    const sockets = home.machineAt(machine).sockets.count()
    expect(await agent.read()).toBe("half")
    expect(home.machineAt(machine).sockets.count()).toBe(sockets + 1)
    expect([home.cloud.machines.length, agent.news(AGENT)]).toEqual([1, undefined])
  })

  test("that ended while its agent waited is replaced from the work that landed, and the agent learns it", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await agent.land("pause")
    home.kill(machine)
    expect(await agent.read()).toBe("half")
    expect(agent.news(AGENT)).toStartWith("[Your cloud machine ended while you waited, and a new one replaces it. Your directory has the files that it had when you started, or when your changes last landed")
    expect((await runtime.states.read(AGENT))?.losses).toBe(0)
  })

  test("that rests wakes for a Resume before the agent makes a call, and answers a question that comes before one", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    const resting = () => Object.values(home.live.values().next().value?.machines ?? {}).map(({ phase, restsSince }) => [phase, restsSince !== undefined])
    await agent.land("pause")
    expect(resting()).toEqual([["working", true]])
    expect(await agent.inspect(async () => "answered")).toBe("answered")
    expect(resting()).toEqual([["working", true]])
    const sockets = home.machineAt(machine).sockets.count()
    await agent.continues(AGENT, runtime.registry)
    await eventually("the machine wakes", () => home.machineAt(machine).sockets.count() > sockets)
    await Bun.sleep(5)
    expect(resting()).toEqual([["working", false]])
  })

  test("goes on while a child works on it, although the agent itself waits", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await agent.continues("child", createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }))
    await agent.land("pause")
    expect(home.live.values().next().value?.machines).toMatchObject({ [(await runtime.holds.of(AGENT))[0]!.clientToken]: { phase: "working" } })
    const sockets = home.machineAt(machine).sockets.count()
    await agent.read()
    expect(home.machineAt(machine).sockets.count()).toBe(sockets)
  })
})

test.each([1, 8])("a call and the time that passes read no store and ask AWS nothing, with %p agents", async (count) => {
  const home = project()
  const runtime = runtimeOf(home, { askMs: 60_000 })
  const agents = await Promise.all(Array.from({ length: count }, async (_, index) => {
    const agent = await runtime.agent(`agent-${index + 1}`)
    closers.push(async () => { await agent.release("handed_over") })
    await agent.read()
    return agent
  }))
  await Bun.sleep(20)
  home.requests.take()
  const asked = home.cloud.calls.length
  for (let call = 0; call < 5; call += 1) for (const agent of agents) await agent.read()
  await Bun.sleep(30)
  expect([home.requests.take(), home.cloud.calls.length - asked]).toEqual([[], 0])
})

describe("a lost machine", () => {
  test("is replaced from the last capture, and the cut call tells what was restored, how old it is, and which commands ran", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await captureOf(runtime, "half")
    home.memory.usedMiB = 7987
    home.machineAt(machine).host.sampleMemory()
    trackBuild(runtime)
    const call = hangs(agent, runtime)
    await Bun.sleep(5)
    home.clock.now += 5_000
    home.kill(machine)
    const text = await lossOf(call)
    expect(text).toContain("Your cloud machine was lost, and a new one replaces it.")
    expect(text).toContain("It had used up to 7.8 GB of its 8 GB of memory.")
    expect(text).toMatch(/as they were \d+ seconds ago. Later changes are lost./)
    expect(text).toContain("- Build the app")
    expect(await agent.read()).toBe("half")
    expect(home.running()).not.toContain(machine)
    expect(home.cloud.machines).toHaveLength(2)
    runtime.registry.detach("command-1")
  })

  test("without a capture is replaced with the files from the start", async () => {
    const { home, runtime, agent } = await freshAgent()
    await agent.read()
    home.kill(home.running()[0]!)
    expect(await lossOf(hangs(agent, runtime))).toContain("Your directory has the files that it had when you started")
    expect(await agent.read()).toBe("start")
  })

  test("refuses a handoff until the agent knows of it, and then lands what was restored and keeps nothing of it", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await captureOf(runtime, "half")
    home.kill(machine)
    const refused = await agent.land("handoff")
    expect(refused).toMatchObject({ kind: "refused", text: expect.stringContaining("Your cloud machine was lost") })
    expect(await agent.land("handoff")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("half")
    expect(agent.kept()).toEqual({ files: [] })
    await agent.release("settled")
    expect(await runtime.states.read(AGENT)).toBeUndefined()
  })

  test("refuses a handoff that began before the loss was found", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await before.agent()
    const machine = await agent.write("half")
    await captureOf(before, "half")
    await agent.release("handed_over")
    home.kill(machine)
    const again = await agentOf(runtimeOf(home))
    expect(await again.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining("Later changes are lost.") })
    expect(home.landed).toEqual([])
    expect(await again.land("handoff")).toEqual({ kind: "landed" })
  })

  test("is not replaced for an agent that ends, whose last capture lands", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await captureOf(runtime, "half")
    home.kill(machine)
    expect(await agent.land("end")).toEqual({ kind: "landed" })
    expect([home.directory.files, home.cloud.machines.length]).toEqual(["half", 1])
  })

  test("ends the attempt after three without progress between them, and lands the captured work", async () => {
    const { home, runtime, agent } = await freshAgent()
    await agent.write("half")
    await captureOf(runtime, "half")
    for (let loss = 0; loss < 4; loss += 1) {
      expect(await agent.read()).toBe("half")
      home.kill(home.running()[0]!)
      await lossOf(hangs(agent, runtime))
      // The first loss came after progress.
      if (loss < 2) expect(agent.failure).toBeUndefined()
      if (loss === 2) break
    }
    await eventually("the attempt fails", () => agent.failure !== undefined)
    expect(agent.failure?.message).toContain("lost 3 cloud machines without progress")
    expect(await agent.land("handoff")).toMatchObject({ kind: "unlanded", work: { reason: expect.stringContaining("lost 3 cloud machines") } })
    expect(home.directory.files).toBe("half")
  })

  test("does not count against the agent when a change came since the loss before", async () => {
    const { home, runtime, agent } = await freshAgent()
    for (const files of ["one", "two", "three", "four"]) {
      const machine = await agent.write(files)
      await captureOf(runtime, files)
      home.kill(machine)
      await lossOf(hangs(agent, runtime))
    }
    expect(await agent.read()).toBe("four")
    expect((await runtime.states.read(AGENT))?.losses).toBe(1)
  })

  test("that AWS says runs ends through AWS before another one starts", async () => {
    const { home, runtime, agent } = await freshAgent()
    await agent.read()
    const [silent = ""] = home.running()
    home.machineAt(silent).sockets.reach(false)
    home.machineAt(silent).sockets.cut()
    await lossOf(hangs(agent, runtime))
    await agent.read()
    const actions = home.cloud.calls.map(({ action }) => action)
    expect(actions.indexOf("lambda:TerminateMicrovm")).toBeGreaterThan(0)
    expect(actions.lastIndexOf("lambda:RunMicrovm")).toBeGreaterThan(actions.indexOf("lambda:TerminateMicrovm"))
  })

  test("is no loss at eight hours: the machine is replaced between two calls with all files", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    home.clock.now += hours(7.6)
    await agent.read()
    expect(await agent.read()).toBe("half")
    expect(home.running()).not.toContain(machine)
    expect(agent.news(AGENT)).toContain("reached its longest life of eight hours")
    expect((await runtime.states.read(AGENT))?.losses).toBe(0)
  })

  test.each(["land", "release"] as const)("whose end AWS does not confirm holds no %s", async (step) => {
    const { home, runtime, agent } = await freshAgent()
    await agent.write("half")
    const asked = Promise.withResolvers<void>()
    home.answers.termination = () => { asked.resolve(); return new Promise(() => {}) }
    home.clock.now += hours(7.6)
    await agent.read()
    await asked.promise
    if (step === "land") {
      expect(await agent.land("end")).toEqual({ kind: "landed" })
      expect(home.directory.files).toBe("half")
    }
    await agent.release("handed_over")
    expect(home.cloud.machines).toHaveLength(1)
    expect(await runtime.holds.of(AGENT)).toMatchObject([{ ending: true }])
  })

  test("at eight hours stays for the next runtime when an exit comes before its last capture", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await before.agent()
    const machine = await agent.write("half")
    await captureOf(before, "half")
    home.machineAt(machine).sockets.reach(false)
    home.machineAt(machine).sockets.cut()
    home.clock.now += hours(7.6)
    await agent.inspect(async () => {})
    await agent.release("handed_over")
    const [hold] = await before.holds.of(AGENT)
    expect(hold).toMatchObject({ machineId: machine })
    expect(hold).not.toHaveProperty("ending")
    expect((await before.states.read(AGENT))?.placedOn?.phase).toBe("works")
  })
})

describe("the next runtime", () => {
  /** An agent whose machine still has the paths its project left. */
  const movedAgent = async (home: Project, options: { readonly legacy?: boolean; readonly commands?: { readonly [sessionId: string]: readonly string[] } } = {}) => {
    const before = runtimeOf(home)
    const agent = await agentOf(before)
    const machine = await agent.write("half")
    await agent.release("handed_over")
    const left = await before.states.read(AGENT)
    if (left?.placedOn && options.legacy) {
      const { folders: _folders, ...placedOn } = left.placedOn
      await before.states.write(AGENT, { ...left, placedOn })
    } else if (left?.placedOn && options.commands) {
      await before.states.write(AGENT, { ...left, placedOn: { ...left.placedOn, commands: options.commands } })
    }
    const after = runtimeOf(home, { stateDir: stateInEntry(projectEntryDir(directory("cloud-account-"), "app")) })
    const again = await agentOf(after)
    await again.continues(AGENT, after.registry)
    return { after, again, machine }
  }

  test.each(["this build", "a build that did not record them"])("brings the files of a machine whose paths, from %s, the project left, and goes on with another one", async (build) => {
    const home = project()
    const { after, again, machine } = await movedAgent(home, { legacy: build !== "this build" })
    expect(await again.read()).toBe("half")
    expect(home.running()).not.toContain(machine)
    expect(home.running()).toHaveLength(1)
    expect(again.news(AGENT)).toContain("The project moved to another folder")
    expect((await after.states.read(AGENT))?.losses).toBe(0)
  })

  test("keeps a machine with the former paths until its files are here", async () => {
    const home = project()
    const { after, again, machine } = await movedAgent(home)
    home.answers.capture = async () => { throw new Error("no space left on the machine") }
    expect(await lossOf(again.read())).toContain("no space left on the machine")
    expect(home.running()).toEqual([machine])
    expect((await after.holds.of(AGENT))[0]).not.toHaveProperty("ending")
    home.answers.capture = async () => {}
    expect(await again.read()).toBe("half")
    expect(home.running()).not.toContain(machine)
  })

  test.each([
    ["ended", (again: Agent) => { again.leaves("child-1") }],
    ["did not come back in a minute", (_again: Agent, home: Project) => { home.clock.now += 61_000 }],
  ] as const)("keeps a machine with the former paths for a command of a child, until the child %s", async (_name, change) => {
    const home = project()
    const { again, machine } = await movedAgent(home, { commands: { "child-1": ["Watch the files"] } })
    expect(await lossOf(again.read())).toContain("- Watch the files")
    expect(home.running()).toEqual([machine])
    change(again, home)
    expect(await again.read()).toBe("half")
    expect(home.running()).not.toContain(machine)
  })

  test.each([
    ["of an older image that an exit left during a start", { imageVersion: "2.0", ending: false }],
    ["whose end an exit left under way", { imageVersion: "3.0", ending: true }],
  ] as const)("starts no second machine while AWS did not end the one %s", async (_name, { imageVersion, ending }) => {
    const home = project()
    const before = runtimeOf(home)
    const request = await before.holds.write({ sessionId: AGENT, imageArn: home.cloud.arnOf("flywheel-project"), imageVersion })
    const hold = await before.holds.name(request, (await runHeld(before.project.awsOf(PLACE), request)).microvmId)
    if (ending) await before.holds.ending(hold)
    before.crash()

    const asked = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    home.answers.termination = async () => { asked.resolve(); await ended.promise }
    const agent = await agentOf(runtimeOf(home))
    const read = agent.read()
    await asked.promise
    await Bun.sleep(10)
    expect(home.cloud.machines).toHaveLength(1)
    ended.resolve()
    expect(await read).toBe("start")
    expect(home.cloud.machines).toHaveLength(2)
    expect(home.running()).not.toContain(hold.machineId)
  })

  test("goes on with the same machine and its files after a crash", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await agentOf(before)
    const machine = await agent.write("half")
    await captureOf(before, "half")
    before.crash()
    home.machineAt(machine).sockets.cut()
    const after = runtimeOf(home)
    const again = await agentOf(after)
    await again.continues(AGENT, after.registry)
    expect(await again.read()).toBe("half")
    expect([home.cloud.machines.length, home.captured.count, again.news(AGENT)]).toEqual([1, 1, undefined])
  })

  test("asks for the same machine again when the crash came before its files", async () => {
    const home = project()
    const before = runtimeOf(home)
    const hold = await before.holds.write({ sessionId: AGENT, imageArn: home.cloud.arnOf("flywheel-project"), imageVersion: "3.0" })
    const after = runtimeOf(home)
    after.project.access = async (_place, install) => {
      expect(install).toBeFunction()
      return "First delivery available"
    }
    const agent = await agentOf(after)
    expect(await agent.read()).toBe("start")
    expect(agent.news(AGENT)).toContain("First delivery available")
    expect(home.cloud.machines).toHaveLength(1)
    expect(await after.holds.of(AGENT)).toMatchObject([{ clientToken: hold.clientToken }])
  })

  test("continues on a new machine when the one before ended meanwhile, and the agent learns of the loss and its commands", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await before.agent()
    const machine = await agent.write("half")
    await captureOf(before, "half")
    trackBuild(before)
    await agent.release("handed_over")
    before.registry.detach("command-1")
    home.kill(machine)
    const after = runtimeOf(home)
    const again = await agentOf(after)
    await again.continues(AGENT, after.registry)
    expect(await again.read()).toBe("half")
    const news = again.news(AGENT)
    expect(news).toContain("Your cloud machine was lost")
    expect(news).toContain("- Build the app")
    expect(news).toContain("It had used up to 0.5 GB of its 8 GB of memory.")
    expect((await after.states.read(AGENT))?.losses).toBe(1)
  })

  test("counts a machine that ended meanwhile toward the last loss, and one of an agent that waited for a Resume not", async () => {
    for (const waited of [false, true]) {
      const home = project()
      const before = runtimeOf(home)
      const agent = await before.agent()
      await agent.read()
      if (waited) await agent.land("pause")
      await agent.release(waited ? "paused" : "handed_over")
      await before.states.write(AGENT, { ...(await before.states.read(AGENT))!, losses: 2 })
      home.kill(home.running()[0]!)
      const after = runtimeOf(home)
      const again = await agentOf(after)
      if (waited) {
        expect(await again.read()).toBe("start")
        expect(again.news(AGENT)).toContain("Your cloud machine ended while you waited")
      } else await expect(again.read()).rejects.toThrow("lost 3 cloud machines without progress")
      expect((await after.states.read(AGENT))?.losses).toBe(waited ? 2 : 3)
    }
  })

  test("does not count a loss again whose replacement an exit cut", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await before.agent()
    await agent.read()
    await agent.release("handed_over")
    const state = (await before.states.read(AGENT))!
    await before.states.write(AGENT, { ...state, losses: 2, placedOn: { ...state.placedOn!, phase: "lost" } })
    home.kill(home.running()[0]!)
    const after = runtimeOf(home)
    const again = await agentOf(after)
    expect(await again.read()).toBe("start")
    expect(again.news(AGENT)).toContain("Your cloud machine was lost")
    expect((await after.states.read(AGENT))?.losses).toBe(2)
  })
})

describe("work that does not land", () => {
  test("stays after the machine ended, and a Resume continues from it with all its tries", async () => {
    const { home, runtime, agent } = await freshAgent()
    for (const newer of ["one", "two"]) {
      await agent.write("half")
      home.landings.push(() => ({ kind: "conflict", conflicts: [{ path: "a.txt", kind: "same_lines" }], base: commitOf(newer), pack: new Uint8Array(0), published: [] }))
      expect((await agent.land("handoff")).kind).toBe("refused")
    }
    await agent.write("half")
    home.landings.push(() => ({ kind: "failed", reason: "a.txt conflicts", files: ["a.txt"], published: [], kept: { gitDir: "/kept", commit: "abc" } }))
    expect(await agent.land("handoff")).toMatchObject({ kind: "unlanded", work: { kept: "commit abc in /kept" } })
    expect(home.landed.map(({ final }) => final)).toEqual([false, false, true])
    await agent.release("settled")
    await runtime.ends.settled()
    expect(home.running()).toEqual([])
    const again = await agentOf(runtime)
    expect(await again.read()).toBe("half")
    expect(again.news(AGENT)).toContain("continues the file changes of an earlier run that did not land")
    expect(await again.land("handoff")).toEqual({ kind: "landed" })
    expect(home.landed.at(-1)?.final).toBe(false)
  })

  test("comes from the last capture when the machine is gone at the end of an agent that nothing runs any more", async () => {
    const home = project()
    const before = runtimeOf(home)
    const agent = await before.agent()
    const machine = await agent.write("half")
    await captureOf(before, "half")
    await agent.release("handed_over")
    home.kill(machine)
    const over = await agentOf(runtimeOf(home), { over: true })
    expect(await over.land("end")).toEqual({ kind: "landed" })
    expect([home.directory.files, home.cloud.machines.length]).toEqual(["half", 1])
  })
})

describe("an identity that AWS refuses", () => {
  test("fails the agent with the reason, tells the clients, and keeps the captured work until it lands", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    await captureOf(runtime, "half")
    home.identity.refused = true
    home.machineAt(machine).sockets.cut()
    await eventually("the agent fails", () => agent.failure !== undefined)
    await expect(agent.read()).rejects.toThrow("Untrusted certificate. Set up cloud agents again")
    expect(home.live.values().next().value?.refused?.message).toContain("Set up cloud agents again to repair it")
    expect(await agent.land("end")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("half")
  })

  test("fails an agent at the replacement of its machine, whose hold stays to be ended, and holds neither its landing nor its release", async () => {
    const { home, runtime, agent } = await freshAgent()
    await agent.write("half")
    await captureOf(runtime, "half")
    home.identity.refused = true
    home.clock.now += hours(7.6)
    await agent.read()
    await expect(agent.read()).rejects.toThrow("Untrusted certificate. Set up cloud agents again")
    expect(home.live.values().next().value?.refused?.message).toContain("Set up cloud agents again to repair it")
    expect(await agent.land("end")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("half")
    await agent.release("handed_over")
    expect(await runtime.holds.of(AGENT)).toMatchObject([{ ending: true }])
    expect(home.cloud.machines).toHaveLength(1)
  })

  test("fails an agent whose silent machine AWS does not permit to end", async () => {
    const { home, runtime, agent } = await freshAgent()
    const machine = await agent.write("half")
    home.cloud.denied.add("lambda:TerminateMicrovm")
    home.machineAt(machine).sockets.reach(false)
    home.machineAt(machine).sockets.cut()
    await expect(hangs(agent, runtime)).rejects.toThrow("AWS did not permit lambda:TerminateMicrovm")
    expect(agent.failure).toBeDefined()
  })

  test("fails an agent at once whose new machine it does not permit to reach", async () => {
    const home = project()
    home.cloud.denied.add("lambda:CreateMicrovmAuthToken")
    const runtime = runtimeOf(home)
    const agent = await agentOf(runtime)
    expect(await agent.read().catch(String)).toContain("AWS did not permit lambda:CreateMicrovmAuthToken")
    await runtime.ends.settled()
    expect([home.cloud.machines.length, home.running()]).toEqual([1, []])
  })

  test("fails an agent whose machine drops while it gets the files", async () => {
    const home = project()
    const agent = await agentOf(runtimeOf(home))
    home.answers.start = async () => {
      home.identity.refused = true
      home.machineAt(home.running()[0]!).sockets.cut()
      await new Promise(() => {})
    }
    await expect(agent.read()).rejects.toThrow("refuses this computer's identity")
    expect(home.cloud.machines).toHaveLength(1)
  })

  test("fails an agent whose machine cannot be requested, and leaves no hold", async () => {
    const home = project()
    home.identity.refused = true
    const runtime = runtimeOf(home)
    const agent = await agentOf(runtime)
    await expect(agent.read()).rejects.toThrow("refuses this computer's identity")
    expect(await runtime.holds.of(AGENT)).toEqual([])
  })
})
