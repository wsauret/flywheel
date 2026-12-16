import { describe, expect, it } from "bun:test"
import {
  createMemoryStore,
  initialFacts,
  quietHostDeps,
  testHost,
  waitFor,
  workflow,
} from "../host-test-support.js"
import { WorkflowHostLifecycleError } from "../../../../../src/workflows/vm/host/host-types.js"
import { parseWorkflowControlFact } from "../../../../../src/workflows/control-facts/family.js"
import type { StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"

/** The machine event type of each committed control proposal, in commit order. */
function committedEventTypes(events: readonly StoredFact[]): string[] {
  return events.flatMap(({ type, version, actor, payload }) => {
    if (type !== "workflow.control.committed") return []
    const fact = parseWorkflowControlFact({ type, version, actor, payload })
    return fact.type === "workflow.control.committed" ? [fact.payload.event.type] : []
  })
}

describe("workflow VM host lifecycle and preflight", () => {
  it("commits one abort, settles the worker and resumes in its original conversation", async () => {
    const store = createMemoryStore(initialFacts())
    const order: string[] = []
    let started = false
    const host = testHost(store, {
      attemptRunner: {
        run: async (_input, { signal }) => {
          started = true
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
          }).finally(() => { order.push("worker-finally") })
          throw new Error("unreachable")
        },
      },
    })

    const running = host.run()
    await waitFor(() => started)
    const aborting = host.abort("Operator abort")
    await Promise.resolve()
    expect(await host.abort("duplicate")).toBe(false)
    expect(await aborting).toBe(true)
    const result = await running

    expect(result).toMatchObject({ kind: "paused", reason: "Operator abort" })
    expect(order).toEqual(["worker-finally"])
    const types = store.events.map(({ type }) => type)
    expect(types.filter((type) => type === "workflow.aborted")).toHaveLength(1)
    expect(types).not.toContain("attempt.reverted")
    expect(result.view?.status).toBe("paused")
    expect(result.view?.attempts.map(({ status }) => status)).toEqual(["pending"])
    const committedEvents = committedEventTypes(store.events)
    expect(committedEvents).toEqual(["START", "ATTEMPT_STARTED", "ABORT"])

    const resumed = testHost(store, {
      startMode: "operator_resume",
      conversationId: () => "unexpected-new-conversation",
      attemptRunner: {
        run: async (input, active) => {
          expect(active.conversationId).toBe("conversation-1")
          return {
            kind: "success", attemptId: input.attemptId, conversationId: active.conversationId,
            handoff: { summary: "resumed" }, reassessment: null,
          }
        },
      },
    })
    expect((await resumed.run()).kind).toBe("completed")
  })

  it("commits an accepted abort before host disposal starts finalizers", async () => {
    const store = createMemoryStore(initialFacts())
    const order: string[] = []
    let started = false
    const host = testHost(store, {
      attemptRunner: {
        run: async (_input, { signal }) => {
          started = true
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
          })
          throw new Error("unreachable")
        },
      },
      lifecycle: { ...quietHostDeps(store).lifecycle, settleBackground: () => { order.push("dispose") } },
      emit: (event) => {
        if (event.type === "workflow.run.paused") order.push("abort-published")
      },
    })

    const running = host.run()
    await waitFor(() => started)
    const aborting = host.abort("Operator close")
    const disposing = host.dispose()
    expect(await aborting).toBe(true)
    expect((await running).kind).toBe("paused")
    expect(await disposing).toEqual({ kind: "disposed" })
    expect(order).toEqual(["abort-published", "dispose"])
    expect(store.events.map(({ type }) => type)).toContain("workflow.aborted")
  })

  it("preserves runtime publication operation through abort", async () => {
    const store = createMemoryStore(initialFacts())
    let started = false
    const host = testHost(store, {
      attemptRunner: {
        run: async (_input, { signal }) => {
          started = true
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
          })
          throw new Error("unreachable")
        },
      },
      emit: (event) => {
        if (event.type === "workflow.run.paused") throw new Error("UI unavailable")
      },
    })

    const running = host.run()
    await waitFor(() => started)
    try {
      await host.abort("Operator abort")
      throw new Error("Abort unexpectedly succeeded")
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowHostLifecycleError)
      expect(error).toMatchObject({ operation: "runtime_event", message: "UI unavailable" })
    }
    expect(await running).toMatchObject({
      kind: "failed",
      failure: { kind: "lifecycle", operation: "runtime_event", message: "UI unavailable" },
    })
  })

  it("rejects definition drift before post-preflight and worker acquisition", async () => {
    const store = createMemoryStore(initialFacts())
    let preflight = 0
    let workers = 0
    const host = testHost(store, {
      workflow: loadedWorkflow({ ...workflow, phases: [...workflow.phases, { phase: "again", runs: "work", writes: [] }] }),
      onPostPreflight: () => { preflight += 1 },
      attemptRunner: { run: async () => { workers += 1; throw new Error("must not run") } },
    })

    const result = await host.run()

    expect(result).toMatchObject({ kind: "failed", failure: { kind: "definition_drift", workflowId: "host-test" } })
    expect(preflight).toBe(0)
    expect(workers).toBe(0)
  })

  it("rejects malformed workflow facts before post-preflight and worker acquisition", async () => {
    const store = createMemoryStore(initialFacts())
    const first = store.events[0]
    if (!first) throw new Error("Malformed fixture has no fact")
    let preflight = 0
    let workers = 0
    const host = testHost(store, {
      onPostPreflight: () => { preflight += 1 },
      attemptRunner: { run: async () => { workers += 1; throw new Error("must not run") } },
    })
    store.events[0] = { ...first, payload: {} }
    const result = await host.run()

    expect(result).toMatchObject({ kind: "failed", failure: { kind: "malformed_state", sessionId: "session" } })
    expect(preflight).toBe(0)
    expect(workers).toBe(0)
  })

  for (const [label, mode, intent] of [["launch", "launch", "START"], ["resume of a paused run", "operator_resume", "RESUME"], ["resume of a crashed run", "operator_resume", "RECOVER"]] as const) {
    it(`${label} invokes its replay intent once across repeated runs`, async () => {
      const store = createMemoryStore(initialFacts())
      if (intent === "RESUME") {
        await testHost(store, {
          preAttemptPolicy: () => "prepare paused fixture",
          attemptRunner: { run: async () => { throw new Error("paused fixture ran") } },
        }).run()
      } else if (intent === "RECOVER") {
        let started = false
        const interrupted = testHost(store, {
          attemptRunner: {
            run: async (_input, { signal }) => {
              started = true
              await new Promise<void>((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
              })
              throw new Error("unreachable")
            },
          },
        })
        const running = interrupted.run()
        await waitFor(() => started)
        await interrupted.dispose()
        await running
      }
      const host = testHost(store, {
        startMode: mode,
        attemptRunner: {
          run: async (input, active) => ({
            kind: "success", attemptId: input.attemptId, conversationId: active.conversationId,
            handoff: { summary: "done" }, reassessment: null,
          }),
        },
      })

      await host.run()
      await host.run()
      const intents = committedEventTypes(store.events)
        .filter((type) => type === intent)
      expect(intents).toEqual([intent])
    })
  }

  it("runs every disposal boundary in order and aggregates finalizer failures", async () => {
    const store = createMemoryStore(initialFacts())
    const order: string[] = []
    const host = testHost(store, {
      lifecycle: {
        settleBackground: () => { order.push("background"); throw new Error("settle failed") },
        drainEventBus: () => { order.push("bus") },
        drainWriter: () => { order.push("writer") },
        disposeProjections: () => { order.push("projections") },
        disposeRemaining: () => { order.push("remaining"); throw new Error("scope failed") },
      },
    })

    const result = await host.dispose()

    expect(order).toEqual(["background", "bus", "writer", "projections", "remaining"])
    expect(result).toMatchObject({
      kind: "failed",
      failure: {
        kind: "lifecycle",
        operation: "dispose",
        failures: ["background settlement: settle failed", "remaining handles: scope failed"],
      },
    })
  })
})
