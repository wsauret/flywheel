import { renderWorkflowRequestSection } from "../../../../src/workflows/context-bundle/workflow-request.js"
import { INLINE_SECTIONS } from "../../../../src/workflows/context-bundle/context-files.js"
import { describe, it, expect } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import type { CapabilityCheck } from "../../../../src/infra/definitions/capability-text"
import type { AgentOptions, AgentPurpose, RunnableAgentOptions } from "../../../../src/orchestration/agent-runtime/types"
import type { LLMClientFactory } from "../../../../src/orchestration/agent-runtime/request/model-runtime-capture"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types"
import { planCapabilitiesOfRun } from "../../../../src/orchestration/agent-runtime/loop/turn/preparation/request-preparation"
import { openRequestInputs } from "../../../../src/orchestration/agent-runtime/request/request-inputs"
import { resolveRuntimeConversation } from "../../../../src/orchestration/agent-runtime/request/runtime-conversation"
import { toolRegistryFromComposition } from "../../../../src/orchestration/agent-runtime/tools/dispatch/tool-registry"
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import type { createWorkerCallback } from "../../../../src/orchestration/workflow-host/execution/agent-callback"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution"
import { noAccountRequests } from "../../../helpers/account-requests.js"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import { briefEntryId } from "../../../../src/orchestration/session/conversation/tree/brief-entry"
import { attemptBrief, planEveryCapability } from "../../../helpers/attempt-brief"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { repoDefinitions } from "../../../helpers/project-definitions"
import { testRuntimeConfigCapture } from "../../../helpers/request-tool-surface"
import { workflowAgentInputs } from "../../../helpers/workflow-agent-inputs"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures"
import { asModelClient } from "../agent-runtime/_model-client"
import { CONVERSATION, handoverWorker, publishStep, STEP, WORKFLOW } from "./_worker-step-fixtures"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { join } from "node:path"
import { sessionScratchDir } from "../../../../src/infra/platform/files/paths"
import type { ContextFilesLocation } from "../../../../src/workflows/context-bundle/context-files"

const temporary = temporaryDirectories()

describe("a step's opening turn", () => {
  const definitions = repoDefinitions()
  const client: LLMClientFactory = async () => asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000, outputLimit: 8_000,
    supportsReasoning: false, priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> { yield { kind: "done", stopReason: "end_turn" } },
  })
  /** The run's options as the agent factory completes them (`hostedOptions`), with the authorities that plan its requests. */
  const runSource = (options: AgentOptions) => {
    const runnable: RunnableAgentOptions = {
      ...options, runtimeSurfaces: { accountRequests: noAccountRequests, ...options.runtimeSurfaces }, moduleSelection: options.moduleSelection ?? composeFirstPartyModules,
      captureRuntimeConfig: testRuntimeConfigCapture, awaitModelAccessSettled: async () => {},
    }
    return { options: runnable, definitions, captureModelRuntime: async () => ({ generation: client, createLLMClient: client }), createRunner: () => { throw new Error("no child runs here") } }
  }

  /** Runs one step of `persona` whose opening renders from `planCapabilities`, and returns the check that its brief
   *  received, the tools that its agent's first request may call, and its committed conversation. */
  async function openStep(persona: string, planCapabilities: Parameters<typeof createWorkerCallback>[0]["planCapabilities"]) {
    const dir = temporary("step-opening-check-")
    const { store, sessionId } = await publishStep(dir)
    const scope = Scope.makeUnsafe("sequential")
    try {
      const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
      const resolved = resolveWorkflowAgents(loadedWorkflow({
        id: "wf", name: "Workflow", phases: [{ phase: "work", persona, brief: "Do the work.", name: "Work" }],
      }))
      let agentOptions: AgentOptions | undefined
      let opening: CapabilityCheck | undefined
      let scratch: ContextFilesLocation | undefined
      const worker = handoverWorker(dir, (options) => {
        agentOptions = options
        return { send() {}, abort() {}, done: Promise.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "completed" } }) }
      }, authority, undefined, workflowAgentInputs(authority.projectionReader, WORKFLOW), resolved, definitions.personas(), undefined, WORKFLOW, { planCapabilities })
      await worker(STEP, async (has, agentScratch) => { opening = has; scratch = agentScratch; return { userPrompt: "Do the work.", task: "" } }, undefined, CONVERSATION)
      if (!agentOptions || !opening || !scratch) throw new Error("the step built no agent")
      const run = runSource(agentOptions)
      const opened = await openRequestInputs({
        ...run, personas: run.options.agentRegistry ?? new Map(), providerSessionLifetime: { providerSessionKey: "step", scope },
        conversation: resolveRuntimeConversation(run.options.conversation, { providerSessionKey: "step", artifactScopeId: "step", retrievalSessionId: "step" }),
      }, { kind: "prestart", signal: new AbortController().signal })
      const usable = (await (await opened.build()).request.tools.resolve()).usableToolNames
      const tree = await tryOpenConversationTree({ conversationId: CONVERSATION, sessionId, store: authority.projectionReader, writer: authority.writer })
      if (!tree) throw new Error("Missing worker conversation")
      const committed = JSON.stringify(await tree.getState())
      tree.dispose()
      // The files of the brief sit in the agent's own scratch.
      return { check: opening, usable, committed, scratch: join(scratch.baseDir, ...scratch.relativeDir.split("/")), agentScratch: agentOptions.sessionDir === undefined ? undefined : sessionScratchDir(agentOptions.sessionDir) }
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void))
      store.close()
    }
  }
  const realPlanner = (options: AgentOptions) => planCapabilitiesOfRun(runSource(options))
  const terms = [...new Set([...toolRegistryFromComposition(composeFirstPartyModules()).values()].map((registration) => registration.tool))]

  it.each(["implementer", "explorer"])("renders a %s step's persona instructions for the tools its first request may call, with no workflow starter and no web backend", async (persona) => {
    const { check, usable, committed, scratch, agentScratch } = await openStep(persona, realPlanner)
    expect(scratch).toStartWith(join(agentScratch!, "context", `${STEP.id}-`))
    for (const term of terms) expect(check(term), term).toBe(usable.has(term))
    expect([check("workflow"), check("web"), check("bash")]).toEqual([false, false, true])
    // The explorer's web line and the implementer's Git rule follow that check, not the persona's declared tools.
    expect(committed.includes("Use web only for data that your other tools cannot provide")).toBe(false)
    expect(committed.includes("## Git Discipline")).toBe(persona === "implementer")
    if (persona === "explorer") expect((await openStep(persona, planEveryCapability)).committed).toContain("Use web only for data that your other tools cannot provide")
  })
})

describe("what a step holds for the agents that it launches", () => {
  // A message that the step read live is an addendum of its request too, under the id of its entry (PI-AGENT-187).
  it("holds the workflow's intent and what the person said in its request, without a message that its own conversation holds", async () => {
    const dir = temporary("step-launch-inheritance-")
    const { store, sessionId } = await publishStep(dir)
    const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
    const conversation = createConversationTreeWriterController({ conversationId: CONVERSATION, sessionId, ...projectFolders(dir), store: authority.reader, projectionReader: authority.projectionReader, writer: authority.writer })
    const addressedTo = [{ _tag: "workflow" }] as const
    const original = renderWorkflowRequestSection({
      original: "Earlier",
      addenda: [{ key: "old", source: { kind: "person" }, text: "Prior", addressedTo }],
    }, INLINE_SECTIONS)
    const opening = {
      original, inheritedIntent: "Keep the intent.", personWords: "Fix login.",
      addenda: [
        { key: "relayed", source: { kind: "parent", name: "Chat" }, text: "Agent text.", personWords: "Use the new API.", addressedTo },
        { key: "typed", source: { kind: "person" }, text: "Mobile only.", addressedTo },
      ],
    } as const
    await conversation.commitSystemTurn(renderWorkflowRequestSection(opening, INLINE_SECTIONS), briefEntryId(STEP.id))
    await conversation.commitUserTurn("Skip the docs.", "live")
    await conversation.dispose()
    const purposes: AgentPurpose[] = []
    try {
      const worker = handoverWorker(dir, (options) => {
        purposes.push(options.purpose)
        return { send() {}, abort() {}, done: Promise.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "completed" } }) }
      }, authority)
      await worker(STEP, attemptBrief("work"), undefined, CONVERSATION, undefined, {
        ...opening,
        addenda: [
          ...opening.addenda,
          { key: "later", source: { kind: "person" }, text: "Not in this brief.", addressedTo },
          { key: "live", source: { kind: "person" }, text: "Skip the docs.", addressedTo },
          { key: "wordless", source: { kind: "parent", name: "Chat" }, text: "Agent text.", addressedTo },
        ],
      })
      expect(purposes).toEqual([expect.objectContaining({ kind: "workflow-agent", inheritedIntent: "Keep the intent.", briefedPersonWords: "Fix login.\n\nUse the new API.\n\nMobile only." })])
    } finally {
      store.close()
    }
  })
})
