import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types"
import { bridgeExternalPromise } from "../../../../../src/orchestration/agent-runtime/external-promise-bridge"

/** The production launch shape: the dispatch owns its external Promise, so the
 *  owner's close awaits that Promise and not merely the fiber that started it. */
function dispatch<A>(start: (signal: AbortSignal) => Promise<A>): (signal: AbortSignal) => Effect.Effect<A> {
  return (ownerSignal) => bridgeExternalPromise<A>((stopSignal) => start(anyOf(ownerSignal, stopSignal))).owned
}

function anyOf(first: AbortSignal, second: AbortSignal): AbortSignal {
  const controller = new AbortController()
  const forward = (): void => { controller.abort() }
  if (first.aborted || second.aborted) forward()
  first.addEventListener("abort", forward, { once: true })
  second.addEventListener("abort", forward, { once: true })
  return controller.signal
}

function trackedOwner(kind: "chat" | "workflow" = "chat") {
  const notifications: string[] = []
  const owner = createBackgroundExecutionOwner(kind === "chat"
    ? createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notifications.push(text) } })
    : createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: (text) => { notifications.push(text) } }))
  return { owner, notifications }
}

describe("BackgroundExecutionOwner", () => {
  it("aborts before killing work once and keeps both close calls pending until settlement", async () => {
    const { owner, notifications } = trackedOwner()
    const killed = Promise.withResolvers<void>()
    const observed: boolean[] = []
    const task = Promise.withResolvers<BackgroundWorkResult>()
    owner.tasks.track({
      done: task.promise,
      meta: { id: "task-1", type: "subagent", description: "dispatched work" },
      kill: { run: () => { observed.push(owner.signal.aborted); killed.resolve() } },
    })

    const first = owner.close()
    const second = owner.close()
    expect(second).toBe(first)
    let closed = false
    const closing = first.then(() => { closed = true })
    await killed.promise
    expect(observed).toEqual([true])
    expect(closed).toBe(false)

    task.resolve({ status: "failed", content: "terminated" })
    await closing
    await owner.close()
    expect(observed).toEqual([true])
    expect(notifications).toEqual([])
  })

  it("drains settles in order after the registry even when one rejects", async () => {
    const { owner, notifications } = trackedOwner()
    const order: string[] = []
    const task = Promise.withResolvers<BackgroundWorkResult>()
    owner.tasks.track({
      done: task.promise.then((result) => { order.push("registry"); return result }),
      meta: { id: "task-1", type: "subagent", description: "dispatched work" },
    })
    owner.addSettle(async () => { order.push("first settle"); throw new Error("review fork failed") })
    owner.addSettle(async () => { order.push("second settle") })

    const closing = owner.close()
    task.resolve({ status: "completed", content: "done" })
    await closing

    expect(order).toEqual(["registry", "first settle", "second settle"])
    expect(notifications).toEqual([])
    expect(() => owner.addSettle(async () => {})).toThrow("background execution owner is closed")
  })

  it("awaits a dispatch still queued behind the admission gate and stops admitting once closed", async () => {
    const { owner } = trackedOwner()
    const gate = Promise.withResolvers<void>()
    let executed = false

    const dispatched = owner.run(dispatch(async (signal) => {
      // Stands in for the admission gate (ARCH-TOOLS-004): the dispatch is admitted but
      // has not started any external work yet.
      await gate.promise
      if (signal.aborted) return "refused"
      executed = true
      return "executed"
    }))
    expect(dispatched).not.toBeNull()

    let closed = false
    const closing = owner.close().then(() => { closed = true })
    await Bun.sleep(1)
    expect(closed).toBe(false)

    gate.resolve()
    await closing

    expect(closed).toBe(true)
    expect(executed).toBe(false)

    // A closed owner drains nothing more, so it admits nothing more either.
    expect(owner.run(() => Effect.succeed("late"))).toBeNull()
  })

  it("terminates a subagent task a queued dispatch registers on its way out of the closing gate", async () => {
    const { owner, notifications } = trackedOwner()
    const gate = Promise.withResolvers<void>()
    const task = Promise.withResolvers<BackgroundWorkResult>()
    let killed = false
    let taskSettled = false
    void task.promise.then(() => { taskSettled = true })

    // The real launch shape of a subagent or workflow dispatch: it clears the
    // admission gate first and only then registers the long-running task. A
    // close that snapshots the registry before draining this dispatch would
    // leave that task running with nothing left to own it.
    const dispatched = owner.run(dispatch(async () => {
      await gate.promise
      owner.tasks.track({
        done: task.promise,
        meta: { id: "task-late", type: "subagent", description: "deferred launch", toolUseId: "toolu_late" },
        // Terminating this task is not instant, so a close that stops awaiting
        // the registry before draining its dispatches would resolve too early.
        kill: { run: () => { killed = true; void Bun.sleep(2).then(() => { task.resolve({ status: "failed", content: "terminated" }) }) } },
      })
      return "dispatched"
    }))
    expect(dispatched).not.toBeNull()

    let closed = false
    const closing = owner.close().then(() => { closed = true })
    await Bun.sleep(1)
    expect(closed).toBe(false)

    gate.resolve()
    await closing

    expect(closed).toBe(true)
    expect(killed).toBe(true)
    expect(taskSettled).toBe(true)
    expect(owner.tasks.activeTaskCount()).toBe(0)
    expect(notifications).toEqual([])
  })

  it("detaches a workflow task whose deferred launch lands during the close", async () => {
    const { owner, notifications } = trackedOwner("workflow")
    const gate = Promise.withResolvers<void>()
    const task = Promise.withResolvers<BackgroundWorkResult>()
    let killed = false
    let taskSettled = false
    void task.promise.then(() => { taskSettled = true })

    const dispatched = owner.run(dispatch(async () => {
      await gate.promise
      owner.tasks.track({
        done: task.promise,
        meta: { id: "workflow-late", type: "workflow", description: "deferred workflow launch", toolUseId: "toolu_wf" },
        hostClose: "detach",
        kill: { run: () => { killed = true; task.resolve({ status: "failed", content: "terminated" }) } },
      })
      return "dispatched"
    }))
    expect(dispatched).not.toBeNull()

    const closing = owner.close()
    await Bun.sleep(1)
    gate.resolve()
    await closing

    expect(killed).toBe(false)
    expect(taskSettled).toBe(false)
    expect(owner.tasks.activeTaskCount()).toBe(0)
    expect(notifications).toEqual([])
    task.resolve({ status: "completed", content: "done" })
  })

  it("terminates a task registered after close began, because nothing owns it any more", async () => {
    const { owner, notifications } = trackedOwner()
    await owner.close()

    const task = Promise.withResolvers<BackgroundWorkResult>()
    let killed = false
    owner.tasks.track({
      done: task.promise,
      meta: { id: "task-post-close", type: "subagent", description: "late registration" },
      kill: { run: () => { killed = true; task.resolve({ status: "failed", content: "terminated" }) } },
    })
    await task.promise
    await Bun.sleep(1)

    expect(killed).toBe(true)
    expect(owner.tasks.activeTaskCount()).toBe(0)
    expect(notifications).toEqual([])
  })
})
