import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { realpathSync } from "node:fs"
import { writeDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/write.js"
import { readDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/read/read.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { durableSession, eventually, onSharedDisk, oneMachine, type homeRuntime } from "../_in-memory-machine.js"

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
    const { home, exit } = setup()
    const { store, input } = failingStore("writes")
    store.down = false
    const { bash, call, machine, registry, stored } = home({ ...input, machine: LATER })
    await bash({ command: "make", background: true })
    store.down = true
    await expect(call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
    exit(0)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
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
