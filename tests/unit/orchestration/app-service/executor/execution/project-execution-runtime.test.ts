import { expect, mock, spyOn, test } from "bun:test"
import { childRunCreated } from "../../../../../helpers/subagent-runs.js"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPersistentProcessManager } from "../../../../../../src/infra/supervision/persistent/persistent-process-manager.js"
import * as eventLoopLag from "../../../../../../src/infra/diagnostics/event-loop-lag.js"
import { authDir, resolveEventStoreDbFile, subscriptionUsageAuthorityDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { EventReaderService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import { createConversationTreeProjection } from "../../../../../../src/orchestration/session/conversation/conversation-projection.js"
import { installedChildSessionHistory } from "../../../../../../src/orchestration/session/control/module-session-operations.js"
import { createProjectExecutionRuntime } from "../../../../../../src/orchestration/app-service/executor/execution/project-execution-composition.js"
import type { SavedWorkResult } from "../../../../../../src/orchestration/app-service/executor/execution/saved-work-continuation.js"
import * as runtimeChatKernel from "../../../../../../src/orchestration/app-service/supervisor/runtime-chat-kernel.js"
import type { RuntimeChatKernel } from "../../../../../../src/orchestration/app-service/supervisor/runtime-chat-kernel.js"
import { createRuntimeSupervisor } from "../../../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { createChatRunnerLoader } from "../../../../../../src/orchestration/app-service/supervisor/chat-runner-loader.js"
import { createKeyedLanes } from "../../../../../../src/infra/async/ordered-lane.js"
import { durableBranchHasUserMessage } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { mockRunner, quietSupervisorCollaborators, testSessionAuthAdmission } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { createSessionViewLoader } from "../../../../../../src/orchestration/app-service/projections/session-view.js"
import { repoDefinitions } from "../../../../../helpers/project-definitions.js"
import { testCapabilityModules } from "../../../../../helpers/request-tool-surface.js"
import { servedProjectState } from "../../_served-project-state-fixture.js"
import { ACCOUNT_UPDATES_ONLY } from "../../../../../../src/orchestration/app-service/mutations/settings-mutations.js"
import { unusedChildSessionControl } from "../../../../../helpers/child-session-control.js"
import type { NotificationEpisodeInput } from "../../../../../../src/infra/substrate/events/notification-episode.js"
import { AuthProfileManager } from "../../../../../../src/orchestration/auth/auth-profile-manager.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../../../helpers/directories.js"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "execution-runtime-"))
  const projectRoot = join(root, "project")
  const accountHome = join(root, "home")
  const userDataRoot = join(accountHome, ".flywheel")
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(userDataRoot, { recursive: true })
  const served = servedProjectState({ ...projectFolders(projectRoot), accountHome, userDataRoot })
  return {
    ...served,
    paths: { ...projectFolders(projectRoot), executionCwd: projectRoot, accountHome, userDataRoot },
    async close() { await served.close(); rmSync(root, { recursive: true, force: true }) },
  }
}

// A composed executor that serves a chat or a summary read boots its real
// background Worker, and its disposal waits until that Worker releases the
// project. The Worker loads the runtime module graph in a fresh isolate: well
// under a second here, but over 5 s on a loaded 4-CPU runner. A test that
// waits for that boot owns this deadline instead of Bun's 5 s default.
const WORKER_BOOT_TEST_TIMEOUT_MS = 60_000

function composeExecution(f: ReturnType<typeof fixture>, persistent: ReturnType<typeof createPersistentProcessManager>, notify?: (episode: NotificationEpisodeInput) => Promise<void>) {
  return createProjectExecutionRuntime({
    ...f.paths, addressName: f.paths.projectRoot, state: f.state, accountPid: process.pid,
    workerUrl: new URL("../../../../../../src/cli/composition/worker-entry.ts", import.meta.url).href,
    launcher: {
      spawnOwned: async () => { throw new Error("No process may start during this test") },
      adoptOwned: async () => { throw new Error("No command may be adopted during this test") },
      open() { return this },
      close: async () => ({ settled: true }),
    },
    persistentProcesses: persistent.client(), allowPersistentProcesses: false,
    ...(notify ? { notify } : {}),
  })
}

/** Composes the executor and returns the chat kernel that it assembled. */
async function composeExecutionKernel(f: ReturnType<typeof fixture>, persistent: ReturnType<typeof createPersistentProcessManager>) {
  let kernel: RuntimeChatKernel | undefined
  const assemble = runtimeChatKernel.assembleRuntimeChatKernel
  const capture = spyOn(runtimeChatKernel, "assembleRuntimeChatKernel").mockImplementation(async (...args) => {
    kernel = await assemble(...args)
    return kernel
  })
  try {
    const composition = await composeExecution(f, persistent)
    if (kernel === undefined) throw new Error("the executor assembled no chat kernel")
    return { composition, kernel }
  } finally {
    capture.mockRestore()
  }
}

test("execution composition opens no primary state connection and no usage database, holds the lag sampler until shutdown, and leaves its authority usable after it", async () => {
  const f = fixture()
  const profileDir = authDir(f.paths.userDataRoot, "default")
  mkdirSync(profileDir, { recursive: true })
  const usageDbFile = subscriptionUsageAuthorityDbFile(profileDir)
  const usageConnections: string[] = []
  const releaseSampler = mock(() => {})
  using _sampler = spyOn(eventLoopLag, "ensureEventLoopLagSampler").mockReturnValue({ [Symbol.dispose]: releaseSampler })
  const persistent = createPersistentProcessManager()
  const primaryConnections = new Map<Database, string>()
  const original = Database.prototype.exec
  const probe = spyOn(Database.prototype, "exec").mockImplementation(function(this: Database, sql: string) {
    if (this.filename === resolveEventStoreDbFile(projectStateDir(f.paths.projectRoot)) && !primaryConnections.has(this)) primaryConnections.set(this, new Error(sql).stack ?? sql)
    if (this.filename === usageDbFile) usageConnections.push(new Error(sql).stack ?? sql)
    return original.call(this, sql)
  })
  const fetchProbe = spyOn(globalThis, "fetch")
  let composition: Awaited<ReturnType<typeof createProjectExecutionRuntime>> | undefined
  try {
    composition = await composeExecution(f, persistent)
    expect(fetchProbe).not.toHaveBeenCalled()
    // Update work is the account service's. An executor composes none of it,
    // so it answers neither an update read nor the auto-install setting.
    // A matcher that waits for the promise itself hangs when a Worker message resumed this test.
    const refusal = (call: Promise<unknown>) => call.then(() => "no refusal", (error: Error) => error.message)
    expect(await refusal(composition.client.query({ type: "updateSnapshot" }))).toContain(ACCOUNT_UPDATES_ONLY)
    expect(await refusal(composition.client.dispatch({ type: "settings.set_update_auto_install", expected: true, value: false }))).toContain(ACCOUNT_UPDATES_ONLY)
    expect(primaryConnections.size).toBe(0)
    // The answer comes from the usage database, which only its Worker opens (ARCH-RUNTIME-011).
    expect(await composition.client.query({ type: "usage.spend", scope: { kind: "defaults" } })).toMatchObject({ profileId: "default", revision: 0 })
    expect(existsSync(usageDbFile)).toBe(true)
    let settlementWakes = 0
    const unsubscribe = composition.client.subscribe((event) => { if (event.type === "patch" && event.patch.payload.kind === "settlement.changed") settlementWakes++ })
    const opened = await composition.client.dispatch({ type: "chat.open" })
    if (!opened.ok || !opened.sessionId) throw new Error("Chat open refused")
    const sessionId = opened.sessionId
    await composition.client.dispatch({ type: "session.rename", sessionId, title: "Remote owner" })
    expect((await f.state.sessions.read(sessionId))?.label).toBe("Remote owner")
    expect(f.requests).toContain("session.control")
    // A child is never a catalog row (ARCH-PROTOCOL-048). Only a run an owner in this
    // process holds is work: a child whose run is recorded open with no owner
    // here keeps nothing busy.
    expect(await composition.blockers()).toEqual([])
    const parent = await f.state.sessions.read(sessionId)
    if (parent?.kind !== "chat") throw new Error("Missing parent chat")
    const childId = f.state.sessions.allocateId()
    await f.state.sessions.publishSubagent({
      id: childId, conversationId: f.state.sessions.allocateId(), description: "Inspect the runtime",
      launchedFrom: { parentSessionId: sessionId, conversationId: parent.conversationId, toolUseId: "tool-child" }, initialRoles: {},
      runBinding: {
        aggregateId: `session:${childId}`, timestamp: Date.now(), sessionId: childId,
        ...childRunCreated({ childSessionId: childId, parentSessionId: sessionId, parentToolCallId: "tool-child", description: "Inspect the runtime", executionCwd: f.paths.projectRoot }),
      },
      assignment: "inspect",
      promptFact: {
        aggregateId: `session:${childId}`, type: "subagent.prompted", version: 3, timestamp: Date.now(), actor: "flywheel", sessionId: childId,
        payload: { childRunId: "tool-child", prompt: "inspect", task: "inspect", toolNames: [] },
      },
    })
    expect((await composition.client.query({ type: "snapshot" })).rows.map((row) => row.id)).toEqual([sessionId])
    expect((await composition.client.query({ type: "sessionDetail", sessionId: childId })).view?.row).toMatchObject({ kind: "subagent", parentSessionId: sessionId })
    expect(await composition.blockers()).toEqual([])
    // The child whose run no owner here holds is the chat's tree, and it holds no work.
    expect(await composition.client.query({ type: "chatSettlement", sessionId })).toEqual({ state: "complete" })
    // A new chat changes what owns work, which wakes a client that waits on settlement.
    expect(settlementWakes).toBeGreaterThan(0)
    unsubscribe()
    expect(releaseSampler).not.toHaveBeenCalled()
    const shutdown = await composition.dispose({ clientsHold: false })
    expect(shutdown).toMatchObject({ kind: "settled" })
    expect(releaseSampler).toHaveBeenCalledTimes(1)
    composition = undefined
    expect(usageConnections).toEqual([])
    expect(f.state.available).toBe(true)
    await f.state.writer.append({ aggregateId: "probe", sessionId: "probe", type: "test.fact", version: 1, timestamp: 1, actor: "test", payload: {} })
    expect(f.store.aggregateSeq("probe")).toBe(0)
  } finally {
    fetchProbe.mockRestore()
    probe.mockRestore()
    await composition?.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("a system prompt file of the person raises one notice, and none when the project opens again", async () => {
  const f = fixture()
  const promptFile = join(f.paths.userDataRoot, "system-prompt.md")
  writeFileSync(promptFile, "You are a careful agent.")
  writeFileSync(join(f.paths.userDataRoot, "engineering-doctrine.md"), "Keep it small.")
  const raised: unknown[] = []
  const persistent = createPersistentProcessManager()
  try {
    for (let open = 0; open < 2; open += 1) {
      const composition = await composeExecution(f, persistent, async (episode) => { if (episode.type === "raise" && episode.occurrence.sourceId.startsWith("system-prompt-file:")) raised.push(episode.occurrence) })
      await composition.dispose({ clientsHold: false })
    }
    expect(raised).toEqual([expect.objectContaining({
      title: "Your system prompt file is in use", severity: "warning",
      message: `${promptFile} replaces the opening text of subagents, workflow agents, and unattended runs. A session with a person does not use it.`,
    })])
  } finally {
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("a chat opened in the executor records the profile that serves it, not the saved default", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  const bench = await new AuthProfileManager({ userDataRoot: f.paths.userDataRoot, projectRoot: f.paths.projectRoot, env: {} }).create("Bench")
  const previous = process.env.FLYWHEEL_AUTH_PROFILE
  process.env.FLYWHEEL_AUTH_PROFILE = "Bench"
  let composition: Awaited<ReturnType<typeof createProjectExecutionRuntime>> | undefined
  try {
    composition = await composeExecution(f, persistent)
    const opened = await composition.client.dispatch({ type: "chat.open" })
    if (!opened.ok || !opened.sessionId) throw new Error("Chat open refused")
    expect(await f.state.sessions.read(opened.sessionId)).toMatchObject({ authProfileId: bench })
  } finally {
    if (previous === undefined) delete process.env.FLYWHEEL_AUTH_PROFILE
    else process.env.FLYWHEEL_AUTH_PROFILE = previous
    await composition?.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("removing a local server republishes the Authentication view without the Usage module", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  writeFileSync(join(f.paths.userDataRoot, "flywheel.toml"), '[local_providers.ollama]\nbase_url = "http://127.0.0.1:9/v1"\nmodels = ["m"]\n')
  let composition: Awaited<ReturnType<typeof createProjectExecutionRuntime>> | undefined
  try {
    composition = await composeExecution(f, persistent)
    const providerIds = (auth: { readonly providers: readonly { readonly providerId: string }[] }) => auth.providers.map(({ providerId }) => providerId)
    expect(providerIds((await composition.client.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })).auth)).toContain("ollama")
    const published: string[][] = []
    const unsubscribe = composition.client.subscribe((event) => {
      if (event.type === "patch" && event.patch.payload.kind === "auth.changed") published.push(providerIds(event.patch.payload.auth))
    })
    expect(await composition.client.dispatch({ type: "auth.server.remove", id: "ollama" })).toEqual({ ok: true })
    unsubscribe()
    expect(published.length).toBeGreaterThan(0)
    expect(published.at(-1)).not.toContain("ollama")
  } finally {
    await composition?.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("removing a server is refused while a profile other than the active one holds its key", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  const configPath = join(f.paths.userDataRoot, "flywheel.toml")
  const source = '[custom_providers.corp]\nbase_url = "http://127.0.0.1:9/v1"\nmodels = ["m"]\n'
  writeFileSync(configPath, source)
  const work = await new AuthProfileManager({ userDataRoot: f.paths.userDataRoot, projectRoot: f.paths.projectRoot, env: {} }).create("Work")
  const authFile = join(authDir(f.paths.userDataRoot, work), "auth.json")
  writeFileSync(authFile, JSON.stringify({ corp: { type: "api_key", key: "sk-fake" } }), { mode: 0o600 })
  let composition: Awaited<ReturnType<typeof createProjectExecutionRuntime>> | undefined
  try {
    composition = await composeExecution(f, persistent)
    expect((await composition.client.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })).auth.profile.id).toBe("default")
    expect(await composition.client.dispatch({ type: "auth.server.remove", id: "corp" })).toEqual({ ok: false, error: expect.stringContaining("in the Work profile") })
    expect(readFileSync(configPath, "utf8")).toBe(source)
    writeFileSync(authFile, "{}", { mode: 0o600 })
    expect(await composition.client.dispatch({ type: "auth.server.remove", id: "corp" })).toEqual({ ok: true })
    expect(readFileSync(configPath, "utf8")).not.toContain("corp")
  } finally {
    await composition?.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("remote kernel uses the existing supervisor and chat runner delivery path", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  const { composition, kernel } = await composeExecutionKernel(f, persistent)
  const delivered: string[] = []
  const authAdmission = testSessionAuthAdmission()
  const supervisor = createRuntimeSupervisor({
    sessionStore: kernel.sessionStore, workflowHosts: kernel.workflowHosts, manager: kernel.manager, directories: f.paths,
    runtime: kernel.runtime, projectionReader: kernel.projectionReader, writer: kernel.eventWriter,
    transcriptCache: kernel.transcriptCache,
    sessionViewLoader: createSessionViewLoader({ reader: kernel.projectionReader, projectionReader: kernel.projectionReader, writer: kernel.eventWriter }),
    ...quietSupervisorCollaborators(),
    runnerCapabilities: async () => ({
      runnerLoader: createChatRunnerLoader({ authAdmission, createRunner: async (options) => mockRunner(options.sessionId, {
        deliverCommitted: (input) => { delivered.push(typeof input === "string" ? input : input.text); return true },
      }) }),
      definitions: repoDefinitions(), moduleSelection: testCapabilityModules, childSessions: unusedChildSessionControl(),
      resolveKey: async () => undefined, authAdmission, workflowMode: () => "ask",
      recall: async () => ({ hits: [] }), subscribeProfiles: () => async () => {},
    }),
    authProfileId: () => "default",
    lifecycle: { settleSessionStore: async () => {}, settleAuthAdmission: async () => {} },
    lanes: createKeyedLanes(),
    clientsHold: () => false,
  })
  try {
    expect(kernel.manager).toBe(f.state.sessions)
    // Held projections and run controls are keyed by reader identity, so every
    // read name in the executor must hold the state client itself.
    expect(kernel.eventReader).toBe(f.state)
    expect(kernel.projectionReader).toBe(f.state)
    expect(kernel.runtime.runSync(EventReaderService)).toBe(f.state)
    const sessionId = await supervisor.openSessionRuntime()
    expect(await supervisor.sendChat(sessionId, "same runner")).toEqual({ ok: true })
    await supervisor.ensureChatRunner(sessionId)
    expect(delivered).toEqual(["same runner"])
    const metadata = await f.state.sessions.read(sessionId)
    if (!metadata || metadata.kind !== "chat") throw new Error("Missing chat")
    expect(await durableBranchHasUserMessage({ conversationId: metadata.conversationId, sessionId, store: kernel.eventReader })).toBe(true)
    expect(f.requests).toContain("append")
  } finally {
    await supervisor.disposeAll()
    await composition.dispose({ clientsHold: false })
    persistent.releaseAll()
    expect(f.state.available).toBe(true)
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("a settled child releases the conversation tree its writer held in the executor", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  const { composition, kernel } = await composeExecutionKernel(f, persistent)
  try {
    const parentSessionId = await kernel.manager.createChat({ initialState: "inactive" })
    const parent = await kernel.manager.read(parentSessionId)
    if (parent?.kind !== "chat") throw new Error("Missing parent chat")
    // A chat runner gives its child authority the reader that its session
    // resources resolve from the runtime, and the session store's reader.
    const authority = installedChildSessionHistory().createAuthority({
      manager: kernel.manager,
      reader: kernel.runtime.runSync(EventReaderService),
      projectionReader: kernel.projectionReader,
      writer: kernel.eventWriter,
      ...projectFolders(f.paths.projectRoot),
    })
    const childSessionId = authority.allocateId()
    const childConversationId = authority.allocateId()
    const child = await authority.publish({
      childSessionId, childConversationId, parentSessionId, parentConversationId: parent.conversationId, parentToolUseId: "tool-child",
      description: "Inspect the runtime", executionCwd: f.paths.projectRoot, authProfileId: "default", initialRoles: {},
      runBinding: {
        aggregateId: `session:${childSessionId}`, timestamp: Date.now(), sessionId: childSessionId,
        ...childRunCreated({ childSessionId, parentSessionId, parentToolCallId: "tool-child", description: "Inspect the runtime", executionCwd: f.paths.projectRoot }),
      },
      promptFact: {
        aggregateId: `session:${childSessionId}`, type: "subagent.prompted", version: 3, timestamp: Date.now(), actor: "flywheel", sessionId: childSessionId,
        payload: { childRunId: "tool-child", prompt: "inspect", task: "inspect", toolNames: [] },
      },
      assignment: "inspect",
    })
    await child.conversation.buildContext()
    const held = createConversationTreeProjection(kernel.projectionReader, childConversationId)
    expect(createConversationTreeProjection(kernel.projectionReader, childConversationId)).toBe(held)
    await child.settle()
    expect(createConversationTreeProjection(kernel.projectionReader, childConversationId)).not.toBe(held)
  } finally {
    await composition.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)

test("a running continuation keeps the project open until its work settles", async () => {
  const f = fixture()
  const persistent = createPersistentProcessManager()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let composition: Awaited<ReturnType<typeof composeExecution>> | undefined
  let continuing: Promise<SavedWorkResult> | undefined
  using _heldRecovery = spyOn(f.state.sessions, "settleRecovery").mockImplementation(async () => {
    entered.resolve()
    await release.promise
  })
  try {
    await f.state.sessions.createChat({ initialState: "active" })
    composition = await composeExecution(f, persistent)
    expect(await composition.blockers()).toEqual([])
    continuing = composition.continueSavedWork()
    await entered.promise
    expect(await composition.blockers()).toEqual([{ projectRoot: f.paths.projectRoot, projectLabel: "project", reason: "turn" }])
    release.resolve()
    expect(await continuing).toEqual({ pending: 0, at: null, next: null })
    expect(await composition.blockers()).toEqual([])
  } finally {
    release.resolve()
    await continuing?.catch(() => {})
    await composition?.dispose({ clientsHold: false })
    persistent.releaseAll()
    await f.close()
  }
}, WORKER_BOOT_TEST_TIMEOUT_MS)
