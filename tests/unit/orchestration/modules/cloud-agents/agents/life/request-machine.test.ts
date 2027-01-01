import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { errorMessage } from "../../../../../../../src/infra/diagnostics/error-message.js"
import { abortableSleep } from "../../../../../../../src/infra/timing/abort.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createMachineEnds } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-ends.js"
import { createMachineHolds } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import { MachineNotStarted, refusesIdentity, requestMachine, startHeld, type MachineRequestInput } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/request-machine.js"
import { createAwsClient } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { AwsError } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/aws-error.js"
import { fakeFetch } from "../../../../../../helpers/fake-fetch.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { fakeAws, REGION, signIn } from "../../_fake-aws.js"

const directory = temporaryDirectories()
const closers: (() => void)[] = []
afterEach(() => { for (const close of closers.splice(0)) close() })

/** An agent that asks for machines. `throttle` refuses that many requests first, `wait` says which sleeps the test holds, and
 *  AWS ends a machine only after `ending`. */
function agent({ throttle = 0, wait = (ms) => ms > 60_000, ending = async () => {} }: { readonly throttle?: number; readonly wait?: (ms: number) => boolean; readonly ending?: () => Promise<Response | void> } = {}) {
  const store = createSqliteEventStore(join(directory("cloud-request-"), "store.sqlite"))
  const stop = new AbortController()
  closers.push(() => { stop.abort(); store.close() })
  const cloud = fakeAws()
  let refusals = throttle
  const slept: number[] = []
  /** Settles soon, except for a wait that the test holds until its abort. */
  const sleep = async (ms: number, signal: AbortSignal): Promise<void> => {
    slept.push(ms)
    await abortableSleep(wait(ms) ? 60_000 : 1, signal)
  }
  const aws = createAwsClient({
    region: REGION, signal: stop.signal, credentials: signIn(), openBucket: cloud.openBucket, sleep: async () => {},
    fetch: fakeFetch(async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/microvms") && refusals > 0) {
        refusals -= 1
        return new Response("{}", { status: 429 })
      }
      if (init?.method === "DELETE") { const answer = await ending(); if (answer) return answer }
      return await cloud.fetch(input, init)
    }),
  })
  const holds = createMachineHolds({ reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), owner: { installation: "here", lane: "installed", projectRoot: "/project" } })
  const ends = createMachineEnds({ awsOf: () => aws, holds, signal: stop.signal, sleep })
  const input = <Opened>(open: MachineRequestInput<Opened>["open"], more: Partial<MachineRequestInput<Opened>> = {}): MachineRequestInput<Opened> => ({
    aws, holds, ends, sessionId: "agent", image: { arn: cloud.arnOf("flywheel-project"), version: "3.0" }, open, sleep, ...more,
  })
  return {
    cloud, holds, ends, input, slept,
    live: () => cloud.machines.filter(({ state }) => state !== "TERMINATED").map(({ microvmId }) => microvmId),
    /** AWS ends the machine by itself. */
    kill: (machineId: string, stateReason: string) => { Object.assign(cloud.machines.find(({ microvmId }) => microvmId === machineId)!, { state: "TERMINATED", stateReason }) },
  }
}
const never = (): Promise<never> => new Promise(() => {})
/** The message of a rejection. The test's own time limit ends this wait, which it cannot do for `expect().rejects`. */
const failureOf = async (work: Promise<unknown>): Promise<string> => await work.then(() => "no failure", errorMessage)

describe("a machine for an agent", () => {
  test("is held by name once it opened", async () => {
    const { input, holds, live } = agent()
    const { hold, opened } = await requestMachine(input(async ({ endpoint }) => endpoint))
    expect(opened).toBe(`${hold.machineId}.machine.test`)
    expect(live()).toEqual([hold.machineId])
    expect(await holds.of("agent")).toEqual([hold])
  })

  test("that AWS ends before it opens is replaced once, and the agent goes on with the second one", async () => {
    const { input, holds, ends, live, kill } = agent()
    const asked: string[] = []
    const { hold } = await requestMachine(input(async ({ microvmId }) => {
      asked.push(microvmId)
      if (asked.length > 1) return
      kill(microvmId, "Internal service error.")
      await never()
    }))
    await ends.settled()
    expect(asked).toHaveLength(2)
    expect(live()).toEqual([asked[1]!])
    expect(await holds.of("agent")).toEqual([hold])
  })

  test("that cannot start twice fails with the reason that AWS gave, and nothing of it is left", async () => {
    const { input, holds, ends, cloud, live, kill } = agent()
    const failed = await requestMachine(input(async ({ microvmId }) => {
      kill(microvmId, "Internal service error.")
      await never()
    })).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(MachineNotStarted)
    expect(failed).toHaveProperty("message", "No cloud machine could start: Internal service error.")
    await ends.settled()
    expect(cloud.machines).toHaveLength(2)
    expect([live(), await holds.of("agent")]).toEqual([[], []])
  })

  const startFailed = async (): Promise<never> => { throw new Error("it closed") }
  test.each(["open", "prepare"] as const)("whose %s failed gets its replacement only after AWS ended the first one", async (step) => {
    const { input, live } = agent({ ending: () => Bun.sleep(20) })
    const running: string[][] = []
    const { hold } = await requestMachine(input(async () => {
      running.push(live())
      if (step === "open" && running.length === 1) await startFailed()
    }, { prepare: async () => { if (step === "prepare" && running.length === 1) await startFailed() } }))
    expect(running).toEqual([[expect.any(String)], [hold.machineId]])
  })

  test("that AWS does not end gets no replacement, and the agent fails with the reason of the start", async () => {
    const { input, holds, cloud } = agent({ wait: () => false, ending: async () => new Response("{}", { status: 500 }) })
    await expect(requestMachine(input(startFailed))).rejects.toThrow("No cloud machine could start: it closed")
    expect(cloud.machines).toHaveLength(1)
    expect(await holds.of("agent")).toMatchObject([{ ending: true }])
  })

  test("that AWS does not permit to end gets no replacement, and the agent fails with that reason at once", async () => {
    const { input, holds, cloud } = agent({ wait: () => true })
    cloud.denied.add("lambda:TerminateMicrovm")
    expect(await failureOf(requestMachine(input(startFailed)))).toContain("AWS did not permit lambda:TerminateMicrovm")
    expect(cloud.machines).toHaveLength(1)
    expect(await holds.of("agent")).toMatchObject([{ ending: true }])
  })

  test("whose end is awaited does not hold a launch that stops", async () => {
    const stop = new AbortController()
    const { input, cloud } = agent({ ending: async () => { await Bun.sleep(5); stop.abort(new Error("the person stopped it")); await never() } })
    await expect(requestMachine(input(startFailed, { signal: stop.signal }))).rejects.toThrow("the person stopped it")
    expect(cloud.machines).toHaveLength(1)
  })

  test("that runs and never answers ends too", async () => {
    const { input, ends, live, slept } = agent({ wait: () => false })
    await expect(requestMachine(input(never))).rejects.toThrow("did not answer within 90 seconds")
    await ends.settled()
    expect(slept.filter((ms) => ms === 1_000).length).toBeGreaterThanOrEqual(90)
    expect(live()).toEqual([])
  })

  test("waits while AWS throttles, which is no failed start", async () => {
    // The client itself repeats a call 8 times.
    const { input, cloud, slept } = agent({ throttle: 24 })
    const said: boolean[] = []
    await requestMachine(input(async () => {}, { onAwsWait: (waits) => { said.push(waits) } }))
    expect(cloud.machines).toHaveLength(1)
    expect(slept.filter((ms) => ms === 15_000)).toHaveLength(3)
    expect(said).toEqual([true, false])
  })

  test("is not asked for again when AWS refuses the right to run it, and leaves no hold", async () => {
    const { input, holds, cloud } = agent()
    cloud.denied.add("lambda:RunMicrovm")
    const failed = await requestMachine(input(async () => {})).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(AwsError)
    expect(cloud.calls.filter(({ action }) => action === "lambda:RunMicrovm")).toHaveLength(1)
    expect(await holds.of("agent")).toEqual([])
  })

  test("is given up at once when the launch stops, and then ends", async () => {
    const { input, holds, ends, live } = agent()
    const stop = new AbortController()
    const asked = requestMachine(input(async () => { stop.abort(new Error("the person stopped it")); await never() }, { signal: stop.signal }))
    await expect(asked).rejects.toThrow("the person stopped it")
    await ends.settled()
    expect([live(), await holds.of("agent")]).toEqual([[], []])
  })

  test("from before a crash is the same one for the next runtime, also when it only knows the request", async () => {
    const { input, holds, live } = agent()
    const { hold } = await requestMachine(input(async () => {}))
    const { machineId, ...unanswered } = hold
    const again = await startHeld(input(async () => {}), unanswered)
    expect(again.hold).toEqual(hold)
    expect(live()).toEqual([machineId])
    expect(await holds.of("agent")).toHaveLength(1)
  })
})

describe("the end of a machine", () => {
  test("is asked again until AWS confirms it, and its hold stays until then", async () => {
    const { input, holds, ends, cloud, live } = agent()
    const { hold } = await requestMachine(input(async () => {}))
    cloud.denied.add("lambda:TerminateMicrovm")
    await ends.end(hold, "settled")
    expect(await holds.of("agent")).toMatchObject([{ machineId: hold.machineId, ending: true }])
    cloud.denied.delete("lambda:TerminateMicrovm")
    await ends.settled()
    expect([live(), await holds.of("agent")]).toEqual([[], []])
  })

  test("is asked at once when it is wanted again, because a person can have repaired the identity", async () => {
    const { input, ends, cloud, live } = agent({ wait: () => true })
    const { hold } = await requestMachine(input(async () => {}))
    cloud.denied.add("lambda:TerminateMicrovm")
    await ends.end(hold, "replaced")
    expect(await failureOf(ends.confirmed(hold, refusesIdentity))).toContain("AWS did not permit")
    cloud.denied.delete("lambda:TerminateMicrovm")
    await ends.end(hold, "replaced")
    await ends.confirmed(hold, refusesIdentity)
    expect(live()).toEqual([])
  })

  test("of a request without an answer ends the machine that AWS started for it", async () => {
    const { input, holds, ends, live } = agent()
    const { hold: { machineId: _machineId, ...unanswered } } = await requestMachine(input(async () => {}))
    await ends.end(unanswered, "abandoned")
    await ends.settled()
    expect([live(), await holds.of("agent")]).toEqual([[], []])
  })
})
