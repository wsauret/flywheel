import { describe, expect, it } from "bun:test"
import { replayWorkflowControl } from "../../../../../src/workflows/vm/recovery/fact-fold.js"
import type { AttemptRunOutcome } from "../../../../../src/workflows/vm/host/attempt-runner.js"
import type { WorkflowVmHostDeps } from "../../../../../src/workflows/vm/host/host-types.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"
import { createMemoryStore, initialFacts, testHost, waitFor } from "../host-test-support.js"

type AttemptInput = Parameters<WorkflowVmHostDeps["attemptRunner"]["run"]>[0]
type Answer = "success" | "fatal" | "handoff"

const record = (id: string) => ({ agent: id, brief: `Do the ${id} work.`, name: id, writes: [] })
/** Four agents of which two run at a time, so the end of one admits the next. */
const held = loadedWorkflow({
  id: "held", name: "Held", guardrails: { max_parallel: 2 },
  phases: [{ phase: "build", agents: [{ ...record("a"), retry: { max: 2 } }, record("b"), record("c"), record("d")] }],
})

/** A host whose agents end only when the test answers them, and whose starts `hold` keeps back. */
function heldHost(hold = false, overrides: Partial<WorkflowVmHostDeps> = {}) {
  const store = createMemoryStore(initialFacts(held))
  const running = new Map<string, (answer: Answer) => void>()
  const ran: string[] = []
  const state = { hold, waits: 0 }
  let conversations = 0
  const host = testHost(store, {
    workflow: held,
    conversationId: () => `conversation-${++conversations}`,
    admissionHeld: () => state.hold,
    onAdmissionHeld: () => { state.waits += 1 },
    attemptRunner: {
      run: async (input: AttemptInput, active): Promise<AttemptRunOutcome> => {
        const answered = Promise.withResolvers<Answer>()
        running.set(input.definitionId, answered.resolve)
        ran.push(input.definitionId)
        const stopped = Promise.withResolvers<never>()
        active.signal.addEventListener("abort", () => { stopped.reject(new Error("stopped")) }, { once: true })
        const answer = await Promise.race([answered.promise, stopped.promise])
        running.delete(input.definitionId)
        const attempt = { attemptId: input.attemptId, conversationId: active.conversationId }
        return answer === "success"
          ? { kind: "success", ...attempt, handoff: { summary: input.definitionId }, reassessment: null }
          : answer === "fatal" ? { kind: "fatal", ...attempt, reason: "disk is full" }
            : { kind: "handoff", ...attempt, reason: "no summary" }
      },
    },
    ...overrides,
  })
  const control = () => replayWorkflowControl(store.events)
  const ended = (id: string) => waitFor(() => control().attempts.some((attempt) => attempt.definitionId === id && (attempt.state._tag === "completed" || attempt.state._tag === "failed")))
  const release = () => { state.hold = false; host.admissionChanged() }
  return { host, store, running, ran, state, control, ended, release, answer: (id: string, answer: Answer = "success") => running.get(id)?.(answer) }
}

/** Lets the host take every step it can take without a further answer. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve) })
}

describe("a host whose starts are held", () => {
  it("starts no further agent, stays open when each running agent ended, and runs every held agent once after the release", async () => {
    const run = heldHost()
    const result = run.host.run()
    await waitFor(() => run.running.size === 2)
    run.state.hold = true
    run.host.admissionChanged()
    run.answer("a")
    run.answer("b")
    await run.ended("b")
    await settled()
    expect(run.ran).toEqual(["a", "b"])
    expect(run.host.hasRunnableWork()).toBe(false)
    expect(run.state.waits).toBeGreaterThan(0)

    run.release()
    await waitFor(() => run.running.size === 2)
    run.answer("c")
    run.answer("d")
    expect((await result).kind).toBe("completed")
    expect(run.ran).toEqual(["a", "b", "c", "d"])
  })

  it("asks again after the pre-attempt policy, so a hold that lands meanwhile starts nothing", async () => {
    const policy = Promise.withResolvers<null>()
    const run = heldHost(false, { preAttemptPolicy: () => policy.promise })
    const result = run.host.run()
    await settled()
    run.state.hold = true
    policy.resolve(null)
    await settled()
    expect(run.ran).toEqual([])
    expect(run.control().attempts.every(({ state }) => state._tag === "pending")).toBe(true)
    expect(await run.host.abort("stopped")).toBe(true)
    expect((await result).kind).toBe("paused")
  })

  it("ends its wait on a dispose", async () => {
    const run = heldHost(true)
    const result = run.host.run()
    await settled()
    expect(run.ran).toEqual([])
    expect((await run.host.dispose()).kind).toBe("disposed")
    expect((await result).kind).toBe("failed")
  })

  it("retries the handoff of an agent that ran before, because that agent already started", async () => {
    const run = heldHost()
    void run.host.run()
    await waitFor(() => run.running.size === 2)
    run.state.hold = true
    run.host.admissionChanged()
    run.answer("a", "handoff")
    await waitFor(() => run.ran.length === 3)
    expect(run.ran).toEqual(["a", "b", "a"])
    await run.host.dispose()
  })

  it("reopens a failed agent while the hold keeps every other start, and starts none of them", async () => {
    const run = heldHost()
    const result = run.host.run()
    await waitFor(() => run.running.size === 2)
    run.state.hold = true
    run.host.admissionChanged()
    run.answer("a", "fatal")
    await run.ended("a")
    run.answer("b")
    await run.ended("b")
    await settled()
    expect(run.control().status).toBe("ready")
    expect(await run.host.resumeFailedAgents()).toBe(true)
    await waitFor(() => run.running.has("a"))
    run.answer("a")
    await waitFor(() => run.control().attempts.some(({ definitionId, state }) => definitionId === "a" && state._tag === "completed"))
    await settled()
    expect(run.ran).toEqual(["a", "b", "a"])
    expect(run.host.hasRunnableWork()).toBe(false)

    run.release()
    await waitFor(() => run.running.size === 2)
    run.answer("c")
    run.answer("d")
    expect((await result).kind).toBe("completed")
  })

  it("reopens a failed agent for a Resume that ends the hold after every running agent ended", async () => {
    const run = heldHost()
    const result = run.host.run()
    await waitFor(() => run.running.size === 2)
    run.state.hold = true
    run.host.admissionChanged()
    run.answer("a", "fatal")
    await run.ended("a")
    run.answer("b")
    await run.ended("b")
    await settled()
    run.release()
    expect(await run.host.resumeFailedAgents()).toBe(true)
    await waitFor(() => run.running.size === 2)
    run.answer("c")
    run.answer("d")
    await waitFor(() => run.running.has("a"))
    run.answer("a")
    expect((await result).kind).toBe("completed")
    expect(run.ran).toEqual(["a", "b", "c", "d", "a"])
  })

  it("records the turn budget of a handed-back agent while a start is held", async () => {
    const run = heldHost()
    void run.host.run()
    await waitFor(() => run.running.size === 2)
    run.state.hold = true
    run.host.admissionChanged()
    run.answer("b")
    await run.ended("b")
    const attempt = run.control().attempts.find(({ definitionId }) => definitionId === "a")
    if (attempt === undefined) throw new Error("Agent a has no attempt")
    run.host.replaceTurnBudget([attempt.id], "none")
    await waitFor(() => run.control().attempts.some(({ id, turnBudget }) => id === attempt.id && turnBudget === "none"))
    expect(run.ran).toEqual(["a", "b"])
    await run.host.dispose()
  })
})
