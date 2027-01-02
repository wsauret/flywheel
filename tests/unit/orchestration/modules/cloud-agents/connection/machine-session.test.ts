import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { projectEntryDir, stateInEntry } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { applyPatchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js"
import { writeDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/write.js"
import { readDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/read/read.js"
import type { RuntimeTool, RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { WireCall } from "../../../../../../src/orchestration/modules/cloud-agents/messages/values.js"
import { createHostCalls } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/host-calls.js"
import { createHostSession } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/host-session.js"
import { keepFirstRoot } from "../../../../../../src/orchestration/workspace-state/former-data-folder.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { ownedSpawnProbe } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { durableSession, eventually, homeRuntime, hostileToolHost, onSharedDisk, oneMachine, SESSION } from "../_in-memory-machine.js"

const directory = temporaryDirectories()
const closing: (() => void)[] = []
afterEach(() => { for (const close of closing.splice(0)) close() })

function setup() {
  const machine = oneMachine(realpathSync(directory("cloud-machine-session-")))
  closing.push(machine.close)
  return machine
}

/** A store that fails while `down` holds, for the reads, for the writes, or for both. */
function failingStore(fails: "reads" | "writes") {
  const store = { down: true, attempts: 0 }
  const attempt = (): void => {
    store.attempts += 1
    if (store.down) throw new Error("the store is full")
  }
  return { store, input: fails === "reads" ? { beforeRead: attempt } : { beforeWrite: attempt } }
}
const changedFiles = ({ stored }: Pick<ReturnType<typeof homeRuntime>, "stored">): string[] => stored.facts.flatMap((fact) => fact.type === "file.changed" ? [fact.payload.displayPath] : [])
const LATER = { offerAgainMs: 60_000 }

describe("what the session's store refused", () => {
  onSharedDisk("fails the calls that wait for it, and is recorded in order and once when a later call finds the store working", async () => {
    const { home } = setup()
    const { store, input } = failingStore("writes")
    const runtime = home({ ...input, machine: LATER })
    for (const path of ["b.txt", "c.txt"]) await expect(runtime.call(writeDefinition, { path, content: "x\n" })).rejects.toThrow("the store is full")
    expect(changedFiles(runtime)).toEqual([])
    store.down = false
    expect((await runtime.call(readDefinition, { path: "a.txt" })).outcome).toBe("ok")
    expect(changedFiles(runtime)).toEqual(["b.txt", "c.txt"])
    expect((await runtime.call(writeDefinition, { path: "d.txt", content: "x\n" })).outcome).toBe("ok")
    expect(changedFiles(runtime)).toEqual(["b.txt", "c.txt", "d.txt"])
  })

  onSharedDisk("does not keep the end of a command from an agent that makes no call", async () => {
    const { home, exit } = setup()
    const { store, input } = failingStore("writes")
    const runtime = home(input)
    await runtime.bash({ command: "make", background: true })
    await expect(runtime.call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
    exit(0)
    await eventually("another offer", () => store.attempts > 2)
    expect(runtime.stored.notices.size).toBe(0)
    store.down = false
    await eventually("the end", () => runtime.stored.notices.size === 1)
    expect(changedFiles(runtime)).toEqual(["b.txt"])
  })

  onSharedDisk("is not recorded twice when the store took it and its answer was lost", async () => {
    const { home } = setup()
    const lost = ["the first answer"]
    const runtime = home({ machine: LATER, afterWrite: () => { if (lost.pop()) throw new Error("no answer of the store") } })
    for (const path of ["b.txt", "c.txt"]) expect((await runtime.call(writeDefinition, { path, content: "x\n" })).outcome).toBe("ok")
    expect(lost).toEqual([])
    expect(changedFiles(runtime)).toEqual(["b.txt", "c.txt"])
  })

  onSharedDisk.each([
    { store: "works again", works: true, status: "completed" },
    { store: "still refuses", works: false, status: "failed" },
  ])("gives a command that ended before its machine one end when the store $store", async ({ works, status }) => {
    const { home, exit, sockets } = setup()
    const { store, input } = failingStore("writes")
    store.down = false
    let heard = ""
    const openSocket: typeof sockets.openSocket = (address, events) => sockets.openSocket(address, { ...events, received: (data) => { events.received(data); heard += typeof data === "string" ? data : new TextDecoder().decode(data) } })
    const { bash, call, machine, registry, stored } = home({ ...input, openSocket, machine: LATER })
    await bash({ command: "make", background: true })
    store.down = true
    await expect(call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
    exit(0)
    await eventually("the end reaches the runtime", () => heard.includes('"settled"'))
    await new Promise((resolve) => { setImmediate(resolve) })
    store.down = !works
    const told = spyOn(stored.notices, "set")
    machine.ended()
    await eventually("the end", () => registry.activeTaskCount() === 0)
    expect(told).toHaveBeenCalledTimes(1)
    expect([...stored.notices.values()].join("\n")).toContain(`<status>${status}</status>`)
  })

  onSharedDisk.each(["close", "end"] as const)("is offered no more after the %s of the session", async (how) => {
    const { home } = setup()
    const { store, input } = failingStore("writes")
    const { call, machine, session } = home(input)
    await expect(call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
    if (how === "close") machine.close()
    else await session.end()
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    const { attempts } = store
    await new Promise((resolve) => { setTimeout(resolve, 25) })
    expect(store.attempts).toBe(attempts)
  })

  onSharedDisk("is offered once more when the machine ended", async () => {
    const { home } = setup()
    const { store, input } = failingStore("writes")
    const runtime = home({ ...input, machine: LATER })
    await expect(runtime.call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
    store.down = false
    runtime.machine.ended()
    await eventually("the change", () => changedFiles(runtime).length === 1)
  })
})

describe("the takeover of a machine", () => {
  const next = { name: "runtime-2", machine: { met: true } }

  onSharedDisk("fails while the store refuses an earlier edit, which is recorded once the store works", async () => {
    const { home } = setup()
    await home(failingStore("writes").input).call(writeDefinition, { path: "b.txt", content: "x\n" }).catch(() => {})
    const { store, input } = failingStore("writes")
    const second = home({ ...next, ...input })
    await expect(second.session.takenOver).rejects.toThrow("the store is full")
    store.down = false
    await eventually("the edit", () => changedFiles(second).length === 1)
  })

  onSharedDisk("fails while the store cannot say which edits it holds, and then records none of them twice", async () => {
    const { home, sockets } = setup()
    const crash = Promise.withResolvers<void>()
    const first = home({ afterWrite: () => crash.promise })
    void first.call(writeDefinition, { path: "b.txt", content: "x\n" }).catch(() => {})
    await eventually("the change", () => first.stored.facts.length > 0)
    sockets.cut()
    const { store, input } = failingStore("reads")
    const second = home({ ...next, ...input, stored: { ...durableSession(), facts: [...first.stored.facts] } })
    await expect(second.session.takenOver).rejects.toThrow("the store is full")
    store.down = false
    // A later call waits for the edit.
    expect((await second.call(readDefinition, { path: "a.txt" })).outcome).toBe("ok")
    expect(changedFiles(second)).toEqual(["b.txt"])
  })

  it("fails while the store cannot be read for a command, and still gets the command and its end", async () => {
    const { home, exit } = setup()
    await home().bash({ command: "make", background: true })
    const { store, input } = failingStore("reads")
    const second = home({ ...next, ...input })
    await expect(second.session.takenOver).rejects.toThrow("the store is full")
    exit(0)
    store.down = false
    await eventually("the end", () => second.stored.notices.size === 1)
    expect(second.losses).toEqual([])
  })

  it("fails while the store cannot say whether it holds the result of an ended call, whose end is then told", async () => {
    const { home, exit, launched, sockets } = setup()
    const call = home().bash({ command: "make" }, { toolUseId: "ended-call" })
    await eventually("the launch", () => launched() === 1)
    sockets.reach(false)
    sockets.cut()
    exit(0)
    sockets.reach(true)
    await call
    const { store, input } = failingStore("reads")
    const second = home({ ...next, ...input })
    await expect(second.session.takenOver).rejects.toThrow("the store is full")
    store.down = false
    await eventually("the end", () => second.stored.notices.size === 1)
  })

  it("ends a command as lost in a session that opens after its machine ended", async () => {
    const { home } = setup()
    await home().bash({ command: "make", background: true })
    const { machine } = home({ ...next, sessionId: "agent-2" })
    await machine.opened
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    machine.ended()
    const { registry, stored } = home({ opened: machine })
    await eventually("the end", () => stored.notices.size === 1)
    expect(registry.activeTaskCount()).toBe(0)
    expect([...stored.notices.values()].join("\n")).toContain("<status>failed</status>")
  })

  it("fails when the machine is lost, or left, before it told everything", async () => {
    const { home, useHost } = setup()
    await home().machine.opened
    useHost()
    await expect(home(next).session.takenOver).rejects.toThrow("started again")
    const left = home({ name: "runtime-3" })
    left.machine.close()
    await expect(left.session.takenOver).rejects.toThrow("left the cloud machine")
  })
})

describe("a path at the first root of a project that has another name now", () => {
  const FIRST_NOTICE = "The project's .flywheel folder is now"

  /** A project in its entry that had another root first, and what this computer asks a machine about a call. The machine
   *  answers nothing, so its side of a call runs apart, after this process forgot the first root as another one never knew it. */
  function renamed() {
    const top = realpathSync(directory("cloud-machine-renamed-"))
    const [root, first] = [join(top, "now"), join(top, "first")]
    const stateDir = stateInEntry(projectEntryDir(join(top, ".flywheel"), "first-1a2b3c4d"))
    const scratchDir = join(stateDir, "sessions", SESSION, "scratch")
    for (const folder of [root, first, scratchDir]) mkdirSync(folder, { recursive: true })
    writeFileSync(join(scratchDir, "note.md"), "note\n")
    keepFirstRoot(stateDir, first)
    const machine = hostileToolHost((message) => message.kind === "request" && message.request.kind === "put" ? { kind: "answer", id: message.id, value: { kept: true } } : undefined)
    const runtime = homeRuntime({ root, openSocket: machine.openSocket, machine: { stateDir } })
    closing.push(() => { runtime.machine.close(); keepFirstRoot(stateDir, null) })
    const context = { projectRoot: root, stateDir, scratchDir }
    /** The preparation that this computer asks for. */
    const asked = async (definition: RuntimeTool, input: RuntimeToolInput) => {
      const before = machine.requests().length
      void runtime.call(definition, input, context).catch(() => {})
      const prepare = () => machine.requests().slice(before).find((request) => request.kind === "prepare")
      await eventually("the preparation", () => prepare() !== undefined)
      const request = prepare()
      if (request?.kind !== "prepare") throw new Error("unreachable")
      const { kind: _kind, ...call } = request
      return call
    }
    /** The preparation of a call in a process that knows only what the call says. */
    const there = async (call: WireCall) => {
      keepFirstRoot(stateDir, null)
      const host = createHostSession({ sessionId: SESSION, spawnOwned: ownedSpawnProbe().spawnOwned, suspended: { observe: () => {}, stop: () => {}, ofCommand: () => ({ heldMs: () => 0, hold: () => undefined, wait: () => undefined, others: () => 0 }) }, post: () => {}, tail: () => {}, rankLines: async () => undefined })
      const calls = createHostCalls({ session: () => host, send: () => {}, shellReady: async () => {} })
      try { return await calls.prepare("1", call) } finally {
        await host.end()
        keepFirstRoot(stateDir, first)
      }
    }
    return { first, stateDir, scratchDir, asked, there, local: (definition: RuntimeTool, input: RuntimeToolInput) => definition.prepareAdmission?.(input, { executionCwd: root, ...context }) }
  }

  onSharedDisk("is mapped on the machine as on this computer, with one notice, also for a name that the entry has for itself", async () => {
    const { first, stateDir, scratchDir, asked, there, local } = renamed()
    const old = join(first, ".flywheel", "sessions", SESSION, "scratch")
    const settings = join(stateDir, "kept-files", "settings.toml")
    const cases: readonly (readonly [RuntimeTool, RuntimeToolInput, readonly string[]])[] = [
      [readDefinition, { path: join(old, "note.md") }, [join(scratchDir, "note.md")]],
      [readDefinition, { path: [join(old, "note.md"), join(scratchDir, "note.md")] }, [join(scratchDir, "note.md"), join(scratchDir, "note.md")]],
      [writeDefinition, { path: join(old, "new.md"), content: "x\n" }, [join(scratchDir, "new.md")]],
      [writeDefinition, { path: join(first, ".flywheel", "settings.toml"), content: "x\n" }, [settings]],
      [applyPatchDefinition, { input: `*** Begin Patch\n*** Add File: ${join(old, "added.md")}\n+x\n*** End Patch` }, [join(scratchDir, "added.md")]],
    ]
    for (const [definition, input, reserved] of cases) {
      const answer = await there(await asked(definition, input))
      expect(answer.reservedPaths).toEqual([...reserved])
      expect(answer.repair?.notice.split(FIRST_NOTICE)).toHaveLength(2)
      expect(await local(definition, input)).toMatchObject({ reservedPaths: reserved, repair: { notice: answer.repair?.notice } })
    }
  })

  onSharedDisk("means what it says on the machine too once something else has that folder on this computer", async () => {
    const { first, asked, there } = renamed()
    const path = join(first, ".flywheel", "sessions", SESSION, "scratch", "new.md")
    mkdirSync(join(first, ".flywheel"))
    const call = await asked(writeDefinition, { path, content: "x\n" })
    // The machine has its own disk, where nothing is at that place.
    rmSync(join(first, ".flywheel"), { recursive: true })
    expect(await there(call)).toEqual({ reservedPaths: [path] })
  })

  onSharedDisk("tells the agent also when the path starts at the home directory", async () => {
    const { stateDir, scratchDir, asked, there } = renamed()
    const [name, inScratch] = ["flywheel-test-no-such-project", join(".flywheel", "sessions", SESSION, "scratch", "new.md")]
    keepFirstRoot(stateDir, join(homedir(), name))
    const answer = await there(await asked(writeDefinition, { path: `~/${name}/${inScratch}`, content: "x\n" }))
    expect(answer.reservedPaths).toEqual([join(scratchDir, "new.md")])
    expect(answer.repair?.notice).toContain(FIRST_NOTICE)
  })
})