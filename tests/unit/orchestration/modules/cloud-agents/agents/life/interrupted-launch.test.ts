import { expect, spyOn, test } from "bun:test"
import { Redacted } from "effect"
import { readOpeningAnswer } from "../../../../../../../src/orchestration/modules/cloud-agents/messages/handshake.js"
import { runHeld } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/machine-holds.js"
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
