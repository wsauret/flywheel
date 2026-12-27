import { afterEach, describe, expect, it } from "bun:test"
import { Redacted } from "effect"
import { connectMachine, type MachineConnection, type MachineConnectionInput, type OpenMachineSocket } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-connection.js"
import { eventually } from "../_in-memory-machine.js"

const closing: MachineConnection[] = []
afterEach(() => { for (const connection of closing.splice(0)) connection.close() })

type SocketEvents = Parameters<OpenMachineSocket>[1]
const opened = { kind: "opened", version: 1, state: "new", build: "b1", received: 0, nowMs: 0 }

/** A connection whose sockets a test plays by hand. */
function setup(input: Partial<MachineConnectionInput> = {}, onOpening: (events: SocketEvents, opening: string) => void = (events) => { events.received(JSON.stringify(opened)) }) {
  const sockets: { readonly events: SocketEvents; readonly headers: { readonly [name: string]: string }; closed: boolean }[] = []
  const losses: string[] = []
  const questions: number[] = []
  const openSocket: OpenMachineSocket = ({ headers }, events) => {
    const socket = { events, headers: Redacted.value(headers), closed: false }
    sockets.push(socket)
    queueMicrotask(events.opened)
    return {
      send: (data) => {
        if (typeof data === "string") queueMicrotask(() => { onOpening(events, data) })
      },
      close: () => { socket.closed = true },
    }
  }
  const connection = connectMachine({
    machine: "m1", runtime: "r1", met: false, openSocket, receive: () => {},
    address: async () => ({ url: "ws://machine.test", headers: Redacted.make({ authorization: `token ${sockets.length + 1}` }) }),
    lives: async () => { questions.push(sockets.length); return true }, lost: ({ reason }) => { losses.push(reason) },
    timings: { tickMs: 2, reopenMs: 60_000, askMs: 60_000, retryMs: 1, longestRetryMs: 2 }, ...input,
  })
  closing.push(connection)
  return { connection, sockets, losses, questions }
}

describe("the connection to a cloud machine", () => {
  it("opens another socket with new headers when one drops", async () => {
    const { connection, sockets } = setup({}, (events, opening) => { events.received(JSON.stringify({ ...opened, access: true, state: JSON.parse(opening).received === 0 && sockets.length === 1 ? "new" : "kept" })) })
    expect(await connection.opened).toEqual({ build: "b1", state: "new" })
    expect(connection.acceptsAccess()).toBeTrue()
    sockets[0]?.events.closed()
    expect(connection.connected()).toBe(false)
    await eventually("the second socket", () => connection.connected())
    // Nothing was sent on the first socket. The first delivery is still available.
    expect(connection.acceptsAccess()).toBeTrue()
    expect(sockets.map(({ headers }) => headers["authorization"])).toEqual(["token 1", "token 2"])
  })

  it("does not offer credentials to a host that predates delivery", async () => {
    const { connection } = setup()
    await connection.opened
    expect(connection.acceptsAccess()).toBeFalse()
  })

  it("replaces a silent socket and asks its caller whether the machine lives, and never decides that itself", async () => {
    const { connection, sockets, questions, losses } = setup({ timings: { tickMs: 2, reopenMs: 10, askMs: 30, askAgainMs: 30, retryMs: 1, longestRetryMs: 2 } }, (events, _opening) => { if (sockets.length === 1) events.received(JSON.stringify(opened)) })
    await connection.opened
    await eventually("two questions", () => questions.length >= 2)
    expect(sockets.length).toBeGreaterThan(1)
    expect(sockets[0]?.closed).toBe(true)
    expect(losses).toEqual([])
  })

  it("reports a machine as ended only on the word of its caller, and keeps trying when nobody knows", async () => {
    let answer: () => Promise<boolean> = async () => { throw new Error("no network") }
    let asked = 0
    const { losses, connection } = setup({ timings: { tickMs: 2, reopenMs: 60_000, askMs: 10, askAgainMs: 10, retryMs: 1, longestRetryMs: 2 }, lives: () => { asked += 1; return answer() } }, () => {})
    await eventually("a question", () => asked >= 2)
    expect(losses).toEqual([])
    answer = async () => false
    // `rejects` holds the event loop, and on Windows the timers of a connection do not run meanwhile.
    await eventually("the loss", () => losses.length > 0)
    await expect(connection.opened).rejects.toThrow("the machine ended")
    expect(losses).toEqual(["ended"])
  })

  it("counts no silence while this computer's event loop stood still", async () => {
    const { connection, questions } = setup({ timings: { tickMs: 2, reopenMs: 60_000, askMs: 40, retryMs: 1, longestRetryMs: 2 } })
    await connection.opened
    const until = performance.now() + 60
    while (performance.now() < until) { /* The loop serves nothing, as in a sleep of the computer. */ }
    await new Promise((resolve) => { setTimeout(resolve, 4) })
    expect(questions).toEqual([])
  })

  it.each([
    ["version", { kind: "refused", reason: "version", speaks: [7] }, "it speaks the versions 7"],
    ["version", { ...opened, version: 7 }, "chose the version 7"],
    ["other-machine", { kind: "refused", reason: "machine", speaks: [1] }, "another machine"],
    ["replaced", { kind: "refused", reason: "replaced", speaks: [1] }, "another runtime"],
    ["malformed", { ...opened, received: 5 }, "cannot have received"],
    ["malformed", { ...opened, state: "maybe" }, "unknown word"],
    ["malformed", "run this", "unknown word"],
  ])("ends with the loss %p for the answer %p", async (reason, answer, says) => {
    const { connection, losses, sockets } = setup({}, (events) => { events.received(JSON.stringify(answer)) })
    await expect(connection.opened).rejects.toThrow(says)
    expect(losses).toEqual([reason])
    expect(sockets).toHaveLength(1)
    expect(connection.connected()).toBe(false)
  })

  it("ends when the machine sends what is no message", async () => {
    const { connection, losses, sockets } = setup()
    await connection.opened
    sockets[0]?.events.received(Uint8Array.from([1, 2, 3]))
    expect(losses).toEqual(["malformed"])
    expect(sockets[0]?.closed).toBe(true)
  })
})
