import { afterEach, describe, expect, it, jest, spyOn } from "bun:test"
import { appendFileSync, realpathSync } from "node:fs"
import { Redacted } from "effect"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { makeMockOwnedProcess, ownedSpawnProbe, streamOf, type OwnedExit } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { eventually, homeRuntime, inMemorySockets, oneMachine, onSharedDisk, toolHost } from "../_in-memory-machine.js"

const directory = temporaryDirectories()
const closing: (() => void)[] = []
afterEach(() => { for (const close of closing.splice(0)) close() })

/** A machine that cannot start commands until `ready`, and whose commands run until the test ends them. */
function startingMachine() {
  const root = realpathSync(directory("tool-host-"))
  const shell = Promise.withResolvers<void>()
  const end = Promise.withResolvers<OwnedExit>()
  const exit = (): void => { end.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" }) }
  closing.push(exit)
  const probe = ownedSpawnProbe(() => makeMockOwnedProcess({ stdout: streamOf(""), exited: end.promise }))
  let asked = 0
  const host = toolHost({ spawnOwned: probe.spawnOwned, shellReady: () => {
    asked += 1
    return shell.promise
  } })
  const sockets = inMemorySockets(() => host)
  const home = (name: string, met = true) => {
    const runtime = homeRuntime({ name, root, openSocket: sockets.openSocket, machine: { met } })
    closing.push(() => { runtime.machine.close() })
    return runtime
  }
  return { home, ready: shell.resolve, waits: () => asked === 1, launched: () => probe.launches.length }
}

it("starts counting at the first opening, sends only changes, and gives the next runtime the current peak", async () => {
  const root = realpathSync(directory("tool-host-"))
  let available = 0
  let kills = 9
  const host = toolHost({ readProc: (path) => path === "/proc/vmstat" ? `oom_kill ${kills}\n` : `MemTotal: 8388608 kB\nMemAvailable: ${available} kB\n` })
  const { openSocket } = inMemorySockets(() => host)
  const reports: unknown[] = []
  const connect = async (name: string) => {
    const runtime = homeRuntime({ name, root, openSocket, machine: { onMemory: (value) => { reports.push(value) } } })
    closing.push(() => { runtime.machine.close() })
    await runtime.session.takenOver
  }
  host.sampleMemory()
  available = 7 * 1024 ** 2
  kills += 3
  await connect("first")
  const initial = { peakBytes: 2 ** 30, totalBytes: 8 * 2 ** 30, kills: 0 }
  expect(reports).toEqual([initial])
  available -= 128 * 1024
  host.sampleMemory()
  available -= 128 * 1024
  host.sampleMemory()
  host.sampleMemory()
  available += 512 * 1024
  host.sampleMemory()
  await connect("second")
  const peak = { ...initial, peakBytes: 1280 * 2 ** 20 }
  expect(reports).toEqual([initial, peak, peak])
})

it("works without a readable proc filesystem", async () => {
  const host = toolHost({ readProc: () => { throw new Error("no /proc") } })
  const { openSocket } = inMemorySockets(() => host)
  const reports: unknown[] = []
  const runtime = homeRuntime({ root: directory("no-proc-"), openSocket, machine: { onMemory: (value) => { reports.push(value) } } })
  closing.push(() => { runtime.machine.close() })
  await runtime.session.takenOver
  expect(reports).toEqual([])
})

describe("a bash call whose command has not started", () => {
  it.each([
    ["the agent", { toolUseId: "call-1" }],
    ["a script", { toolUseId: "script-1#1", parentToolUseId: "script-1" }],
  ])("passes to the next runtime as managed work once it starts, when %s made it", async (_caller, context) => {
    const { home, ready, waits, launched } = startingMachine()
    void home("runtime-1", false).bash({ command: "make" }, context).catch(() => {})
    await eventually("the call", waits)

    const second = home("runtime-2")
    await second.machine.opened
    ready()
    let taken = false
    void second.session.takenOver.then(() => { taken = true })
    await eventually("the takeover", () => taken)
    expect(second.registry.activeBackgroundCommands().map(({ description }) => description)).toEqual(["make"])
    expect(launched()).toBe(1)
  })

  it("holds back the takeover of each later runtime, so none goes on without the command", async () => {
    const { home, ready, waits } = startingMachine()
    void home("runtime-1", false).bash({ command: "make" }, { toolUseId: "call-1" }).catch(() => {})
    await eventually("the call", waits)
    await home("runtime-2").machine.opened

    const third = home("runtime-3")
    let atTakeover: readonly string[] | undefined
    void third.session.takenOver.then(() => { atTakeover = third.registry.activeBackgroundCommands().map(({ description }) => description) })
    await third.machine.opened
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    ready()
    await eventually("the takeover", () => atTakeover !== undefined)
    expect(atTakeover).toEqual(["make"])
  })

  it("moves to the background as it starts, when the person detached it before", async () => {
    const { home, ready, waits } = startingMachine()
    const { bash, foregroundBashHold, registry } = home("runtime-1", false)
    const call = bash({ command: "make" }, { toolUseId: "call-1" })
    await eventually("the call", waits)
    expect(foregroundBashHold.release("call-1")).toBe(true)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    ready()
    expect((await call).content).toContain("managed process")
    expect(registry.activeBackgroundCommands().map(({ toolUseId }) => toolUseId)).toEqual(["call-1"])
  })
})

onSharedDisk("masks echoed credentials in command results, background notices and recovered answers", async () => {
  const worker = oneMachine(realpathSync(directory("tool-host-")))
  closing.push(worker.close)
  const unused = async (): Promise<never> => { throw new Error("unused") }
  worker.useHost({
    userHome: realpathSync(directory("tool-home-")),
    work: { ready: async () => {}, start: async () => ({}), capture: unused, merge: unused, leftovers: unused },
  })
  const { machine, bash, stored } = worker.home()
  await machine.opened
  await machine.work.start({
    files: { commit: "a".repeat(40), workTree: worker.root, format: "sha1", shallow: "", lineEndings: {}, ignoreRules: { excludes: "", pathspecs: [] }, runsSetup: true },
    objects: { kind: "bytes", pack: new Uint8Array() },
  })
  expect(await machine.installAccess?.({
    environment: { SERVICE_TOKEN: Redacted.make("opaque-token"), OTHER_KEY: Redacted.make("token-suffix") },
    files: { ".service/auth.json": Redacted.make('{"user":"a","token":"file-value"}') },
    sections: [Redacted.make("[demo]\naws_session_token = temporary-value\n")],
  }, new AbortController().signal)).toBe(true)
  const diagnostic = "data is valid: opaque-token-suffix file-value temporary-value"
  const finish = async (index: number) => {
    await eventually("the command", () => worker.launched() > index)
    appendFileSync((worker.probe.launches[index]?.cmd.at(-1) ?? "").replace(/\.sh$/, ".log"), `${diagnostic}\n`)
    worker.exit(index)
  }
  const result = bash({ command: "service" }, { toolUseId: "fg" })
  await finish(0)
  const masked = "data is valid: [redacted secret] [redacted secret] [redacted secret]"
  const foreground = await result
  for (const text of [foreground.content, foreground.commandOutput?.output, foreground.executionOutputTail]) expect(text).toContain(masked)
  await bash({ command: "service", background: true }, { toolUseId: "bg" })
  await finish(1)
  await eventually("the background notice", () => stored.notices.size === 1)
  machine.close()
  await worker.home({ name: "runtime-2", stored }).session.takenOver
  await eventually("the recovered answer", () => stored.notices.size === 2)
  for (const notice of stored.notices.values()) expect(notice).toContain(masked)
})

describe("the output of a command while no connection is open", () => {
  onSharedDisk("waits without a timer, and is shown once a connection is back", async () => {
    const root = realpathSync(directory("tool-host-"))
    const probe = ownedSpawnProbe(() => makeMockOwnedProcess({ stdout: streamOf(""), exited: new Promise<OwnedExit>(() => {}) }))
    const host = toolHost({ spawnOwned: probe.spawnOwned })
    const sockets = inMemorySockets(() => host)
    jest.useFakeTimers()
    try {
      const { machine, bash, registry } = homeRuntime({ root, openSocket: sockets.openSocket })
      const shown = spyOn(registry, "streamExecutionOutput")
      closing.push(() => { machine.close() })
      const passes = async (what: string, holds: () => boolean): Promise<void> => {
        // The fake clock passes at most 25 seconds. Real work, such as the start of the command, can need longer than those
        // turns on a busy machine, and every clock of the process stands still here, so each later turn really pauses.
        for (let turn = 0; turn < 10_000; turn += 1) {
          if (holds()) return
          if (turn < 500) jest.advanceTimersByTime(50)
          else Bun.sleepSync(1)
          await Bun.file(import.meta.path).text()
        }
        throw new Error(`never: ${what}`)
      }
      void bash({ command: "make" }).catch(() => {})
      await passes("the command", () => probe.launches.length === 1)
      sockets.reach(false)
      sockets.cut()
      // A command writes into the log beside its script.
      appendFileSync((probe.launches[0]?.cmd.at(-1) ?? "").replace(/\.sh$/, ".log"), "compiling\n")
      using armed = spyOn(globalThis, "setTimeout")
      const sends = (): number => armed.mock.calls.filter(([, delay]) => delay === 250).length
      await passes("the wait to send the output", () => sends() > 0)
      for (let turn = 0; turn < 100; turn += 1) {
        jest.advanceTimersByTime(20)
        await Bun.file(import.meta.path).text()
      }
      expect(sends()).toBe(1)
      expect(shown).not.toHaveBeenCalled()
      sockets.reach(true)
      await passes("the output", () => shown.mock.calls.some(([, text]) => text.includes("compiling")))
    } finally { jest.useRealTimers() }
  })
})
