import { expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import { changeCloudAgentsProject } from "../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { createImageStore } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import type { ExecutionEnvironmentLaunch } from "../../../../../../src/orchestration/module-contract/module-execution-environments.js"
import { createCloudEnvironments } from "../../../../../../src/orchestration/modules/cloud-agents/agents/contribution.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

const directory = temporaryDirectories()

test("a project without cloud agents asks its store twice when it opens, and a launch there reads nothing and starts no program", async () => {
  await using cleanup = new AsyncDisposableStack()
  const store = createSqliteEventStore(join(directory("cloud-unused-"), "store.sqlite"))
  cleanup.defer(() => { store.close() })
  const userDataRoot = directory("cloud-unused-account-")
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  cleanup.defer(async () => { await config.dispose() })
  const requests = countStateRequests(asAsyncEventReadSurface(store))
  const environments = createCloudEnvironments("installed", { aws: () => { throw new Error("no client") } })
  const served = environments.serve({
    directories: { projectRoot: "/project", userDataRoot }, projectionReader: requests.reader, eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
    launcher: { spawnOwned: () => { throw new Error("no program starts") } }, deliverNotification: async () => false,
  })
  await Bun.sleep(10)
  expect(requests.take().map(({ method }) => method)).toEqual(["sessionsWithInFlight", "sessionsWithInFlight"])
  const launch: ExecutionEnvironmentLaunch = {
    sessionId: "agent", projectRoot: "/project", executionCwd: "/project", publishes: false, needsThisComputer: false, continued: false, headless: false,
    repeatsMeasurement: async () => { throw new Error("not asked") }, onWait: () => { throw new Error("nothing waits") },
  }
  expect(await environments.open(launch)).toBeUndefined()
  // Only the runtime that serves a project opens environments there.
  expect(await environments.open({ ...launch, projectRoot: "/another" })).toBeUndefined()
  expect(requests.take()).toEqual([])
  await served.dispose()
})

test("a project whose only image is in another region than the chosen one keeps a new agent on the project's computer", async () => {
  await using cleanup = new AsyncDisposableStack()
  const store = createSqliteEventStore(join(directory("cloud-region-"), "store.sqlite"))
  cleanup.defer(() => { store.close() })
  const userDataRoot = directory("cloud-region-account-")
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  cleanup.defer(async () => { await config.dispose() })
  const [account, projectRoot] = ["123456789012", "/project"]
  await createImageStore(userDataRoot, "installed").update(`arn:aws:lambda:us-west-2:${account}:microvm-image:flywheel-project`, () => ({
    projectRoot, active: { version: "1.0", builtAt: 1, inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "a", head: "a" } },
  }))
  await changeCloudAgentsProject(config, projectRoot, () => ({ profile: "work", region: "eu-west-1", account, agents: "cloud-machines", environment_files: [] }))
  const reader = asAsyncEventReadSurface(store)
  const environments = createCloudEnvironments("installed", { aws: () => { throw new Error("no client") } })
  const served = environments.serve({
    directories: { projectRoot, userDataRoot }, projectionReader: reader, eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
    launcher: { spawnOwned: () => { throw new Error("no program starts") } }, deliverNotification: async () => false,
  })
  cleanup.defer(async () => { await served.dispose() })
  expect(await environments.open({
    sessionId: "agent", projectRoot, executionCwd: projectRoot, publishes: false, needsThisComputer: false, continued: false, headless: false, repeatsMeasurement: async () => false, onWait: () => {},
  })).toBeUndefined()
  expect(store.read({ aggregateId: "session:agent" })).toEqual([])
})
