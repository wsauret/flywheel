import { describe, expect, test } from "bun:test"
import { createMachineWork, firstWorkState, type HeldCapture, type MachineWorkInput } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/files/machine-work.js"
import { MachineLost } from "../../../../../../../src/orchestration/modules/cloud-agents/connection/machine-connection.js"
import { createConflictTurns, type ConflictTurns } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/conflict-turns.js"
import type { Landing } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"

type Work = MachineWorkInput["machine"]["work"]

const none = new Uint8Array(0)
const never = <T>(): Promise<T> => new Promise<T>(() => {})
const landed: Landing = { kind: "landed", base: "landed", published: ["a.txt"], left: [] }

/** A machine with one changed file, whose requests a test can replace. */
function workOn({ capture, merge, take = async () => [], land = async () => landed, keep, agent = "a", turns = createConflictTurns() }: {
  readonly capture?: Work["capture"]
  readonly merge?: Work["merge"]
  readonly take?: MachineWorkInput["machine"]["scratch"]["take"]
  readonly land?: MachineWorkInput["landings"]["land"]
  readonly keep?: (held: HeldCapture) => Promise<void>
  readonly agent?: string
  readonly turns?: ConflictTurns
}) {
  const unused = async () => { throw new Error("unused") }
  return createMachineWork({
    directory: "/scratch/project", agent, state: firstWorkState("base"), landings: { land }, turns, onTurnWait: () => {}, ...(keep ? { keep } : {}),
    machine: {
      scratch: { send: unused, take },
      work: {
        start: unused, leftovers: unused, merge: merge ?? unused,
        capture: capture ?? (async ({ since }) => ({
          value: since === "work" ? { kind: "unchanged", unresolved: [], unread: [] } : { kind: "captured", commit: "work", changed: ["a.txt"], unresolved: [], unread: [] },
          bytes: none,
        })),
      },
    },
  })
}

test("a capture whose write failed is written by the next capture, also when no file changed since", async () => {
  const writes: string[] = []
  const work = workOn({ keep: async (held) => {
    writes.push(held.work)
    if (writes.length === 1) throw new Error("no space left")
  } })

  expect((await work.bring()).failure?.message).toBe("This computer could not store them.")
  expect(await work.bring()).toEqual({ captured: true, lost: [] })
  expect(writes).toEqual(["work", "work"])
  await work.bring()
  expect(writes).toHaveLength(2)
})

test("a chat cannot publish markers after a refresh merged but its reply was lost", async () => {
  let merged = false
  const work = workOn({
    merge: async () => { merged = true; throw new Error("reply lost") },
    capture: async ({ base, conflicts }) => merged && base !== "project" ? { value: { kind: "other-base" }, bytes: none } : {
      value: { kind: "captured", commit: merged ? "marked" : "mine", changed: ["a.txt"], unresolved: merged ? conflicts.filter(path => path === "a.txt") : [], unread: [] },
      bytes: none,
    },
  })
  let lease: AbortSignal | undefined
  try {
    await expect(work.refresh(async (_directory, _agent, _base, signal) => {
      lease = signal
      return { project: "project", pack: none, changed: ["a.txt"] }
    })).rejects.toThrow("reply lost")
    expect(lease?.aborted).toBe(false)
    expect(await work.land("child")).toMatchObject({ kind: "refused", text: expect.stringContaining("a.txt") })
  } finally { await work.stop() }
  expect(lease?.aborted).toBe(true)
})

test("agents that conflict in one file resolve one after the other, and each merges once with all finished work", async () => {
  const turns = createConflictTurns()
  let project = "person"
  const merges: string[] = []
  const agentOf = (agent: string) => workOn({
    agent, turns,
    land: async ({ base }) => {
      if (base !== project) return { kind: "conflict", conflicts: [{ path: "a.txt", kind: "same_lines" }], base: project, pack: none, published: [] }
      project = `${project} ${agent}`
      return { ...landed, base: project }
    },
    merge: async (request) => {
      merges.push(`${agent}: ${request.project}`)
      return { value: { conflicts: ["a.txt"] }, bytes: none }
    },
  })
  const [a, b, c] = [agentOf("a"), agentOf("b"), agentOf("c")]
  expect((await a.land("handoff")).kind).toBe("refused")
  const waitingB = b.land("handoff")
  const waitingC = c.land("handoff")
  expect(await a.land("handoff")).toEqual({ kind: "landed" })
  expect((await waitingB).kind).toBe("refused")
  expect(await b.land("handoff")).toEqual({ kind: "landed" })
  expect((await waitingC).kind).toBe("refused")
  expect(await c.land("handoff")).toEqual({ kind: "landed" })
  expect(merges).toEqual(["a: person", "b: person a", "c: person a b"])
})

describe("a stop", () => {
  test("does not wait for a capture that never answers, and the capture before it stays", async () => {
    const asked = Promise.withResolvers<void>()
    const work = workOn({ capture: async ({ since }) => {
      if (since === "base") return { value: { kind: "captured", commit: "work", changed: ["a.txt"], unresolved: [], unread: [] }, bytes: none }
      asked.resolve()
      return await never()
    } })
    await work.bring()
    const landing = work.land("end").then(() => "landed", () => "cut")
    await asked.promise

    await work.stop()
    expect(await landing).toBe("cut")
    expect(work.newest?.work).toBe("work")
  })

  test("does not wait for a merge that never answers", async () => {
    const asked = Promise.withResolvers<void>()
    const work = workOn({
      land: async () => ({ kind: "conflict", base: "newer", published: [], conflicts: [{ path: "a.txt", kind: "same_lines" }], pack: none }),
      merge: () => {
        asked.resolve()
        return never()
      },
    })
    const landing = work.land("handoff").then(() => "answered", () => "cut")
    await asked.promise

    await work.stop()
    expect(await landing).toBe("cut")
  })

  test("ends the wait for scratch files, and the captured work still lands", async () => {
    const asked = Promise.withResolvers<void>()
    const work = workOn({ take: (signal) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => { reject(new Error("aborted")) })
      asked.resolve()
    }) })
    const landing = work.land("end")
    await asked.promise

    await work.stop()
    expect(await landing).toEqual({ kind: "landed" })
  })

  test("in the middle of a landing that conflicts keeps no other agent waiting", async () => {
    const turns = createConflictTurns()
    const landing = Promise.withResolvers<Landing>()
    const asked = Promise.withResolvers<void>()
    const work = workOn({ turns, merge: never, land: () => {
      asked.resolve()
      return landing.promise
    } })
    const cut = work.land("handoff").then(() => "landed", () => "cut")
    await asked.promise
    const stopped = work.stop()
    landing.resolve({ kind: "conflict", conflicts: [{ path: "a.txt", kind: "same_lines" }], base: "person", pack: none, published: [] })
    await stopped
    expect(await cut).toBe("cut")
    expect(await turns.take("/scratch/project", "b", ["a.txt"])).toBe(true)
  })

  test("by an interrupt writes no conflict markers, and a landing that fails keeps no other agent waiting", async () => {
    const turns = createConflictTurns()
    const conflict: Landing = { kind: "conflict", conflicts: [{ path: "a.txt", kind: "same_lines" }], base: "person", pack: none, published: [] }
    const answers: (() => Promise<Landing>)[] = []
    let merges = 0
    const work = workOn({ turns, land: async () => await answers.shift()?.() ?? landed, merge: async () => {
      merges += 1
      return { value: { conflicts: ["a.txt"] }, bytes: none }
    } })
    const stop = new AbortController()
    answers.push(async () => {
      stop.abort(new Error("interrupted"))
      return conflict
    })
    await expect(work.land("handoff", stop.signal)).rejects.toThrow("interrupted")

    answers.push(async () => conflict, async () => { throw new Error("the disk is full") })
    expect((await work.land("handoff")).kind).toBe("refused")
    expect(merges).toBe(1)
    await expect(work.land("handoff")).rejects.toThrow("the disk is full")
    expect(await turns.take("/scratch/project", "b", ["a.txt"])).toBe(true)
  })

  test("waits for a landing that changes the directory", async () => {
    const publishing = Promise.withResolvers<void>()
    const published = Promise.withResolvers<Landing>()
    const work = workOn({ land: () => {
      publishing.resolve()
      return published.promise
    } })
    const landing = work.land("end")
    await publishing.promise

    let isStopped = false
    const stopped = work.stop().then(() => { isStopped = true })
    await Bun.sleep(5)
    expect(isStopped).toBe(false)
    published.resolve(landed)
    await stopped
    expect(await landing).toEqual({ kind: "landed" })
  })

  test("after a loss leaves the loss as the error of the landing", async () => {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<never>()
    // Like the connection, it passes a rejection on some microtasks later.
    const work = workOn({ capture: async () => {
      asked.resolve()
      return await answer.promise
    } })
    const landing = work.land("handoff").then(() => undefined, (error: unknown) => error)
    await asked.promise

    // The owner of the machine stops the files in the same turn in which it hears of the loss.
    answer.reject(new MachineLost("ended", "the machine ended"))
    await work.stop()
    expect(await landing).toBeInstanceOf(MachineLost)
  })
})
