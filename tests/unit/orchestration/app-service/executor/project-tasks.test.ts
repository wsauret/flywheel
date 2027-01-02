import { expect, jest, spyOn, test } from "bun:test"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { authDir, projectSkillsDir } from "../../../../../src/infra/platform/files/paths.js"
import { createPersistentProcessManager } from "../../../../../src/infra/supervision/persistent/persistent-process-manager.js"
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { createProjectExecutionRuntime } from "../../../../../src/orchestration/app-service/executor/execution/project-execution-composition.js"
import { ProjectExecutionStopping } from "../../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import { createProjectTasks } from "../../../../../src/orchestration/app-service/executor/project-tasks.js"
import { getSharedModelsClient } from "../../../../../src/orchestration/config/models/llm-clients.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { writeScriptTask } from "../../../../../src/orchestration/modules/cloud-agents/setup/script-author.js"
import { WRITE_SCRIPT_TASK } from "../../../../../src/orchestration/modules/cloud-agents/setup/script-request.js"
import * as queryLauncher from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/query-launcher.js"
import { LOGIN_ACCOUNTS_DIRECTORY } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js"
import { projectFolders, temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { observedLogins } from "../../../../helpers/login-observations.js"
import { testProviderSessionLifetime } from "../../../../helpers/provider-authority.js"
import { preparedRequest } from "../../agent-runtime/llm/_provider-chain-harness.js"
import { servedProjectState } from "../_served-project-state-fixture.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"

const temporaryDirectory = temporaryDirectories()
const TASK = { module: "cloud-agents", task: WRITE_SCRIPT_TASK, input: {} }
const MODEL = "claude-sonnet-4-6"

test("a refused login fails the model request of a task and asks nobody, also in an executor that serves clients", async () => {
  const root = realpathSync(temporaryDirectory("project-task-login-"))
  const accountHome = join(root, "home")
  const paths = { ...projectFolders(join(root, "project")), executionCwd: join(root, "project"), accountHome, userDataRoot: join(accountHome, ".flywheel") }
  mkdirSync(paths.projectRoot, { recursive: true })
  const account = { accountId: "claude-personal", identity: "personal@example.com", configDir: join(authDir(paths.userDataRoot, "default"), LOGIN_ACCOUNTS_DIRECTORY, "a") }
  await Bun.write(join(account.configDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: account.accountId, emailAddress: account.identity } }))
  const observations = observedLogins(account)
  const failure = normalizeProviderAttemptFailure(Object.assign(new Error("login refused"), { status: 401 })).failure
  if (failure._tag !== "AuthFailure") throw new Error("expected a login refusal")

  // The engine lists one model, and no metadata arrives.
  using _metadata = spyOn(getSharedModelsClient(paths.userDataRoot), "refresh").mockResolvedValue(undefined)
  using _lineup = spyOn(queryLauncher, "describeCliLogin").mockResolvedValue({ loggedIn: true, models: [{ value: "sonnet", resolvedModel: MODEL, displayName: "Sonnet", description: "Sonnet" }] })
  using _task = spyOn(writeScriptTask, "run").mockImplementation(async (_input, services, signal) => {
    const models = await services.models()
    const capture = await models.captureProviderConnection()
    const plan = capture.providers.selection.plan(MODEL, capture.connection, capture.eligibility)
    const client = await capture.admit(new Map([[MODEL, plan]])).createLLMClient(MODEL, undefined, undefined, testProviderSessionLifetime())
    observations.recordRequest(account, "login-rejected")
    return await (await client.admitRequest()).run({ signal, prepare: preparedRequest, execute: async () => ({ kind: "login_refused", failure, value: "refused" }) })
  })
  // Declared after the spies, so the executor stops before they end.
  await using cleanup = new AsyncDisposableStack()
  const questions: unknown[] = []
  cleanup.defer(observations.observe(() => {
    for (const question of observations.loginQuestions()) {
      questions.push(question)
      // A wait would hold the test, so the person declines at once.
      observations.answerLogin(question.id, "declined")
    }
  }))
  const executor = await startTasks(paths, cleanup)

  expect(await executor.client.runTask(TASK, new AbortController().signal)).toBe("refused")
  expect(questions).toEqual([])
}, 60_000)

async function startTasks(paths: ReturnType<typeof testDirectories>, cleanup: AsyncDisposableStack) {
  const served = servedProjectState(paths)
  cleanup.defer(() => served.close())
  const persistent = createPersistentProcessManager()
  cleanup.defer(() => persistent.releaseAll())
  const executor = await createProjectExecutionRuntime({
    ...paths, addressName: paths.projectRoot, state: served.state, accountPid: process.pid, interactive: true,
    workerUrl: new URL("../../../../../src/cli/composition/worker-entry.ts", import.meta.url).href,
    launcher: {
      spawnOwned: async () => { throw new Error("No process may start during this test") },
      adoptOwned: async () => { throw new Error("No command may be adopted during this test") },
      open() { return this },
      close: async () => ({ settled: true }),
    },
    persistentProcesses: persistent.client(), allowPersistentProcesses: false,
  })
  cleanup.defer(async () => { await executor.dispose({ clientsHold: false }) })
  return executor
}

test("a setup assessment can use a skill installed since the last published revision", async () => {
  const base = realpathSync(temporaryDirectory("project-task-guidance-"))
  const paths = { ...testDirectories(join(base, "project")), accountHome: join(base, "home"), userDataRoot: join(base, "home", ".flywheel") }
  mkdirSync(paths.projectRoot, { recursive: true })
  mkdirSync(paths.accountHome, { recursive: true })
  using _metadata = spyOn(getSharedModelsClient(paths.userDataRoot), "refresh").mockResolvedValue(undefined)
  using _task = spyOn(writeScriptTask, "run").mockImplementation(async (_input, services) => {
    const guidance = await services.guidance(() => false)
    return guidance.readSkill("inventory-check") ?? null
  })
  await using cleanup = new AsyncDisposableStack()
  const executor = await startTasks(paths, cleanup)
  const run = () => executor.client.runTask(TASK, new AbortController().signal)
  expect(await run()).toBeNull()
  await Bun.write(join(projectSkillsDir(paths.stateDir), "inventory-check/SKILL.md"), "---\ndescription: Inventory checks\n---\nRequires inventory-cli.\n")
  expect(await run()).toContain("Requires inventory-cli.")
}, 60_000)

/** The tasks of an executor whose model access never becomes ready. */
function waitingForModels() {
  const waits: AbortSignal[] = []
  const tasks = createProjectTasks(composeFirstPartyModules, {
    directories: testDirectories("/scratch"),
    reload: async () => { throw new Error("Waiting for model access needs no reload") },
    context: () => { throw new Error("Waiting for model access needs no guidance") },
    launcher: { spawnOwned: async () => { throw new Error("No process may start during this test") } },
    accounting: { reader: asAsyncEventReadSurface(inMemoryEventReader([])), writer: refusingEventWriter() },
    models: (signal) => new Promise((_resolve, reject) => {
      waits.push(signal)
      signal.addEventListener("abort", () => { reject(signal.reason) }, { once: true })
    }),
  })
  return { tasks, waits }
}

test("a task that waits for its model access ends with the reason of its withdrawal, its executor's stop, or its time limit", async () => {
  using _task = spyOn(writeScriptTask, "run").mockImplementation(async (_input, services) => { await services.models(); return null })
  const { tasks, waits } = waitingForModels()
  const run = (signal = new AbortController().signal) => tasks.run(TASK, signal).then(() => "finished", (error: unknown) => error)
  const waiting = async (count: number) => { while (waits.length < count) await Promise.resolve() }
  // The contribution loads its module at its first run.
  await import("../../../../../src/orchestration/modules/cloud-agents/setup/script-author.js")
  jest.useFakeTimers()
  try {
    const withdrawal = new AbortController()
    const withdrawn = run(withdrawal.signal)
    await waiting(1)
    withdrawal.abort(new Error("Cloud agents are being removed."))
    expect(await withdrawn).toEqual(new Error("Cloud agents are being removed."))

    const slow = run()
    await waiting(2)
    jest.advanceTimersByTime(30 * 60_000)
    expect(await slow).toEqual(new Error("The work did not finish within 30 minutes, so Flywheel stopped it."))

    const stopped = run()
    await waiting(3)
    tasks.stop()
    expect(await stopped).toBeInstanceOf(ProjectExecutionStopping)
    expect(tasks.running()).toBe(false)
  } finally {
    jest.useRealTimers()
  }
})
