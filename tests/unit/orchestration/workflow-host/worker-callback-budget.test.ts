import { attemptBrief } from "../../../helpers/attempt-brief"
import { describe, it, expect } from "bun:test"
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { CONVERSATION, handoffCall, handoverWorker, publishStep, readCall, scriptedWorker, STEP } from "./_worker-step-fixtures"
import { HandoffCorrectionExhausted } from "../../../../src/orchestration/agent-runtime/handoff-correction-exhausted"
import { HandoffInvalidError } from "../../../../src/workflows/context-bundle/handoff-errors"
import { temporaryDirectories } from "../../../helpers/directories"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types"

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

