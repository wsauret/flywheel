import { describe, expect, it } from "bun:test"

import { admit, type ProcessorClaim } from "../../../../src/infra/process/processor-admission.js"

/** A running container that uses as much processor time as it has ready
 *  threads, as on a machine with processors to spare, that never gave way,
 *  and that was not heavy before. */
function claim(id: string, order: number, cores: number, extra: Partial<ProcessorClaim> = {}): ProcessorClaim {
  return { id, place: order, rank: 0, cores, used: cores, ready: Math.ceil(cores), exempt: false, heavy: false, heldMs: undefined, ...extra }
}

/** A heavy container that gave way at `place` and has been held for `heldMs`. */
function waiting(id: string, place: number, cores: number, heldMs = 1_000): ProcessorClaim {
  return claim(id, 1, cores, { place, heavy: true, heldMs })
}
/** A command that rarely has work ready. On a saturated machine its thread
 *  still reads as ready while it waits for a processor. */
function light(id: string, order: number, used = 0.05): ProcessorClaim {
  return claim(id, order, 1, { used })
}

describe("processor admission", () => {
  it("holds nothing while heavy demand fits the budget", () => {
    expect([...admit([claim("a", 1, 4), claim("b", 2, 4)], 11).held]).toEqual([])
  })

  it("admits containers that never gave way in launch order while budget remains and holds the rest", () => {
    const claims = [claim("d", 4, 4), claim("b", 2, 4), claim("a", 1, 4), claim("c", 3, 4), claim("e", 5, 4)]
    // a, b, c start with 0, 4, and 8 cores in use, all under 11; d starts at 12.
    expect([...admit(claims, 11).held].sort()).toEqual(["d", "e"])
  })

  it("keeps the order of the queue: a smaller container never passes one that waits before it", () => {
    const claims = [claim("a", 1, 10), claim("b", 2, 4), claim("c", 3, 1)]
    expect([...admit(claims, 11).held].sort()).toEqual(["c"])
    const crowded = [claim("a", 1, 12), claim("b", 2, 6), claim("c", 3, 1)]
    expect([...admit(crowded, 11).held].sort()).toEqual(["b", "c"])
  })

  it("runs the containers that wait before those that ran, in the order in which they gave way", () => {
    const claims = [claim("a", 1, 4, { heavy: true }), claim("b", 2, 4, { heavy: true }), waiting("e", 30, 4), waiting("d", 10, 4), waiting("c", 20, 4)]
    const decision = admit(claims, 8)
    expect([...decision.held]).toEqual(["e", "a", "b"])
    expect([...decision.gaveWay]).toEqual(["a", "b"])
    expect([...decision.forced]).toEqual([])
  })

  it("keeps the order of the queue among containers that gave way at one reading, and places one that never gave way by its launch time", () => {
    const claims = [claim("late", 25, 4), claim("second", 1, 4, { place: 20, rank: 1 }), claim("first", 2, 4, { place: 20, rank: 0 }), claim("last", 3, 4, { place: 30 })]
    expect([...admit(claims, 1).held]).toEqual(["second", "late", "last"])
  })

  it("lets a container run on while nothing else has to wait", () => {
    const decision = admit([claim("a", 1, 4, { heavy: true }), waiting("b", 5, 4)], 8)
    expect([...decision.held]).toEqual([])
    expect([...decision.gaveWay]).toEqual([])
  })

  it("runs a container held for three seconds past the budget, also when the reading comes a little early, and no other one", () => {
    const claims = [claim("a", 1, 4, { heavy: true }), waiting("b", 5, 4, 2_999.6), waiting("c", 6, 4, 2_999.6), waiting("d", 7, 4, 2_000)]
    const decision = admit(claims, 4)
    expect([...decision.held]).toEqual(["d", "a"])
    // b runs in its turn, and only the bound continues c.
    expect([...decision.forced]).toEqual(["c"])
    expect(decision).toMatchObject({ admitted: 2, admittedCores: 8 })
  })

  it("runs the container at the bound in its turn when it is the only one that waits, and the one that ran gives way", () => {
    const decision = admit([claim("a", 1, 4, { heavy: true }), waiting("b", 5, 4, 3_000)], 4)
    expect([...decision.held]).toEqual(["a"])
    expect([...decision.gaveWay]).toEqual(["a"])
    expect([...decision.forced]).toEqual([])
    expect(decision).toMatchObject({ admitted: 1, admittedCores: 4 })
  })

  it("neither holds nor counts a container that has no thread ready, however large its earlier demand was", () => {
    const blocked = (id: string, exempt: boolean) => claim(id, 1, 20, { ready: 0, heavy: !exempt, exempt })
    const decision = admit([blocked("build", false), blocked("chat", true), claim("a", 2, 4), claim("b", 3, 4)], 8)
    expect([...decision.held]).toEqual([])
    expect([...decision.heavy]).toEqual(["build", "a", "b"])
    expect(decision).toMatchObject({ admitted: 2, admittedCores: 8, exempt: 0, exemptCores: 0 })
    expect([...admit([claim("a", 1, 4), blocked("build", false), claim("b", 3, 4)], 4).held]).toEqual(["b"])
  })
  it("always runs the first heavy container of the queue, even when exempt work fills the budget", () => {
    const claims = [claim("chat", 5, 12, { exempt: true }), claim("a", 1, 4), claim("b", 2, 4)]
    expect([...admit(claims, 11).held]).toEqual(["b"])
  })

  it("never holds an exempt container and counts its use against the budget", () => {
    const claims = [claim("chat", 9, 8, { exempt: true }), claim("a", 1, 2), claim("b", 2, 4)]
    // The chat uses 8; a starts at 8 and b starts at 10, both under 11.
    expect([...admit(claims, 11).held]).toEqual([])
    const fuller = [claim("chat", 9, 9, { exempt: true }), claim("a", 1, 2), claim("b", 2, 4)]
    expect([...admit(fuller, 11).held]).toEqual(["b"])
  })

  it("never holds a light container and does not count it", () => {
    // The watcher works in short bursts: it uses processor time, and it
    // rarely has a thread ready.
    const claims = [claim("a", 1, 12), claim("ls", 2, 0.1), claim("b", 3, 4), claim("watch", 4, 0.4, { used: 0.3 })]
    expect([...admit(claims, 11).held]).toEqual(["b"])
  })

  it("never classes a container heavy by its ready threads alone, so threads that wait for a processor never hold it", () => {
    // On a saturated machine the thread of `sed` reads as ready at every
    // reading, and a busy job reads more ready threads than it gets cores.
    const claims = [claim("a", 1, 12, { used: 5 }), claim("sed", 2, 2, { used: 0.05 }), claim("b", 3, 4, { used: 1.5 })]
    expect([...admit(claims, 11).held]).toEqual(["b"])
  })

  it("never holds light containers, however many of them read as ready and whatever runs beside them", () => {
    // Six commands that rarely have work ready, alone on a budget of four.
    const idle = admit(Array.from({ length: 6 }, (_, index) => light(`light${index}`, index, 0.005)), 4)
    expect([...idle.held]).toEqual([])
    expect(idle.admitted).toBe(0)
    // A busy command the machine gives 0.7 cores, a command that starts with
    // 16 threads and has used nothing yet, and `sed`, on a budget that the
    // busy command fills alone.
    const starting = admit([claim("a", 1, 1, { used: 0.7 }), claim("new", 2, 16, { used: 0 }), light("sed", 3)], 1)
    expect([...starting.held]).toEqual([])
    expect(starting.admitted).toBe(1)
    // Ten light commands beside one busy command the machine gives 0.3 cores.
    const crowd = admit([claim("a", 1, 1, { used: 0.3 }), ...Array.from({ length: 10 }, (_, index) => light(`light${index}`, index + 2))], 1)
    expect([...crowd.held]).toEqual([])
    expect(crowd.admitted).toBe(1)
  })

  it("classes a busy container heavy however little processor time a saturated machine gives it, with and without a light one beside it", () => {
    // Twelve commands always have work ready, and the machine gives each 0.12
    // to 0.3 cores.
    const busy = Array.from({ length: 12 }, (_, index) => claim(`busy${index}`, index, 1, { used: [0.3, 0.12, 0.2][index % 3] }))
    for (const claims of [busy, [...busy, light("sed", 12)]]) {
      const starved = admit(claims, 4)
      expect([...starved.held]).toEqual(busy.slice(4).map(({ id }) => id))
      expect(starved.admitted).toBe(4)
      expect([...starved.heavy]).toEqual(busy.map(({ id }) => id))
    }
  })

  it("keeps a heavy container heavy until its processor time falls below the exit value, so a share that jitters never flips it", () => {
    // What the machine gave a busy command fell under what makes a container
    // heavy, and stays over what makes a heavy one light.
    const starved = (heavy: boolean): ProcessorClaim[] => [claim("a", 1, 1, { used: 0.07, heavy }), claim("b", 2, 1, { used: 0.07, heavy })]
    expect([...admit(starved(true), 1).held]).toEqual(["b"])
    expect([...admit(starved(false), 1).heavy]).toEqual([])
    // A held container runs nothing and keeps the load from before its hold,
    // at which it was heavy, so it stays in the queue and takes its turn.
    expect([...admit([claim("a", 1, 12), claim("b", 2, 1, { used: 0.07, heavy: true, heldMs: 1_000 }), claim("c", 3, 12)], 11).held]).toEqual(["c"])
    // A heavy container that stopped working is light, whatever threads of it
    // still read as ready, and it frees its budget for the next one.
    const done = admit([claim("a", 1, 12, { used: 0.04, heavy: true }), claim("b", 2, 4, { heavy: true })], 11)
    expect([...done.heavy]).toEqual(["b"])
    expect([...done.held]).toEqual([])
  })

  it("states the heavy containers and the demand that filled the budget: the heavy ones that run and the exempt ones", () => {
    const claims = [claim("chat", 9, 8, { exempt: true }), claim("idle", 8, 0, { exempt: true }), claim("a", 1, 2), claim("b", 2, 4), claim("c", 3, 4), claim("ls", 4, 0.1)]
    expect(admit(claims, 11)).toEqual({ heavy: new Set(["a", "b", "c"]), held: new Set(["c"]), gaveWay: new Set(["a", "b", "c"]), forced: new Set(), admitted: 2, admittedCores: 6, exempt: 1, exemptCores: 8 })
  })
})
