import { describe, expect, test } from "bun:test"
import { createProjectControlClient } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { ProjectExecutionChannelDetached } from "../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import { fixture, privateExecutor } from "./_project-control-client-fixture.js"
import { runtimeDispatch } from "../../../helpers/runtime-dispatch.js"

/** Where the send's turn stands in the executor the restart starts. */
interface ExecutedTurn {
  turn: "none" | "running" | "interrupted"
}

/** The executor a restart starts: it answers nothing until `restarted`
 *  settles, then takes a send's turn a moment later, and an interrupt cuts
 *  the turn only once it runs. */
function restartedExecutorDispatch(restarted: Promise<void>, executed: ExecutedTurn) {
  return runtimeDispatch({
    "session.send": async (command) => {
      await restarted
      await Bun.sleep(1)
      executed.turn = "running"
      return { ok: true, sessionId: command.sessionId }
    },
    "chat.interrupt": async (command) => {
      await restarted
      if (executed.turn === "running") executed.turn = "interrupted"
      return { ok: true, sessionId: command.sessionId }
    },
  })
}

describe("account project control interrupts", () => {
  test.each([true, false])("workflow Interrupt reaches the resolved attempt while paused (initially paused: %s)", async (initiallyPaused) => {
    const f = fixture()
    const executor = privateExecutor()
    const interrupts: unknown[] = []
    const forwarded: unknown[] = []
    const recovering = Promise.withResolvers<void>()
    const recovered = Promise.withResolvers<void>()
    if (initiallyPaused) f.pauseExecution()
    const client = createProjectControlClient({
      ...f.options,
      state: { ...f.options.state, sessions: {
        ...f.options.state.sessions,
        async interruptOwed(id, attemptIds) {
          interrupts.push({ id, attemptIds })
          return true
        },
      } },
      executor: {
        ...executor.client,
        dispatch: async (command) => {
          forwarded.push(command)
          f.pauseExecution()
          throw new Error("generation ended")
        },
      },
      awaitGenerationRecovery: async () => { recovering.resolve(); await recovered.promise },
      generationRecovered: () => recovered.promise,
      resolveWorkflowInterrupt: async (id, targets) => {
        expect({ id, targets }).toEqual({ id: "flow", targets: ["left"] })
        return { ok: true, attemptIds: ["left-1"] }
      },
    })
    try {
      const command = { type: "workflow.interrupt", workflowId: "flow", targets: ["left"] } as const
      const result = client.dispatch(command)
      await recovering.promise
      expect(f.waitingInterrupts()).toBe(1)
      expect(interrupts).toEqual([])
      recovered.resolve()
      expect(await result).toEqual({ kind: "interrupt", interrupted: true })
      expect(interrupts).toEqual([{ id: "flow", attemptIds: ["left-1"] }])
      expect(forwarded).toEqual(initiallyPaused ? [] : [command])
      expect(f.waitingInterrupts()).toBe(0)
    } finally {
      recovered.resolve()
      await client.close()
      await executor.bus.clear()
    }
  })

  test("chat Interrupt retries a detached channel and reaches the executor that a restart makes ready", async () => {
    const executor = privateExecutor()
    const f = fixture()
    const restart = Promise.withResolvers<void>()
    const waitingForSuccessor = Promise.withResolvers<void>()
    const calls: string[] = []
    const client = createProjectControlClient({
      ...f.options,
      executor: { ...executor.client, dispatch: runtimeDispatch({
        "chat.interrupt": async ({ sessionId }) => {
          calls.push(sessionId)
          if (calls.length === 1) throw new ProjectExecutionChannelDetached(new Error("channel closed"))
          if (calls.length === 2) {
            f.pauseExecution(true)
            throw new Error("generation ended")
          }
          waitingForSuccessor.resolve()
          await restart.promise
          return { ok: true, sessionId }
        },
      }) },
    })
    try {
      const result = client.dispatch({ type: "chat.interrupt", sessionId: "chat" })
      await waitingForSuccessor.promise
      expect(f.waitingInterrupts()).toBe(1)
      expect(f.interruptsAtRest).toEqual([])
      f.resumeExecution()
      restart.resolve()
      expect(await result).toEqual({ ok: true, sessionId: "chat" })
      expect(calls).toEqual(["chat", "chat", "chat"])
      expect(f.waitingInterrupts()).toBe(0)
    } finally {
      restart.resolve()
      await client.close()
      await executor.bus.clear()
    }
  })

  test("a successor that becomes ready during workflow target resolution receives the interrupt", async () => {
    const f = fixture()
    f.pauseExecution()
    const resolving = Promise.withResolvers<void>()
    const targets = Promise.withResolvers<void>()
    const executor = privateExecutor()
    const forwarded: unknown[] = []
    const client = createProjectControlClient({
      ...f.options,
      resolveWorkflowInterrupt: async () => {
        resolving.resolve()
        await targets.promise
        return { ok: true, attemptIds: ["step-1"] }
      },
      executor: { ...executor.client, dispatch: runtimeDispatch({
        "workflow.interrupt": async (command) => {
          forwarded.push(command)
          return { kind: "interrupt", interrupted: true }
        },
      }) },
    })
    try {
      const command = { type: "workflow.interrupt", workflowId: "flow", targets: ["step"] } as const
      const reply = client.dispatch(command)
      await resolving.promise
      f.resumeExecution()
      targets.resolve()
      expect(await reply).toEqual({ kind: "interrupt", interrupted: true })
      expect(forwarded).toEqual([command])
      expect(f.interruptsAtRest).toEqual([])
    } finally {
      targets.resolve()
      await client.close()
      await executor.bus.clear()
    }
  })

  test("a closing project refuses an in-flight interrupt without resending it", async () => {
    const f = fixture()
    const entered = Promise.withResolvers<void>()
    const refused = Promise.withResolvers<void>()
    const executor = privateExecutor()
    let closing = false
    let calls = 0
    const client = createProjectControlClient({
      ...f.options,
      executionClosing: () => closing,
      executor: { ...executor.client, dispatch: runtimeDispatch({
        "chat.interrupt": async () => {
          calls += 1
          // Bound the probe if dispatch retries while ownership is unchanged.
          if (calls > 1) f.resumeExecution()
          entered.resolve()
          await refused.promise
          throw new Error("This project is closing.")
        },
      }) },
    })
    try {
      const reply = client.dispatch({ type: "chat.interrupt", sessionId: "chat" })
      await entered.promise
      f.pauseExecution(true)
      closing = true
      refused.resolve()
      expect(await reply).toEqual({ ok: false, error: "This project is closing." })
      expect(calls).toBe(1)
      expect(f.waitingInterrupts()).toBe(0)
    } finally {
      refused.resolve()
      await client.close()
      await executor.bus.clear()
    }
  })

  test("a failed recovery is the workflow Interrupt answer, but the interrupt still applies after recovery", async () => {
    const f = fixture()
    f.pauseExecution()
    const recovered = Promise.withResolvers<void>()
    const applied = Promise.withResolvers<string>()
    const client = createProjectControlClient({
      ...f.options,
      awaitGenerationRecovery: async () => { throw new Error("could not recover the generation") },
      generationRecovered: () => recovered.promise,
      state: { ...f.options.state, sessions: {
        ...f.options.state.sessions,
        async interruptOwed(id) { applied.resolve(id); return true },
      } },
    })
    try {
      expect(await client.dispatch({ type: "workflow.interrupt", workflowId: "flow" })).toEqual({
        kind: "interrupt", interrupted: false, reason: "could not recover the generation",
      })
      expect(f.waitingInterrupts()).toBe(1)
      recovered.resolve()
      expect(await applied.promise).toBe("flow")
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(f.waitingInterrupts()).toBe(0)
    } finally {
      recovered.resolve()
      await client.close()
    }
  })

  test("a live interrupt registers as waiting until the executor answers", async () => {
    const executor = privateExecutor()
    const received = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    const f = fixture({ ...executor.client, dispatch: runtimeDispatch({
      "chat.interrupt": async (command) => {
        received.resolve()
        await answer.promise
        return { ok: true, sessionId: command.sessionId }
      },
    }) })
    const client = createProjectControlClient(f.options)
    try {
      const interrupted = client.dispatch({ type: "chat.interrupt", sessionId: "one" })
      await received.promise
      expect(f.waitingInterrupts()).toBe(1)
      expect(f.interruptsAtRest).toEqual([])
      answer.resolve()
      expect(await interrupted).toEqual({ ok: true, sessionId: "one" })
      expect(f.waitingInterrupts()).toBe(0)
    } finally {
      answer.resolve()
      await client.close()
      await executor.bus.clear()
    }
  })

  test("an interrupt the executor refuses carries its reason back and releases its waiter without a project alert", async () => {
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch: async () => { throw new Error("execution request capacity exceeded") } })
    const client = createProjectControlClient(f.options)
    expect(await client.dispatch({ type: "chat.interrupt", sessionId: "one" })).toEqual({ ok: false, error: "execution request capacity exceeded" })
    expect(await client.dispatch({ type: "workflow.interrupt", workflowId: "one" })).toEqual({ kind: "interrupt", interrupted: false, reason: "execution request capacity exceeded" })
    expect(f.waitingInterrupts()).toBe(0)
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("an interrupt of a paused project holds, because nothing runs there", async () => {
    const executor = privateExecutor()
    const f = fixture(executor.client)
    const client = createProjectControlClient({ ...f.options, executionPaused: () => true })
    expect(await client.dispatch({ type: "chat.interrupt", sessionId: "one" })).toEqual({ ok: true, sessionId: "one" })
    expect(await client.dispatch({ type: "subagent.interrupt", sessionId: "child" })).toEqual({ ok: true })
    expect(executor.commands).toEqual([])
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test.each([
    { kind: "a chat", command: { type: "chat.interrupt", sessionId: "owed" }, interrupted: { ok: true, sessionId: "owed" } },
    { kind: "a workflow", command: { type: "workflow.interrupt", workflowId: "owed" }, interrupted: { kind: "interrupt", interrupted: true } },
    { kind: "a child", command: { type: "subagent.interrupt", sessionId: "owed" }, interrupted: { ok: true } },
  ] as const)("an interrupt of $kind in a paused project with no restart scheduled records, through the state Worker and before it answers, the person's interrupt of a session a successor owes its continuation", async ({ command, interrupted }) => {
    const executor = privateExecutor()
    const requested = Promise.withResolvers<string>()
    const f = fixture({ ...executor.client, dispatch: (sent) => { requested.resolve(`executor: ${sent.type}`); return executor.client.dispatch(sent) } })
    const recorded = Promise.withResolvers<boolean>()
    const client = createProjectControlClient({ ...f.options, executionPaused: () => true, state: { ...f.options.state, sessions: {
      ...f.options.state.sessions,
      interruptOwed: (sessionId) => { requested.resolve(sessionId); return recorded.promise },
    } } })
    let answered = false
    const answer = client.dispatch(command).then((result) => { answered = true; return result })
    expect(await requested.promise).toBe("owed")
    expect(answered).toBe(false)

    recorded.resolve(true)
    expect(await answer).toEqual(interrupted)
    // Nothing reaches an executor, and none is ended.
    expect(executor.commands).toEqual([])
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test("an interrupt of a session whose open tab waits for a person's input in a paused project holds at once, never waiting on that activation", async () => {
    // While a replacement is requested, a tab's activation of a paused
    // project waits for a person's input or the close and schedules nothing.
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch: () => new Promise(() => {}) })
    const client = createProjectControlClient({ ...f.options, executionPaused: () => true, restartScheduled: () => false })
    void client.dispatch({ type: "session.activate", sessionId: "one" })
    const interrupt = client.dispatch({ type: "chat.interrupt", sessionId: "one" })
    expect(await Promise.race([interrupt, Bun.sleep(20).then(() => "still waiting")])).toEqual({ ok: true, sessionId: "one" })
    await client.close()
    await executor.bus.clear()
  })

  test("an interrupt while a restart is scheduled goes to the generation that restart starts, instead of holding at once", async () => {
    const executor = privateExecutor()
    const dispatch = runtimeDispatch({ "chat.interrupt": async (command) => {
      executor.commands.push(command)
      return { ok: true, sessionId: command.sessionId }
    } })
    const f = fixture({ ...executor.client, dispatch })
    const client = createProjectControlClient({ ...f.options, executionPaused: () => true, restartScheduled: () => true })
    const interrupt = client.dispatch({ type: "chat.interrupt", sessionId: "one" })
    expect(await interrupt).toEqual({ ok: true, sessionId: "one" })
    expect(executor.commands).toEqual([{ type: "chat.interrupt", sessionId: "one" }])
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test("a send waiting on the scheduled restart and then an interrupt of the same session end with that turn interrupted", async () => {
    // The generation the restart starts takes a moment to accept the send's
    // turn. An interrupt that reached it first would find nothing running
    // and the turn would then run on; it waits for the send instead.
    let paused = true
    const executed: ExecutedTurn = { turn: "none" }
    const restarted = Promise.withResolvers<void>()
    const dispatch = restartedExecutorDispatch(restarted.promise, executed)
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch })
    const client = createProjectControlClient({ ...f.options, executionPaused: () => paused, restartScheduled: () => paused })
    const sent = client.dispatch({ type: "session.send", sessionId: "one", input: "hello" })
    const interrupt = client.dispatch({ type: "chat.interrupt", sessionId: "one" })
    expect(f.waitingInterrupts()).toBe(1)
    expect(executed.turn).toBe("none")
    paused = false
    restarted.resolve()
    expect(await sent).toEqual({ ok: true, sessionId: "one" })
    expect(await interrupt).toEqual({ ok: true, sessionId: "one" })
    expect(executed.turn).toBe("interrupted")
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test("a send while a restart is scheduled over an opening generation and then an interrupt of the same session end with that turn interrupted", async () => {
    // The restart has started its next generation, so the project no longer
    // reads as paused, but that generation has not yet reported ready: the
    // send still waits for it, and the interrupt still waits for the send.
    let restarting = true
    const executed: ExecutedTurn = { turn: "none" }
    const restarted = Promise.withResolvers<void>()
    const dispatch = restartedExecutorDispatch(restarted.promise, executed)
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch })
    const client = createProjectControlClient({ ...f.options, executionPaused: () => false, restartScheduled: () => restarting })
    const sent = client.dispatch({ type: "session.send", sessionId: "one", input: "hello" })
    const interrupt = client.dispatch({ type: "chat.interrupt", sessionId: "one" })
    restarting = false
    restarted.resolve()
    expect(await sent).toEqual({ ok: true, sessionId: "one" })
    expect(await interrupt).toEqual({ ok: true, sessionId: "one" })
    expect(executed.turn).toBe("interrupted")
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test("an unasked executor exit while an interrupt is in flight waits for that end and its recovery and reports the turn interrupted", async () => {
    // The executor dies with the interrupt unanswered. Its generation reads as
    // ending at once, its channels close, and the call fails; the exit
    // already cut the turn, so the interrupt waits for the recovery and holds.
    let paused = false
    const recovered = Promise.withResolvers<void>()
    const dispatched = Promise.withResolvers<void>()
    const failCall = Promise.withResolvers<never>()
    const dispatch = runtimeDispatch({
      "chat.interrupt": async () => {
        dispatched.resolve()
        return failCall.promise
      },
    })
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch })
    const client = createProjectControlClient({ ...f.options, executionPaused: () => paused, awaitGenerationRecovery: () => recovered.promise, generationRecovered: () => recovered.promise })
    let settled: unknown
    const interrupt = client.dispatch({ type: "chat.interrupt", sessionId: "one" }).then((result) => { settled = result; return result })
    await dispatched.promise
    paused = true
    failCall.reject(new Error("project executor terminated"))
    await Bun.sleep(1)
    // The recovery has not settled yet, so neither has the interrupt.
    expect(settled).toBeUndefined()
    recovered.resolve()
    expect(await interrupt).toEqual({ ok: true, sessionId: "one" })
    expect(f.interruptsAtRest).toEqual([{ id: "one" }])
    expect(f.waitingInterrupts()).toBe(0)
    expect(f.failures).toEqual([])
    await client.close()
    await executor.bus.clear()
  })

  test("interrupt in flight at a channel detach is sent again and answered by the reattached executor", async () => {
    // A detach leaves the call's outcome unknown. Escalating would end every
    // session's turn in the project to stop one; the interrupt is idempotent,
    // so it is sent again and the reattached executor answers it.
    let detaches = 3
    const dispatch = runtimeDispatch({
      "chat.interrupt": async (command) => {
        if (detaches-- > 0) { await Bun.sleep(1); throw new ProjectExecutionChannelDetached(new Error("socket reset")) }
        return { ok: true, sessionId: command.sessionId }
      },
    })
    const executor = privateExecutor()
    const f = fixture({ ...executor.client, dispatch })
    const client = createProjectControlClient(f.options)
    expect(await client.dispatch({ type: "chat.interrupt", sessionId: "one" })).toEqual({ ok: true, sessionId: "one" })
    expect(f.waitingInterrupts()).toBe(0)
    await client.close()
    await executor.bus.clear()
  })

  test("the snapshot carries the executor state the generations owner states", async () => {
    const f = fixture()
    f.executor({ kind: "restarting", since: 5, cause: "stopped by signal SIGKILL" })
    const client = createProjectControlClient(f.options)
    expect((await client.query({ type: "snapshot" })).executor).toEqual({ kind: "restarting", since: 5, cause: "stopped by signal SIGKILL" })
    await client.close()
  })
})
