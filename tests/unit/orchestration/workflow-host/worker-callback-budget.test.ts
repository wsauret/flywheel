import { attemptBrief } from "../../../helpers/attempt-brief"
import { describe, it, expect } from "bun:test"
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { CONVERSATION, handoffCall, handoverWorker, publishStep, readCall, scriptedWorker, STEP, WORKFLOW } from "./_worker-step-fixtures"
import { HandoffCorrectionExhausted } from "../../../../src/orchestration/agent-runtime/handoff-correction-exhausted"
import { HandoffInvalidError } from "../../../../src/workflows/context-bundle/handoff-errors"
import { temporaryDirectories } from "../../../helpers/directories"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createCommandEvidenceSource } from "../../../../src/orchestration/workflow-host/attempt/command-evidence"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"

const temporary = temporaryDirectories()
async function agentStore(dir: string) {
  return (await publishStep(dir)).store
}

describe("a step whose handoff corrections or turn budget run out", () => {
  // PI-AGENT-138: the turn budget asks the step to wrap up and never fails it.
  async function cappedStep(responses: Parameters<typeof scriptedWorker>[2], prefix: string) {
    const dir = temporary(prefix)
    const store = await agentStore(dir)
    const requests: string[] = []
    try {
      const worker = scriptedWorker(dir, handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) }), responses, (request) => { requests.push(JSON.stringify(request?.messages)) }, {}, undefined, 1)
      return { output: await worker(STEP, attemptBrief("work"), undefined, CONVERSATION), requests }
    } finally { store.close() }
  }

  it("completes with the handoff that its exhaustion turn wrote", async () => {
    const step = await cappedStep([readCall("read-1"), handoffCall({ summary: "Reviewed it." })], "step-budget-handoff-")
    expect(step.output).toMatchObject({ output: "completed", handoffContent: { summary: "Reviewed it." } })
  })

  it("reminds a step that stopped at its budget without a handoff, and completes with the handoff that follows", async () => {
    const prose = (): ProviderStreamEvent[] => [{ kind: "text_delta", text: "I am finished.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }]
    const step = await cappedStep([readCall("read-1"), prose, handoffCall({ summary: "Reviewed it." })], "step-budget-reminded-")
    expect(step.output).toMatchObject({ output: "completed", handoffContent: { summary: "Reviewed it." } })
    expect(step.requests).toHaveLength(3)
    expect(step.requests[2]).toContain("your last turn ended without a handoff")
  })

  it("delivers the last handoff that its contract refused when the budget ends before a correction passes", async () => {
    const bash = (): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id: "bash-1", name: "bash", input: { command: "true" } } }, { kind: "done", stopReason: "tool_use" }]
    const step = await cappedStep([readCall("read-1"), bash, handoffCall({}), handoffCall({})], "step-budget-refused-")
    expect(step.output).toMatchObject({ output: "completed", handoffContent: {}, handoffIssues: [expect.objectContaining({ path: "summary" })] })
  })

  it("fails as the step's invalid handoff, not as a request the provider rejected", async () => {
    const dir = temporary("step-handoff-exhausted-")
    const store = await agentStore(dir)
    const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
    const exhausted = new HandoffCorrectionExhausted({ message: "handoff failed 3 consecutive attempts; last error: Handoff rejected" })
    const worker = handoverWorker(dir, () => ({
      send() {},
      abort() {},
      done: Promise.reject(exhausted),
    }), authority)

    const run = worker(STEP, attemptBrief("work"), undefined, CONVERSATION)

    await expect(run).rejects.toBeInstanceOf(HandoffInvalidError)
    await expect(run).rejects.toThrow(`Handoff invalid for attempt ${STEP.id}: ${exhausted.message}`)
    store.close()
  })

  it("delivers the last refused handoff with its problems when the agent handed off at least once", async () => {
    const dir = temporary("step-handoff-delivered-")
    const store = await agentStore(dir)
    const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
    const refused = { payload: { summary: "Studied it.", sources: ["a", "b"] }, issues: [{ path: "sources", message: "Expected a value with a length of at most 1" }] }
    const worker = handoverWorker(dir, (options) => {
      options.runtimeSurfaces?.handoff?.onRejected?.({ payload: { summary: "First try." }, issues: [{ path: "summary", message: "too short" }] })
      options.runtimeSurfaces?.handoff?.onRejected?.(refused)
      return { send() {}, abort() {}, done: Promise.reject(new HandoffCorrectionExhausted({ message: "handoff failed 3 consecutive attempts" })) }
    }, authority)

    const output = await worker(STEP, attemptBrief("work"), undefined, CONVERSATION)

    expect(output).toMatchObject({ output: "completed", handoffContent: refused.payload, handoffIssues: refused.issues })
    store.close()
  })
})

// ARCH-WORKFLOWS-037, PI-AGENT-144: the production step reads the tool
// results of its own conversation for the quotes of its handoff.
describe("a step whose output quotes its evidence", () => {
  const quoting = resolveWorkflowAgents(loadedWorkflow({
    id: "wf", name: "Workflow",
    phases: [{ phase: "work", brief: "Do the work.", name: "Work", output: { summary: "The work.", fields: { evidence: { type: "list", max: 1, of: { type: "quote" } } } } }],
  }))

  async function quotedStep(prefix: string, quote: string) {
    const dir = temporary(prefix)
    const store = await agentStore(dir)
    const file = join(dir, "limit.ts")
    writeFileSync(file, "export const limit = 1024;\n")
    const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
    const read = (): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id: "read-limit", name: "read", input: { file_path: file } } }, { kind: "done", stopReason: "tool_use" }]
    const commandEvidenceSource = createCommandEvidenceSource({ workflowId: WORKFLOW, projectRoot: dir, projectionReader: authority.projectionReader, awaitDurableFacts: async () => {} })
    try {
      const worker = scriptedWorker(dir, authority, [read, handoffCall({ summary: "Found it.", evidence: [quote] })], undefined, { commandEvidenceSource, resolvedAgents: quoting })
      return await worker(STEP, attemptBrief("work"), undefined, CONVERSATION)
    } finally { store.close() }
  }

  it("verifies a quote that its read printed, with that read's call", async () => {
    expect(await quotedStep("step-quote-verified-", "export const limit = 1024;")).toMatchObject({
      output: "completed",
      handoffContent: { evidence: [{ quote: "export const limit = 1024;", verified: true, toolUseId: "read-limit", toolName: "read" }] },
    })
  })

  it("delivers a quote that no tool result holds, after its corrections ran out, marked unverified with its issue", async () => {
    const reason = "occurs in no completed tool result of the submitting agent's own conversation"
    expect(await quotedStep("step-quote-unverified-", "export const limit = 2048;")).toMatchObject({
      output: "completed",
      handoffContent: { evidence: [{ quote: "export const limit = 2048;", verified: false, reason }] },
      handoffIssues: [expect.objectContaining({ path: "evidence.0", message: `quote ${reason}` })],
    })
  })
})

