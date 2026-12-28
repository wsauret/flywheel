import { expect, test } from "bun:test"
import { join } from "node:path"
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { createSetupStore } from "../../../../../../src/orchestration/modules/cloud-agents/control/setup-store.js"
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { bashExecution, dispatchTool, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, streamOf } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import { changeCloudAgentsProject } from "../../../../../../src/orchestration/modules/cloud-agents/config.js"
import { createImageStore } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-store.js"
import type { ExecutionEnvironmentLaunch } from "../../../../../../src/orchestration/module-contract/module-execution-environments.js"
import { createCloudEnvironments } from "../../../../../../src/orchestration/modules/cloud-agents/agents/contribution.js"
import { projectFolders, temporaryDirectories } from "../../../../../helpers/directories.js"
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
    addressName: "/project", directories: { ...projectFolders("/project"), userDataRoot }, projectionReader: requests.reader, eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
    launcher: { spawnOwned: () => { throw new Error("no program starts") } }, deliverNotification: async () => false,
  })
  await Bun.sleep(10)
  expect(requests.take().map(({ method }) => method)).toEqual(["sessionsWithInFlight", "sessionsWithInFlight"])
  const launch: ExecutionEnvironmentLaunch = {
    sessionId: "agent", projectRoot: "/project", executionCwd: "/project", publishes: false, needsThisComputer: false, continued: false, headless: false,
    repeatsMeasurement: async () => { throw new Error("not asked") }, onWait: () => { throw new Error("nothing waits") },
  }
  expect(await environments.open(launch)).toBeUndefined()
  expect(await environments.open({ ...launch, chat: { onFailure: () => {} } })).toBeUndefined()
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
    addressName: projectRoot, directories: { ...projectFolders(projectRoot), userDataRoot }, projectionReader: reader, eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
    launcher: { spawnOwned: () => { throw new Error("no program starts") } }, deliverNotification: async () => false,
  })
  cleanup.defer(async () => { await served.dispose() })
  expect(await environments.open({
    sessionId: "agent", projectRoot, executionCwd: projectRoot, publishes: false, needsThisComputer: false, continued: false, headless: false, repeatsMeasurement: async () => false, onWait: () => {},
  })).toBeUndefined()
  expect(store.read({ aggregateId: "session:agent" })).toEqual([])
})

test.each(["setup", "build"])("a failed first %s on a managed host blocks only cloud workspace work, including in an open chat", async failure => {
  await using cleanup = new AsyncDisposableStack()
  const projectRoot = directory("managed-project-")
  const userDataRoot = directory("managed-account-")
  const store = createSqliteEventStore(join(userDataRoot, "store.sqlite"))
  cleanup.defer(() => { store.close() })
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  cleanup.defer(async () => { await config.dispose() })
  const place = { account: "123456789012", region: "eu-west-1" }
  await changeCloudAgentsProject(config, projectRoot, () => ({ ...place, profile: "work", agents: "cloud-machines", environment_files: [] }))
  const images = createImageStore(userDataRoot, "installed")
  const setups = createSetupStore(userDataRoot, "installed")
  const arn = `arn:aws:lambda:${place.region}:${place.account}:microvm-image:flywheel-project`
  const inputs = { setupScript: "", dependencyFiles: "", recipe: "1", commit: "a", head: "a" }
  const setup = { ...place, startedAt: 1, builds: 0, environmentFiles: [] }
  let managed = true
  const environments = createCloudEnvironments("installed", { managedHost: async () => managed, aws: () => { throw new Error("no client") } })
  const served = environments.serve({
    addressName: projectRoot, directories: { ...projectFolders(projectRoot), userDataRoot }, projectionReader: asAsyncEventReadSurface(store), eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
    launcher: ownedSpawnProbe(() => makeMockOwnedProcess({ stdout: streamOf(`${projectRoot}\n${projectRoot}\n`) })), deliverNotification: async () => false,
  })
  cleanup.defer(async () => { await served.dispose() })
  const launch: ExecutionEnvironmentLaunch = {
    sessionId: "child", projectRoot, executionCwd: projectRoot, publishes: false, needsThisComputer: false, continued: false, headless: false, repeatsMeasurement: async () => false, onWait: () => {},
  }
  const build = { upload: "zip", inputs, startedAt: 1, phase: "building" as const, createsImage: true }
  if (failure === "setup") await setups.write(projectRoot, setup)
  else await images.update(arn, () => ({ projectRoot, build }))
  expect(await environments.open({ ...launch, sessionId: "pending" })).toBeUndefined()
  const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
  const chat = await environments.open({ ...launch, sessionId: "chat", chat: { onFailure: () => {} }, commands: () => tasks })
  if (!chat) throw new Error("Missing managed chat")
  const bash = chat.tool("bash", createBashDefinition({ ...bashExecution(tasks), operations: makeMockOps() }), testKernelToolDeps({ sessionId: "chat", backgroundTasks: tasks }))
  const probe = ownedSpawnProbe()
  const context = dispatchedToolContext({ ...projectFolders(projectRoot), userDataRoot, executionCwd: projectRoot, scratchDir: directory("managed-shell-"), sessionId: "chat", artifactScopeId: "chat", retrievalSessionId: "chat", executionEnvironment: chat, spawnOwned: probe.spawnOwned })
  const command = { command: "check-account", summary: "Check account" }
  if (failure === "setup") {
    await setups.write(projectRoot, { ...setup, failure: { at: 2, hasLog: false, problem: { message: "No script" } } })
  } else {
    await images.update(arn, () => ({ projectRoot, failure: { at: 2, reason: "No build" } }))
    await setups.write(projectRoot, { ...setup, builds: 1 })
    expect(await environments.open({ ...launch, sessionId: "repairing" })).toBeUndefined()
    await setups.write(projectRoot, undefined)
  }
  expect(environments.placesOnMachines(projectRoot)).toBe(false)
  await expect(environments.open(launch)).rejects.toThrow("Cloud agents")
  expect(await dispatchTool(bash, command, context)).toMatchObject({ outcome: "error", content: expect.stringContaining("Cloud agents") })
  expect(probe.launches).toHaveLength(0)
  expect((await chat.facts(projectRoot)).remote).toBe(true)
  await expect(chat.files.pathExists(projectRoot)).rejects.toThrow("Cloud agents")
  expect((await dispatchTool(bash, { ...command, needs_this_computer: true }, context)).outcome).toBe("ok")
  expect(probe.launches).toHaveLength(1)
  expect(await environments.open({ ...launch, sessionId: "repair", needsThisComputer: true })).toBeUndefined()
  expect(await environments.open({ ...launch, sessionId: "publish", publishes: true })).toBeUndefined()
  if (failure === "setup") {
    // A setup that lost contact with a build can fail while the build record remains.
    await images.update(arn, () => ({ projectRoot, build }))
    await expect(environments.open({ ...launch, sessionId: "unfollowed" })).rejects.toThrow("Cloud agents")
    await images.update(arn, () => undefined)
  }
  managed = false
  expect(await environments.open({ ...launch, sessionId: "ordinary" })).toBeUndefined()
  managed = true
  await changeCloudAgentsProject(config, projectRoot, choice => choice && { ...choice, agents: "this-computer" })
  expect((await dispatchTool(bash, { ...command }, context)).outcome).toBe("ok")
  await changeCloudAgentsProject(config, projectRoot, choice => choice && { ...choice, agents: "cloud-machines" })
  await images.update(arn, image => ({ ...image, projectRoot, active: { version: "1.0", builtAt: 1, inputs } }))
  expect((await chat.facts(projectRoot)).remote).toBe(true)
  expect(environments.placesOnMachines(projectRoot)).toBe(true)
})

test("a project whose folder was renamed keeps its choice and its image", async () => {
  await using cleanup = new AsyncDisposableStack()
  const store = createSqliteEventStore(join(directory("cloud-renamed-"), "store.sqlite"))
  cleanup.defer(() => { store.close() })
  const userDataRoot = directory("cloud-renamed-account-")
  const config = await createRuntimeConfigOwner({ userDataRoot, watch: false })
  cleanup.defer(async () => { await config.dispose() })
  const account = "123456789012"
  await createImageStore(userDataRoot, "installed").update(`arn:aws:lambda:us-west-2:${account}:microvm-image:flywheel-project`, () => ({
    projectRoot: "/first", active: { version: "1.0", builtAt: 1, inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "a", head: "a" } },
  }))
  await changeCloudAgentsProject(config, "/first", () => ({ profile: "work", region: "us-west-2", account, agents: "cloud-machines", environment_files: [] }))
  const environments = createCloudEnvironments("installed", { aws: () => { throw new Error("no client") } })
  const placesAs = async (addressName: string): Promise<boolean> => {
    const served = environments.serve({
      addressName, directories: { ...projectFolders("/renamed"), userDataRoot }, projectionReader: asAsyncEventReadSurface(store), eventWriter: asAsyncEventWriter(store), config, skillPackages: () => [],
      launcher: { spawnOwned: () => { throw new Error("no program starts") } }, deliverNotification: async () => false,
    })
    try { return environments.placesOnMachines("/renamed") } finally { await served.dispose() }
  }
  expect([await placesAs("/first"), await placesAs("/renamed")]).toEqual([true, false])
})
