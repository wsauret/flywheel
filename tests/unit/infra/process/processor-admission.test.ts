import { describe, expect, it } from "bun:test"

import { admit, type ProcessorClaim } from "../../../../src/infra/process/processor-admission.js"

/** A container that uses as much processor time as it has ready threads, as
 *  on a machine with processors to spare, and that was not heavy before. */
function claim(id: string, order: number, cores: number, extra: Partial<ProcessorClaim> = {}): ProcessorClaim {
  return { id, order, cores, used: cores, exempt: false, heavy: false, ...extra }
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

  it("admits oldest first while budget remains and holds every newer heavy container", () => {
    const claims = [claim("d", 4, 4), claim("b", 2, 4), claim("a", 1, 4), claim("c", 3, 4), claim("e", 5, 4)]
    // a, b, c start with 0, 4, and 8 cores in use, all under 11; d starts at 12.
    expect([...admit(claims, 11).held].sort()).toEqual(["d", "e"])
  })

  it("keeps first-in-first-out order: a smaller newer container never passes a held older one", () => {
    const claims = [claim("a", 1, 10), claim("b", 2, 4), claim("c", 3, 1)]
    expect([...admit(claims, 11).held].sort()).toEqual(["c"])
    const crowded = [claim("a", 1, 12), claim("b", 2, 6), claim("c", 3, 1)]
    expect([...admit(crowded, 11).held].sort()).toEqual(["b", "c"])
  })

  it("always runs the oldest heavy container, even when exempt work fills the budget", () => {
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
    // at which it was heavy, so it stays queued behind the oldest one.
    expect([...admit([claim("a", 1, 12), claim("b", 2, 1, { used: 0.07, heavy: true })], 11).held]).toEqual(["b"])
    // A heavy container that stopped working is light, whatever threads of it
    // still read as ready, and it frees its budget for the next one.
    const done = admit([claim("a", 1, 12, { used: 0.04, heavy: true }), claim("b", 2, 4, { heavy: true })], 11)
    expect([...done.heavy]).toEqual(["b"])
    expect([...done.held]).toEqual([])
  })

  it("states the heavy containers and the demand that filled the budget: the heavy ones that run and the exempt ones", () => {
    const claims = [claim("chat", 9, 8, { exempt: true }), claim("idle", 8, 0, { exempt: true }), claim("a", 1, 2), claim("b", 2, 4), claim("c", 3, 4), claim("ls", 4, 0.1)]
    expect(admit(claims, 11)).toEqual({ heavy: new Set(["a", "b", "c"]), held: new Set(["c"]), admitted: 2, admittedCores: 6, exempt: 1, exemptCores: 8 })
  })
})
