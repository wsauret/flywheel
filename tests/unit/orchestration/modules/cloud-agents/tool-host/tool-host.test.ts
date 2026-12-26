import { afterEach, describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { makeMockOwnedProcess, ownedSpawnProbe, streamOf, type OwnedExit } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { eventually, homeRuntime, inMemorySockets, toolHost } from "../_in-memory-machine.js"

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
