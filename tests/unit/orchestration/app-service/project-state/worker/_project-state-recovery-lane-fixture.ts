import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntimeEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { contentEvidence } from "../../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { buildDurableSubagentCreated, buildSubagentCompleted, buildSubagentPrompted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { testDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { removeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { createProjectStateService } from "../../../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { createProjectStateSessionsService } from "../../../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import type { SessionRecoveryGate } from "../../../../../../src/orchestration/app-service/project-state/worker/session-recovery-gate.js"
import { cleanup } from "./_project-state-recovery-fixture.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

/** A project over the lane-owned runtime store, as the state Worker opens it. */
export function laneFixture() {
  const projectRoot = mkdtempSync(join(tmpdir(), "project-recovery-gate-"))
  const store = createRuntimeEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  const reader = asAsyncEventReadSurface(store)
  const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store, writer: store })
  cleanup.push(async () => {
    try { await store.close() } finally { rmSync(projectRoot, { recursive: true, force: true }) }
  })
  return { store, reader, manager, directories: testDirectories(projectRoot) }
}

export async function cutChat(fixtureState: ReturnType<typeof laneFixture>, name: string) {
  const { store, reader, manager, directories } = fixtureState
  const sessionId = await manager.createChat({ name, initialState: "active" })
  const session = await manager.read(sessionId)
  if (session?.kind !== "chat") throw new Error("expected chat")
  const tree = await tryOpenConversationTree({ sessionId, conversationId: session.conversationId, store: reader, writer: store })
  if (!tree) throw new Error("missing tree")
  const facts = createSessionFactWriter({ sessionId, writer: store })
  try {
    const asked = await tree.appendMessages([{ kind: "user", content: "unfinished", origin: "human" }])
    if (asked.kind !== "committed") throw asked.cause
    await facts.record({ type: "chat.turn.started", version: 1, actor: "flywheel", payload: { conversationId: session.conversationId } })
  } finally {
    facts.dispose()
    tree.dispose()
  }
  removeOwnerPid(sessionId, directories.stateDir)
  return { sessionId, conversationId: session.conversationId }
}

/** Launches subagent `childSessionId` from the last turn of `parent`'s
 *  conversation. A child that `completes` finished its run after every owner
 *  died; any other child was cut in the middle of its run. */
export async function launchSubagent(fixtureState: ReturnType<typeof laneFixture>, parent: { readonly sessionId: string; readonly conversationId: string }, childSessionId: string, run: "completes" | "is cut" | "reply lost") {
  const { store, manager, directories } = fixtureState
  const toolUseId = `${childSessionId}-call`
  const childRunId = `${childSessionId}-run`
  const conversationId = `${childSessionId}-conversation`
  const toolInput = { persona: "explorer", description: "Review" }
  const evidence = contentEvidence(JSON.stringify(toolInput))
  const parentFacts = createSessionFactWriter({ sessionId: parent.sessionId, writer: store })
  await parentFacts.record({
    type: "tool.input.completed", version: 2, actor: "agent",
    payload: { toolUseId, providerCallId: toolUseId, providerToolName: "subagent", toolName: "subagent", input: toolInput, inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview, executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request" },
  })
  parentFacts.dispose()
  const tree = await tryOpenConversationTree({ ...parent, store: asAsyncEventReadSurface(store), writer: store })
  if (!tree) throw new Error("missing tree")
  try {
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "subagent", input: toolInput }] })
    if (run !== "reply lost") await tree.appendMessage({ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Dispatched." }] })
  } finally { tree.dispose() }
  await manager.publishSubagent({
    id: childSessionId, conversationId, description: "Review", executionCwd: directories.projectRoot,
    launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId }, initialRoles: {},
    runBinding: prepareSessionFactAppend(childSessionId, buildDurableSubagentCreated({
      childSessionId, childRunId, conversationId,
      parentSessionId: parent.sessionId, parentConversationId: parent.conversationId, parentToolCallId: toolUseId,
      modelRequestId: "request", persona: { name: "explorer", kind: "persona" },
      capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
      admittedModuleIds: [], skillsRevision: 1, model: "test/model", tools: [], executionCwd: directories.projectRoot,
      budget: { maxTurns: 4, maxTokens: 1_000 }, parentDepth: 0, description: "Review",
    })),
    assignment: "review",
    promptFact: prepareSessionFactAppend(childSessionId, buildSubagentPrompted({ childRunId, prompt: "review", task: "review", toolNames: [] })),
  })
  if (run !== "is cut") {
    const childFacts = createSessionFactWriter({ sessionId: childSessionId, writer: store })
    const content = run === "reply lost" ? `${"Reviewed. ".repeat(55)}full-tail` : "Reviewed."
    await childFacts.record(buildSubagentCompleted({ childRunId, status: "completed", isError: false, content, durationMs: 1 }))
    childFacts.dispose()
  }
  removeOwnerPid(parent.sessionId, directories.stateDir)
  return { sessionId: childSessionId, conversationId, toolUseId }
}

export function serveRecovery({ store, manager }: ReturnType<typeof laneFixture>, gate: SessionRecoveryGate, recover: Parameters<typeof createProjectStateService>[0]["recover"] = async () => {}) {
  const unexpected = () => { throw new Error("unexpected maintenance") }
  return createProjectStateService({
    reader: store,
    recover,
    owedRecoveries: gate.owed,
    settleRecovery: gate.settle,
    appendWriteItem: (item) => gate.append(item, store.writerLane.appendWriteItem),
    pruneSupersededEvents: unexpected, pruneSupersededKeyedEvents: unexpected,
    eraseDeletedSessionsStep: unexpected, pruneSupersededStep: unexpected, incrementalVacuumStep: unexpected, sweepableContentOpen: unexpected, removeStagedContentStep: unexpected, sharePromptText: { rewrite: unexpected, settle: unexpected },
    sessions: createProjectStateSessionsService(manager),
    async *commandFolds() {},
    historyCorrection: { corrected: async () => "clean" },
    notifySessionChange: () => {},
    onStored: store.onStored,
    notifyStored: () => {},
    close: async () => {},
  })
}
