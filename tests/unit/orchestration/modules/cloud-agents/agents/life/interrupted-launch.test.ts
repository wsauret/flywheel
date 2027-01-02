import { expect, spyOn, test } from "bun:test"
import { Redacted } from "effect"
import { readOpeningAnswer } from "../../../../../../../src/orchestration/modules/cloud-agents/messages/handshake.js"
import { runHeld } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
import { fakeFetch } from "../../../../../../helpers/fake-fetch.js"
import { AGENT, machineFixture, PLACE, type Project, type Runtime } from "./_agent-project.js"

const { project, runtimeOf, agentOf } = machineFixture()

async function recover(home: Project, lane: "dev" | "installed") {
  const { owner } = await runtimeOf(home, { lane }).states.load(AGENT)
  expect(owner.lane).not.toBe(lane)
  return runtimeOf(home, { lane: owner.lane })
}

test.each(["unnamed", "named"])("repeats the %s request before placement, offering access only on proven first contact", async (stage) => {
  const home = project()
  const before = runtimeOf(home, { lane: "dev" })
  const hold = await before.holds.write({ sessionId: AGENT, imageArn: home.cloud.arnOf("flywheel-project"), imageVersion: "3.0" })
  const { microvmId } = await runHeld(before.project.awsOf(PLACE), hold)
  if (stage === "named") await before.holds.name(hold, microvmId)
  before.crash()
  const after = await recover(home, "installed")
  after.project.access = async (_place, install) => install ? "First delivery available" : "No delivery"
  const agent = await agentOf(after)
  expect(await agent.read()).toBe("start")
  expect(agent.news(AGENT)).toContain(stage === "unnamed" ? "First delivery available" : "No delivery")
  expect(home.cloud.machines).toHaveLength(1)
  expect(await after.holds.of(AGENT)).toMatchObject([{ clientToken: hold.clientToken, machineId: microvmId }])
})

function withoutAccess(runtime: Runtime) {
  const connection = runtime.project.connection!
  const open = connection.openSocket!
  return spyOn(connection, "openSocket").mockImplementation((address, events) => open(address, {
    ...events, received(data) {
      if (typeof data !== "string") return events.received(data)
      const answer = readOpeningAnswer(data)
      events.received(JSON.stringify({ ...answer, access: undefined }))
    },
  }))
}

test.each(["after delivery", "on an older host"])("rejoins a launch cut %s without repeating setup or credentials", async (stage) => {
  const home = project()
  const before = runtimeOf(home)
  using _oldLaunch = stage === "on an older host" ? withoutAccess(before) : undefined
  const order: string[] = []
  home.answers.start = async () => { order.push("setup") }
  let snapshot: Awaited<ReturnType<Runtime["states"]["read"]>>
  before.project.access = async (_place, install, signal) => {
    if (install) {
      const installed = await install({ environment: { TEST_TOKEN: Redacted.make("dummy") }, files: {}, sections: [] }, signal)
      order.push(installed ? "delivered" : "refused")
    }
    snapshot = await before.states.read(AGENT)
    return undefined
  }
  const first = await before.agent()
  try { await first.read() } finally { await first.release("handed_over") }
  const machines = home.running()
  expect(machines).toHaveLength(1)
  // Keep only the state durable at the instant the access step was interrupted.
  await before.states.write(AGENT, snapshot!)
  before.crash()
  const after = await recover(home, "dev")
  using _oldRejoin = stage === "on an older host" ? withoutAccess(after) : undefined
  const bundle = await after.project.bundle()
  after.project.bundle = async () => ({ ...bundle, digest: "fedcba9876543210" })
  after.project.access = async () => { order.push("repeated"); return undefined }
  const again = await agentOf(after)
  await again.continues(AGENT, after.registry)
  expect(await again.read()).toBe("start")
  expect(order).toEqual(stage === "after delivery" ? ["setup", "delivered"] : ["setup"])
  expect(home.running()).toEqual(machines)
})

/** A launch whose files are on their way when its runtime leaves and AWS stops answering. The machine goes on with what it
 *  received, and a capture there waits for it, as in the real tool host. */
async function cutLaunch(home: Project, earlierEnd = false) {
  const before = runtimeOf(home)
  const begun = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  home.answers.start = async () => { begun.resolve(); await arrived.promise }
  home.answers.capture = async () => { await arrived.promise }
  const first = await before.agent()
  first.begin()
  await begun.promise
  const machines = home.running()
  if (earlierEnd) for (const hold of await before.holds.of(AGENT)) await before.holds.ending(hold)
  const answer = home.cloud.fetch
  let asked = 0
  home.cloud.fetch = fakeFetch(async () => { asked += 1; throw new Error("offline") })
  await first.release("handed_over")
  await new Promise<void>((resolve) => { setImmediate(resolve) })
  expect(machines.map((id) => home.machineAt(id).sockets.held()), "the runtime that leaves lets go of the machine").toEqual([false])
  before.crash()
  return {
    machines, asked: () => asked,
    reconnect() { home.cloud.fetch = answer; arrived.resolve() },
  }
}

test.each([["rejoins its machine", false], ["waits for the end of an earlier machine", true]] as const)("a launch that a restart cut %s however long AWS does not answer", async (_what, earlierEnd) => {
  const home = project()
  const cut = await cutLaunch(home, earlierEnd)
  const after = runtimeOf(home)
  const agent = await agentOf(after)
  const read = agent.read()
  // Far more questions than the tries of a start or an end that AWS answers.
  while (cut.asked() < 100 && !agent.failure) await Bun.sleep(1)
  expect(agent.failure).toBeUndefined()
  expect(after.waits).toContain("Waiting for AWS")
  cut.reconnect()
  expect(await read).toBe("start")
  expect(home.running()).toHaveLength(1)
  if (!earlierEnd) expect(home.running()).toEqual(cut.machines)
})

test("an agent that stops while AWS does not answer does not wait for it", async () => {
  const home = project()
  const cut = await cutLaunch(home, true)
  const after = runtimeOf(home)
  const agent = await agentOf(after)
  agent.begin()
  while (!after.waits.includes("Waiting for AWS")) await Bun.sleep(1)
  await agent.land("end")
  await agent.release("settled")
  expect(agent.failure).toBeUndefined()
  expect(await after.holds.of(AGENT)).toMatchObject([{ ending: true }])
  cut.reconnect()
  await after.ends.settled()
  expect(home.running()).toEqual([])
})
