import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createMachineHolds, type HoldOwner } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import { LONGEST_LIFE_MS } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/machine-limits.js"
import { createAwsClient } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/aws-client.js"
import { runMachine, sweepMachines, terminateMachine } from "../../../../../../../src/orchestration/modules/cloud-agents/aws/machines.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { fakeAws, REGION, signIn } from "../../_fake-aws.js"

const directory = temporaryDirectories()
const stores: ReturnType<typeof createSqliteEventStore>[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

const OWNER: HoldOwner = { installation: "here", lane: "installed", projectRoot: "/project" }

/** The store of one project, the fake AWS, and a runtime on both for each `holds`. */
function account() {
  const store = createSqliteEventStore(join(directory("cloud-holds-"), "store.sqlite"))
  stores.push(store)
  const cloud = fakeAws()
  const aws = createAwsClient({ region: REGION, signal: new AbortController().signal, fetch: cloud.fetch, openBucket: cloud.openBucket, credentials: signIn() })
  const image = { imageArn: cloud.arnOf("flywheel-project"), imageVersion: "1.0" }
  return {
    store, cloud, aws, image,
    holds: (owner = OWNER, at = 1_000) => createMachineHolds({ reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), owner, now: () => at }),
    request: (clientToken: string, of = image) => runMachine(aws, { ...of, clientToken, maximumSeconds: 28_800, idle: { suspendAfterSeconds: 300, endAfterSeconds: 3_600 } }),
    live: () => cloud.machines.filter(({ state }) => state !== "TERMINATED").map(({ microvmId }) => microvmId),
  }
}

describe("a crash of the runtime", () => {
  test("before the request leaves a hold whose token requests the one machine", async () => {
    const { holds, image, request, live } = account()
    await holds().write({ sessionId: "agent", ...image })
    const [hold] = await holds().all()
    expect(hold).toEqual({ sessionId: "agent", ...image, clientToken: expect.any(String), requestedAtMs: 1_000 })
    const { microvmId } = await request(hold!.clientToken)
    expect(live()).toEqual([microvmId])
  })

  test("between the request and its answer finds the same machine again, which no sweep ends meanwhile", async () => {
    const { holds, image, request, live, aws } = account()
    const { clientToken } = await holds().write({ sessionId: "agent", ...image })
    const { microvmId } = await request(clientToken)

    const next = holds()
    expect(await sweepMachines(aws, image.imageArn, next.claims)).toEqual({ kind: "unresolved" })
    const [hold] = await next.all()
    expect((await request(hold!.clientToken)).microvmId).toBe(microvmId)
    await next.name(hold!, microvmId)
    expect(await sweepMachines(aws, image.imageArn, next.claims)).toEqual({ kind: "swept", ended: [] })
    expect(live()).toEqual([microvmId])
  })

  test("after the answer finds the machine by its name", async () => {
    const { holds, image } = account()
    const first = holds()
    await first.name(await first.write({ sessionId: "agent", ...image }), "microvm-7")
    expect(await holds().of("agent")).toMatchObject([{ machineId: "microvm-7" }])
    expect(await holds().of("another")).toEqual([])
  })

  test("before the end of a machine leaves a hold that says it must end", async () => {
    const { holds, image, request, live, aws } = account()
    const first = holds()
    const hold = await first.write({ sessionId: "agent", ...image })
    await first.ending(await first.name(hold, (await request(hold.clientToken)).microvmId))

    const [left] = await holds().all()
    expect(left).toMatchObject({ ending: true })
    await terminateMachine(aws, left!.machineId!)
    await holds().drop(left!)
    expect([live(), await holds().all()]).toEqual([[], []])
  })
})

describe("the sweep of a project", () => {
  test("ends only a machine of the project's own image that no hold claims", async () => {
    const { holds, image, request, live, aws, cloud } = account()
    const own = holds()
    const hold = await own.write({ sessionId: "agent", ...image })
    const held = (await request(hold.clientToken)).microvmId
    await own.name(hold, held)
    const orphan = (await request("orphan")).microvmId
    const foreign = (await request("foreign", { ...image, imageArn: cloud.arnOf("flywheel-another") })).microvmId
    expect(await sweepMachines(aws, image.imageArn, own.claims)).toEqual({ kind: "swept", ended: [orphan] })
    expect(live()).toEqual([held, foreign])
  })

  test("ends nothing while a hold has a form that this release cannot read, and leaves that hold", async () => {
    const { holds, image, request, live, aws, store } = account()
    const { microvmId } = await request("later-release")
    store.putInFlight("agent", "cloud-machine.hold", "later-release", { version: 2, machine: microvmId })
    expect(await sweepMachines(aws, image.imageArn, holds().claims)).toEqual({ kind: "unresolved" })
    expect(live()).toEqual([microvmId])
    expect(store.readInFlight("agent", "cloud-machine.hold")).toHaveLength(1)
  })
})

test("an installation that the first setup makes after the project opened owns the holds that are written then, and none before", async () => {
  const { holds, image } = account()
  const made: string[] = []
  const early = holds({ ...OWNER, get installation() { return made[0] } })
  await expect(early.write({ sessionId: "agent", ...image })).rejects.toThrow("Set up cloud agents again")
  made.push("here")
  const { clientToken } = await early.write({ sessionId: "agent", ...image })
  expect(await holds().all()).toMatchObject([{ clientToken }])
})

test.each([
  ["another folder of this computer", { ...OWNER, projectRoot: "/copy" }],
  ["another computer with the same path", { ...OWNER, installation: "there" }],
  ["the other lane", { ...OWNER, lane: "dev" }],
] satisfies readonly (readonly [string, HoldOwner])[])("a project that was copied to %s holds no machine", async (_name, owner) => {
  const { holds, image } = account()
  const first = holds()
  await first.name(await first.write({ sessionId: "agent", ...image }), "microvm-7")
  expect(await holds(owner).all()).toEqual([])
  expect(await holds(owner).claims()).toEqual([])
})

test("a machine that another Flywheel holds for the project stays known without being held, until no machine can be that old", async () => {
  const { holds, image } = account()
  const there: HoldOwner = { ...OWNER, installation: "container", lane: "dev" }
  const { clientToken } = await holds(there).name(await holds(there).write({ sessionId: "agent", ...image }), "microvm-7")
  const known = { sessionId: "agent", clientToken, imageArn: image.imageArn, machineId: "microvm-7", requestedAtMs: 1_000, installation: "container", lane: "dev" }
  expect([await holds().all(), await holds().claims(), await holds().foreign(), await holds().foreign()]).toEqual([[], [], [known], [known]])
  expect(await holds(there).all()).toMatchObject([{ machineId: "microvm-7" }])
  expect(await holds(OWNER, 1_000 + LONGEST_LIFE_MS).foreign()).toEqual([])
  expect(await holds(there).all()).toEqual([])
})
