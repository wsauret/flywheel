import { afterEach, expect, test } from "bun:test"
import { createProcessorGovernor } from "../../../../src/orchestration/app-service/executor/processor-governor.js"
import { closeExecutorFixtures, fixture } from "./_project-executor-fixture.js"

afterEach(closeExecutorFixtures)

test("claims reach the account's processor admission, and the executor hears which of its containers take turns, with how long each was held also after a detach that spans whole turns, until its generation ends", async () => {
  const released: string[] = []
  const held = new Set<string>()
  let seconds = 0
  let tick = (): void => {}
  const governor = createProcessorGovernor({
    budget: 1,
    clock: { now: () => seconds * 1_000, every: (run) => { tick = () => { seconds += 1; run() }; return () => {} } },
    // Each container has four threads ready to run and uses four cores.
    processor: {
      measure: (refs) => new Map(refs.map((ref) => [ref.token, { threads: 4, seconds: 4 * seconds }])),
      hold: (refs) => { for (const ref of refs) held.add(ref.token); return new Set(refs.map((ref) => ref.token)) },
      release: (ref) => { if (held.delete(ref.token)) released.push(ref.token) },
    },
  })
  const host = fixture({ processorAdmission: governor, reattachDeadlineMs: 500 })
  const client = host.acquire()
  await client.ready
  /** What an executor reports at each change of its containers and at each reattach. */
  const reportClaims = async () => {
    await host.lifecyclePeer()?.send({ kind: "processor_claims", claims: [{ token: "a", pid: 11, order: 1, exempt: false }, { token: "b", pid: 12, order: 2, exempt: false }] })
    await Bun.sleep(5)
  }
  await reportClaims()
  expect(host.processorTurns).toEqual([[]])
  // A container counts from its first full interval.
  tick()
  tick()
  await Bun.sleep(5)
  expect(host.processorTurns.splice(0)).toEqual([[], [{ token: "b", others: 1, held: true, heldMs: 0 }]])

  await host.dropPeer("lifecycle")
  // b runs its turn, and a runs the next one.
  tick()
  tick()
  host.reconnect("lifecycle")
  // A reply on the lifecycle channel proves the reattach has happened.
  expect(await client.blockers()).toEqual([])
  await reportClaims()
  // One set arrives, and none of those that the detach made old.
  expect(host.processorTurns).toEqual([[{ token: "a", others: 1, held: false, heldMs: 1_000 }, { token: "b", others: 1, held: true, heldMs: 1_000 }]])

  await client.stop()
  expect(released).toEqual(["b", "a", "b"])
})
