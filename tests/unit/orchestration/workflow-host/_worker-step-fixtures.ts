import { createEmit, EventBus, type EmitFn } from "../../../../src/infra/substrate/events/event-bus"
import type { AgentDefinition } from "../../../../src/infra/definitions/agent-definition"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import type { CommandHandoverAuthority } from "../../../../src/orchestration/agent-runtime/background-execution/command-handover"
import type { ActiveBackgroundCommandDescriptor } from "../../../../src/orchestration/session/control/background-work/background-work"
import type { AgentFactory } from "../../../../src/orchestration/agent-runtime/types"
import type { ResolvedRoles } from "../../../../src/orchestration/config/roles"
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { createWorkerCallback } from "../../../../src/orchestration/workflow-host/execution/agent-callback"
import { resolveWorkflowAgents, type ResolvedAgent } from "../../../../src/workflows/definitions/agent-resolution"
import type { AttemptRow } from "../../../../src/workflows/view/types"
import { planEveryCapability } from "../../../helpers/attempt-brief"
import { testAuthContext } from "../../../helpers/auth-context"
import { testDirectories, projectFolders } from "../../../helpers/directories"
import { fixedAvailability, repoDefinitions } from "../../../helpers/project-definitions"
import { workflowAgentInputs } from "../../../helpers/workflow-agent-inputs"
import { publishWorkerAttempt } from "./_workflow-host-fixtures"
import { makeWorkflowDeps } from "./_workflow-controller-fixtures"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { newTestRunner } from "../../../helpers/agent-runner"
import { refusingLauncher } from "../../../helpers/launcher-fake"
import { asModelClient } from "../agent-runtime/_model-client"
import type { ProviderStreamEvent, StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

export const WORKFLOW = "workflow-1"
export const CONVERSATION = "agent-step-1"
export const STEP: AttemptRow = { id: "step-1", definitionId: "work", workflowDefinitionId: "wf", name: "Work", briefId: "work", status: "running", writes: [], resumeRevertCount: 0 }

/** A project store in `dir` whose workflow has admitted `STEP` in `CONVERSATION`, with the step's session. */
export async function publishStep(dir: string) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)))
  const published = await publishWorkerAttempt({ projectRoot: dir, reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), workflowId: WORKFLOW, attemptId: STEP.id, conversationId: CONVERSATION })
  return { store, sessionId: published.member.sessionId, manager: published.manager, workflow: published.workflow }
}

/** A member worker built with the executor's command handover. */
export function handoverWorker(dir: string, createAgent: AgentFactory, commandHandover: CommandHandoverAuthority, emit: EmitFn = createEmit(new EventBus()), inputs = workflowAgentInputs(commandHandover.projectionReader, WORKFLOW), resolvedAgents: ReadonlyMap<string, ResolvedAgent> = resolveWorkflowAgents(loadedWorkflow({
  id: "wf", name: "Workflow", phases: [{ phase: "work", brief: "Do the work.", name: "Work" }],
})), personas: ReadonlyMap<string, AgentDefinition> = new Map(), onBackgroundCommandsChanged?: (commands: readonly ActiveBackgroundCommandDescriptor[]) => void, workflowId = WORKFLOW, overrides: Partial<Pick<Parameters<typeof createWorkerCallback>[0], "agentInputs" | "moduleSelection" | "headless" | "attachChildProjection" | "planCapabilities" | "capabilityAccess" | "commandEvidenceSource" | "resolvedAgents">> = {}) {
  const { accountHome, userDataRoot } = testDirectories(dir)
  const manager = createSessionManager({ ...projectFolders(dir), executionCwd: dir, projectionReader: commandHandover.projectionReader, writer: commandHandover.writer })
  return createWorkerCallback({
    ...makeWorkflowDeps(),
    createAgent,
    createLLMClient: () => { throw new Error("no step here creates a client of its own") },
    captureProviderConnection: makeWorkflowDeps().captureProviderConnection,
    auth: testAuthContext(),
    proactiveCompactionThreshold: () => 270_000,
    resolveRoles: async (): Promise<ResolvedRoles> => new Map([["workflow-agent", { roleId: "workflow-agent", model: "test-model", effort: "high" }]]),
    emit,
    sessionId: workflowId,
    ...projectFolders(dir),
    userDataRoot,
    accountHome,
    executionCwd: dir,
    moduleSelection: composeFirstPartyModules(),
    agentInputs: inputs.agentInputs,
    updateLifecycleState: (id, state) => manager.updateLifecycleState(id, state),
    sessionEventWriter: createSessionFactWriter({ sessionId: workflowId, writer: commandHandover.writer }),
    attachChildProjection: async input => ({
      onEvent: event => emit(event.type, { sessionId: input.sessionId, data: event.data }),
      applyProjectionEvent() {}, lifecycle: {}, queueUserMessage() {}, updateMetrics() {}, updateBackgroundCommands: commands => onBackgroundCommandsChanged?.(commands), updateForegroundBash() {}, updateOperations() {}, dispose: async () => {},
    }),
    skills: repoDefinitions().skills(),
    availability: () => fixedAvailability({ personas }),
    planCapabilities: planEveryCapability,
    eventStore: commandHandover.reader,
    projectionReader: commandHandover.projectionReader,
    eventWriter: commandHandover.writer,
    commandHandover,
    resolvedAgents,
    ...overrides,
  }).worker
}

/** A worker whose real runner serves the scripted responses in order, one per model request, under a turn budget of `maxLLMCalls`. */
export function scriptedWorker(dir: string, authority: CommandHandoverAuthority, responses: readonly ((request: StreamOptions) => Iterable<ProviderStreamEvent> | AsyncIterable<ProviderStreamEvent>)[], onRequest: (request?: StreamOptions) => void = () => {}, overrides: Parameters<typeof handoverWorker>[9] = {}, emit?: EmitFn, maxLLMCalls?: number) {
  let request = 0
  return handoverWorker(dir, (options) => newTestRunner({ ...options, ...(maxLLMCalls === undefined ? {} : { maxLLMCalls }), runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, async () => asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(streamOptions) {
      onRequest(streamOptions)
      const respond = responses[Math.min(request, responses.length - 1)]!
      request += 1
      yield* respond(streamOptions)
    },
  })), authority, emit, undefined, undefined, undefined, undefined, undefined, overrides)
}

// A response that streams until its request is aborted.
export async function* streamsUntilCut({ signal }: StreamOptions): AsyncGenerator<ProviderStreamEvent> {
  yield { kind: "text_delta", text: "working", blockKey: "text" }
  await new Promise<void>((resolve) => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }) })
}
export const readCall = (id: string) => (): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id, name: "read", input: { file_path: "missing.txt" } } }, { kind: "done", stopReason: "tool_use" }]
export const handoffCall = (input: { [key: string]: unknown } = { summary: "done" }) => (): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id: "handoff-1", name: "handoff", input } }, { kind: "done", stopReason: "tool_use" }]
