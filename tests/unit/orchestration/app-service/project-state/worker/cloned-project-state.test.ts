import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"

import { createKeyedLanes } from "../../../../../../src/infra/async/ordered-lane.js"
import { openProject } from "../../../../../../src/infra/projects/project-records.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { snapshotEventStore } from "../../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { asAsyncEventReadSurface, readCapturedFacts } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { continueCapacityWaits } from "../../../../../../src/orchestration/app-service/executor/execution/capacity-wait-continuation.js"
import { continueOwedWork } from "../../../../../../src/orchestration/app-service/executor/execution/owed-work-continuation.js"
import { createSavedWorkContinuation } from "../../../../../../src/orchestration/app-service/executor/execution/saved-work-continuation.js"
import { settleClonedProjectState } from "../../../../../../src/orchestration/app-service/project-state/worker/cloned-project-state.js"
import { workflowRunReader } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { recordedPlace } from "../../../../../../src/orchestration/modules/cloud-agents/agents/placement.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND, writeCommandHandover } from "../../../../../../src/orchestration/session/command-handover.js"
import { lostWork } from "../../../../../../src/orchestration/session/control/background-work/background-scripts.js"
import { registerCapacityWaits } from "../../../../../../src/orchestration/session/control/capacity-wait.js"
import { putCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { chatSessionActions, readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { putHostedWorkflow } from "../../../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { readBackgroundCommands } from "../../../../../../src/orchestration/session/runtime-facts/background-index-projection.js"
import type { BackgroundCommandRecord } from "../../../../../../src/infra/substrate/runtime-facts/runtime-fact-types.js"
import { SAVED_WORK_IN_FLIGHT_KIND, writeSavedWork } from "../../../../../../src/orchestration/session/control/saved-work.js"
import { USAGE_SETTLEMENT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/history/usage-settlement.js"
import { buildChatExecutionDirectoryMoved } from "./_cloned-project-fixture.js"
import { CREATED_STATE_EPOCH } from "../../../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { prepareWorkspaceState } from "../../../../../../src/orchestration/workspace-state/workspace-state.js"
import { testDirectories } from "../../../../../helpers/directories.js"
import { resumeDispatch } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { openProjectState } from "../../../../../helpers/project-recovery.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"
import { cleanup, closeFixtures } from "./_project-state-recovery-fixture.js"
import { cutChat, laneFixture, launchSubagent } from "./_project-state-recovery-lane-fixture.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

afterEach(closeFixtures)

const PENDING_USAGE = {
  state: "pending", attemptId: "attempt-1", requestId: "request-1", profileId: "profile-1", budgetStreamId: "stream",
  identity: { providerSessionKey: "provider", conversationId: "conversation" }, turn: 1,
}

/** Copies the live project of `source` into another folder, as a clone does. */
async function copyOf(source: ReturnType<typeof laneFixture>) {
  const projectRoot = mkdtempSync(join(tmpdir(), "cloned-project-"))
  cleanup.push(() => { rmSync(projectRoot, { recursive: true, force: true }) })
  const dbFile = resolveEventStoreDbFile(projectStateDir(projectRoot))
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 })
  await snapshotEventStore(resolveEventStoreDbFile(source.directories.stateDir), dbFile)
  // The fixture opens a bare store. A served project's store carries its epoch.
  using db = new Database(dbFile)
  db.exec(`pragma user_version = ${CREATED_STATE_EPOCH}`)
  return testDirectories(projectRoot)
}

/** Opens the copy as an account service that serves the project does, and
 *  answers every piece of work that it would start. */
async function openAndContinue(directories: ReturnType<typeof testDirectories>) {
  const store = createRuntimeEventStore(resolveEventStoreDbFile(directories.stateDir))
  const raw = asAsyncEventReadSurface(store)
  const { gate, open, manager, projectionReader: reader } = openProjectState({ directories, reader: raw, writer: store })
  const started: string[] = []
  const ledger = registerCapacityWaits(reader, { reader, writer: store })
  try {
    gate.owe((await open(true)).owed)
    await gate.settle(gate.owed())
    const shared = {
      lanes: createKeyedLanes(), settled: () => {}, endSavedScripts: async () => {},
      dispatch: resumeDispatch(async (request) => { started.push(request.type); throw new Error("must not start") }),
      workflows: { resumeWorkflow: async (id: string) => { started.push(id); throw new Error("must not start") } },
    }
    const result = await createSavedWorkContinuation({
      adoptCommands: async () => { started.push(...await reader.sessionsWithInFlight(COMMAND_HANDOVER_IN_FLIGHT_KIND)) },
      continueCutWork: (stopped) => continueOwedWork({ ...shared, reader, writer: store, manager, settle: gate.settle, supervisor: { activateSession: async (id: string) => { started.push(id); return true } }, stopped }),
      continueScripts: async () => { started.push(...await reader.sessionsWithInFlight(SAVED_WORK_IN_FLIGHT_KIND)); return [] },
      continueCapacityWaits: (signal) => continueCapacityWaits({ ...shared, projectionReader: reader, liveStore: reader, ledger, signal }),
      capacityTime: ledger.wakeAt,
    }).run()
    return { started, result }
  } finally {
    ledger.dispose()
    await store.close()
  }
}

test("everything that ran or waited rests as a person's interrupt in the copy, and no open starts it", async () => {
  const source = laneFixture()
  const { store, manager, reader } = source
  const chat = await cutChat(source, "working")
  const child = await launchSubagent(source, chat, "child", "is cut")
  const waiting = await cutChat(source, "waiting")
  await putCapacityWait(store, { sessionId: waiting.sessionId, continuesAt: 1 })
  const members: { readonly sessionId: string; readonly conversationId: string }[] = []
  for (const id of ["flow", "waiting-flow", "restarted-flow"]) {
    await publishTestWorkflow(manager, { id, launchedFrom: { parentSessionId: chat.sessionId, conversationId: chat.conversationId, toolUseId: `${id}-call` } })
    // A restart during the wait drops the hosted cell, because only the wait continues the run.
    if (id !== "restarted-flow") await putHostedWorkflow(store, id)
    const sessionId = await startTestWorkflowMember(manager, store, id)
    if (id !== "flow") await putCapacityWait(store, { sessionId, continuesAt: 1 })
    members.push({ sessionId, conversationId: `${id}-conversation` })
  }
  for (const agent of [child, ...members]) {
    const tree = await tryOpenConversationTree({ ...agent, store: reader, writer: store })
    if (!tree) throw new Error("missing agent tree")
    try { await tree.appendMessage({ kind: "user", content: "Prepare the report.", origin: "system" }) } finally { tree.dispose() }
  }
  await writeCommandHandover({ reader, writer: store, row: {
    sessionId: chat.sessionId, conversationId: chat.conversationId, processId: "p", description: "server", logPath: "/l", recordPath: "/r", channel: "c", token: "t", pid: 4, startedAtMs: 1,
  } })
  await writeSavedWork(store, {
    sessionId: chat.sessionId, conversationId: chat.conversationId, processId: "script", module: "code-mode", toolUseId: "code-call", description: "script", startedAtMs: 1,
    account: "It made no calls.", commands: [], children: [], payload: {},
  })
  await store.putInFlight(chat.sessionId, USAGE_SETTLEMENT_IN_FLIGHT_KIND, "attempt-1", PENDING_USAGE)
  await store.putInFlight(chat.sessionId, "file.mutation", "operation", { version: 99 })
  const before = store.currentPosition()

  // An unsettled copy starts work, so the opens below can tell.
  expect((await openAndContinue(await copyOf(source))).started).not.toEqual([])
  const directories = await copyOf(source)
  expect(await settleClonedProjectState(directories, () => undefined)).toBeGreaterThan(0)

  expect(store.currentPosition()).toBe(before)
  const copy = createRuntimeEventStore(resolveEventStoreDbFile(directories.stateDir))
  try {
    const copied = asAsyncEventReadSurface(copy)
    for (const { sessionId, conversationId } of [chat, child, waiting, ...members]) {
      const end = await readChatTurnEnd(copied, conversationId)
      expect({ sessionId, end }).toMatchObject({ sessionId, end: { recorded: true, end: { reason: "paused", pausedBy: "person" } } })
      expect(chatSessionActions("chat", "inactive", end)).toContain("chat.resume")
    }
    for (const id of ["flow", "waiting-flow", "restarted-flow"]) {
      expect({ id, cut: await workflowRunReader(copied).readCut(id) }).toMatchObject({ id, cut: { by: "person" } })
    }
    for (const kind of [COMMAND_HANDOVER_IN_FLIGHT_KIND, SAVED_WORK_IN_FLIGHT_KIND]) expect(await copied.sessionsWithInFlight(kind)).toEqual([])
    for (const kind of [USAGE_SETTLEMENT_IN_FLIGHT_KIND, "file.mutation"]) expect(await copied.sessionsWithInFlight(kind)).toEqual([chat.sessionId])
  } finally {
    await copy.close()
  }
  expect(await settleClonedProjectState(directories, () => undefined)).toBe(0)
  for (let open = 0; open < 2; open += 1) {
    expect(await openAndContinue(directories)).toEqual({ started: [], result: { pending: 0, at: null, next: null } })
  }
})

test("the agent of the copy hears of no crash of a command or a script that still runs in the original", async () => {
  const source = laneFixture()
  const { store } = source
  const chat = await cutChat(source, "working")
  const record = (payload: BackgroundCommandRecord) => store.append(prepareSessionFactAppend(chat.sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload }))
  const running = { description: "dev server", startedAtMs: 1, state: "running" } as const
  await record({ ...running, toolUseId: "toolu_server", processId: "bash-bg-1", owner: "host" })
  await record({ ...running, toolUseId: "toolu_script", processId: "code-bg-1" })
  const { state: _state, ...fields } = running
  const ended = { ...fields, toolUseId: "toolu_ended", processId: "bash-bg-2", state: "settled", status: "completed", exitCode: 0, settledAtMs: 5 } as const
  await record({ ...running, toolUseId: ended.toolUseId, processId: ended.processId, owner: "host" })
  await record(ended)
  const directories = await copyOf(source)
  const reported = async () => {
    const copy = createRuntimeEventStore(resolveEventStoreDbFile(directories.stateDir))
    try {
      const reader = asAsyncEventReadSurface(copy)
      return { lost: (await lostWork(reader, chat.sessionId, () => false)).map(({ meta }) => meta.id), records: [...(await readBackgroundCommands(reader, chat.sessionId)).values()] }
    } finally { await copy.close() }
  }
  expect((await reported()).lost).toEqual(["bash-bg-1", "code-bg-1"])

  await settleClonedProjectState(directories, () => undefined)

  const { lost, records } = await reported()
  expect(lost).toEqual([])
  expect(records).toMatchObject([
    { toolUseId: "toolu_server", state: "settled", settledAtMs: 1 },
    { toolUseId: "toolu_script", state: "settled", settledAtMs: 1 },
    ended,
  ])
})

test("folders where work runs move with the project, and text and other folders stay", async () => {
  const source = laneFixture()
  const { store, manager, reader, directories: { projectRoot } } = source
  const chat = await cutChat(source, "mover")
  const otherFolder = realpathSync(tmpdir())
  const elsewhere = await manager.createChat({ name: "elsewhere", executionCwd: otherFolder, initialState: "inactive" })
  const child = await launchSubagent(source, chat, "child", "completes")
  await publishTestWorkflow(manager, { id: "flow", launchedFrom: { parentSessionId: chat.sessionId, conversationId: chat.conversationId, toolUseId: "flow-call" } })
  const tree = await tryOpenConversationTree({ ...chat, store: reader, writer: store })
  if (!tree) throw new Error("missing tree")
  try { await tree.appendMessage({ kind: "user", origin: "human", content: `Look in ${projectRoot}/src.` }) } finally { tree.dispose() }
  await store.append(buildChatExecutionDirectoryMoved(chat, join(projectRoot, "packages", "app")))
  const cloud = { account: "111122223333", region: "us-east-2" }
  await store.append({
    aggregateId: `session:${child.sessionId}`, sessionId: child.sessionId, timestamp: Date.now(), actor: "flywheel",
    type: "cloud_machine.placed", version: 1, payload: { place: "cloud-machine", ...cloud, workTree: projectRoot },
  })

  const directories = await copyOf(source)
  const moved = (folder: string) => folder === projectRoot || folder.startsWith(projectRoot + sep) ? `/home/me/app${folder.slice(projectRoot.length).split(sep).join("/")}` : undefined
  expect(await settleClonedProjectState(directories, moved)).toBeGreaterThan(0)

  const copy = createRuntimeEventStore(resolveEventStoreDbFile(directories.stateDir))
  try {
    const copied = asAsyncEventReadSurface(copy)
    const payloads = async (type: string, sessionId?: string) => (await readCapturedFacts(copied, { types: [type], ...(sessionId ? { sessionId } : {}) })).map(({ payload }) => payload)
    expect(await payloads("session.created", chat.sessionId)).toMatchObject([{ executionCwd: "/home/me/app" }])
    // A folder on the machine is no valid folder of a Windows computer, and the work there still rests.
    expect(await readChatTurnEnd(copied, chat.conversationId)).toMatchObject({ recorded: true, end: { reason: "paused", pausedBy: "person" } })
    expect(await payloads("session.created", elsewhere)).toMatchObject([{ executionCwd: otherFolder }])
    expect(await payloads("child_run.created", child.sessionId)).toMatchObject([{ executionCwd: "/home/me/app" }])
    expect(await payloads("chat.execution_directory.moved")).toMatchObject([{ moves: [{ directory: "/home/me/app/packages/app" }] }])
    expect(await recordedPlace(copied, child.sessionId)).toEqual({ ...cloud, workTree: "/home/me/app" })
    expect(await payloads("workflow.run.registered")).toMatchObject([{ settings: { executionCwd: "/home/me/app" } }])
    expect(JSON.stringify(await payloads("chat.entries.appended", chat.sessionId))).toContain(JSON.stringify(`Look in ${projectRoot}/src.`))
    const records = (await payloads("workspace.facts.migrated")).filter((payload) => payload.migrationId === "cloned-project-folders")
    expect(records).toHaveLength(1)
  } finally {
    await copy.close()
  }
})

test("a received project whose folder is renamed before its first open keeps its chats", async () => {
  const source = laneFixture()
  const chat = await cutChat(source, "traveller")
  const { projectRoot } = source.directories
  const staged = await copyOf(source)
  const received = `${staged.projectRoot}-received`
  const renamed = `${staged.projectRoot}-renamed`
  cleanup.push(() => { for (const folder of [received, renamed]) rmSync(folder, { recursive: true, force: true }) })
  // The sender stages the copy with a private account folder, so the receiver first sees the project at its own path.
  const accountHome = join(staged.projectRoot, "sender")
  await settleClonedProjectState({ ...staged, accountHome, userDataRoot: join(accountHome, ".flywheel") }, (folder) => folder === projectRoot ? received : undefined)
  renameSync(staged.projectRoot, received)
  openProject(staged.userDataRoot, received)
  renameSync(received, renamed)

  const { dbFile, generation } = prepareWorkspaceState(testDirectories(renamed))

  generation.release()
  const store = createRuntimeEventStore(dbFile)
  try {
    const created = await readCapturedFacts(asAsyncEventReadSurface(store), { types: ["session.created"], sessionId: chat.sessionId })
    expect(created.map(({ payload }) => payload)).toMatchObject([{ executionCwd: renamed }])
  } finally {
    await store.close()
  }
})
