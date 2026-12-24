import { createEmit, EventBus } from "../../../../../../src/infra/substrate/events/event-bus.js"
import { PersistenceWriteRefused } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { subscribeSessionRuntimeFacts } from "../../../../../../src/orchestration/session/persistence/create-session-infra.js"
import { createRunnerBusBridge } from "../../../../../../src/orchestration/agent-runtime/runner/bus-bridge.js"
import { emitToolInputComplete } from "../../../../../../src/orchestration/agent-runtime/runner/emit.js"
import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { createBackgroundExecutionOwner, type BackgroundExecutionOwner } from "../../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import type { RuntimeTool, ToolResult } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { ToolCall } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { SessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { turnDispatchHarnesses } from "../../_turn-dispatch.js"
import { RequestToolMap } from "../../../../../helpers/request-tool-surface.js"
import { discardingSessionFactWriter } from "../../../../../helpers/event-writer-doubles.js"

const { harness, makeContext } = turnDispatchHarnesses()

function makeTool(execute: RuntimeTool["execute"], name = "waiter"): RuntimeTool {
  return {
    name,
    action: "shell_exec",
    description: "Wait for an abort signal",
    inputSchema: { type: "object" },
    isConcurrencySafe: false,
    execute,
  }
}

function backgroundOwner(): BackgroundExecutionOwner {
  return createBackgroundExecutionOwner(createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: () => {},
  }))
}

describe("createTurnDispatcher", () => {
  it("starts each parallel foreground or background call on its own input commit, not on a sibling or a flush", async () => {
    const context = makeContext()
    const owner = backgroundOwner()
    const bus = new EventBus()
    const sessionId = "session"
    const bridge = createRunnerBusBridge({ sessionId, emit: createEmit(bus) })
    const inputs: string[] = []
    const started: string[] = []
    const release = Promise.withResolvers<void>()
    const foreground = Promise.withResolvers<void>()
    const background = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const writer = discardingSessionFactWriter({
      async record(fact) {
        if (fact.type !== "tool.input.completed") throw new Error("unexpected fact")
        const toolUseId = String(fact.payload.toolUseId)
        const position = inputs.push(toolUseId)
        if (toolUseId === "foreground") await release.promise
        return { ...fact, id: toolUseId, aggregateId: `session:${sessionId}`, sessionId, position, seq: position, timestamp: Date.now() }
      },
      flush: async () => { throw new Error("admission must not flush the lane") },
    })
    const subscription = subscribeSessionRuntimeFacts(bus, { sessionId, sessionEventWriter: writer })
    const tools = new RequestToolMap()
    for (const name of ["foreground", "background"] as const) {
      tools.set(name, {
        ...makeTool(async () => {
          started.push(name)
          if (name === "foreground") foreground.resolve()
          else background.resolve()
          await finish.promise
          return { content: "done", outcome: "ok" }
        }, name),
        isConcurrencySafe: true,
        execution: { mode: name, traceKind: "tool" },
      })
    }
    const turn = harness({ tools, background: owner, toolContext: { ...context, sessionId, conversationId: "conversation", sessionEventWriter: writer } })
    const calls = [...tools.keys()].map(name => ({ id: name, name, input: {}, modelRequestId: "request" }))
    try {
      for (const call of calls) {
        const registered = turn.onToolUse(call)
        emitToolInputComplete(bridge.onEvent, { ...registered, execution: { mode: tools.get(call.name)!.execution!.mode, trace_kind: "tool" } })
      }
      await background.promise
      expect(inputs).toEqual(["foreground", "background"])
      expect(started).toEqual(["background"])
      release.resolve()
      await foreground.promise
      expect(started).toEqual(["background", "foreground"])
      finish.resolve()
      expect((await turn.settle(calls)).toolResults.map(result => result.toolUseId)).toEqual(["foreground", "background"])
    } finally {
      release.resolve()
      finish.resolve()
      await owner.close()
      subscription.unsubscribe()
      await bus.dispose()
    }
  })

  it.each(["refused", "disposed", "wrong request", "wrong session", "wrong call", "dropped", "stopped"])("never executes an input without the matching commit: %s", async (fault) => {
    const context = makeContext()
    const sessionId = "session"
    const bus = new EventBus()
    const controller = new AbortController()
    const bridge = createRunnerBusBridge({ sessionId, emit: createEmit(bus), isLive: () => fault !== "dropped" })
    const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
    let ran = false
    const tool = makeTool(async () => { ran = true; return { content: "ran", outcome: "ok" } })
    const writer = discardingSessionFactWriter({
      async record(fact) {
        if (fact.type !== "tool.input.completed") throw new Error("unexpected fact")
        if (fault === "refused" || fault === "stopped") throw refusal
        if (fault === "disposed") return null
        return {
          ...fact, id: "event", aggregateId: `session:${sessionId}`, sessionId: fault === "wrong session" ? "other" : sessionId,
          seq: 1, position: 1, timestamp: Date.now(),
          payload: { ...fact.payload, modelRequestId: fault === "wrong request" ? "other" : "request", toolUseId: fault === "wrong call" ? "other" : "tool" },
        }
      },
    })
    const subscription = subscribeSessionRuntimeFacts(bus, { sessionId, sessionEventWriter: writer })
    const turn = harness({
      tools: new RequestToolMap([[tool.name, tool]]), signal: controller.signal,
      toolContext: { ...context, sessionId, conversationId: "conversation", sessionEventWriter: writer },
    })
    try {
      const call = turn.onToolUse({ id: "tool", name: tool.name, input: {}, modelRequestId: "request" })
      emitToolInputComplete(bridge.onEvent, { ...call, execution: { mode: "foreground", trace_kind: "tool" } })
      if (fault === "stopped") controller.abort()
      const failure = await turn.settle([call]).catch((error: unknown) => error)
      expect(ran).toBe(false)
      expect(failure).toBeInstanceOf(PersistenceWriteRefused)
      if (fault === "refused" || fault === "stopped") expect(failure).toBe(refusal)
      expect(turn.events).toEqual([])
    } finally {
      subscription.unsubscribe()
      await bus.dispose()
    }
  })

  it("lets a call wait for the earlier calls of its own tool, also when it reaches its handler first or an earlier one never runs", async () => {
    const order: string[] = []
    const admitFirst = Promise.withResolvers<void>()
    const lastWaits = Promise.withResolvers<void>()
    const step: RuntimeTool = {
      ...makeTool(async (input, context) => {
        order.push(`enter ${input.id}`)
        if (input.id === "last") lastWaits.resolve()
        await context.earlierCallsEnded?.()
        order.push(`run ${input.id}`)
        return { content: "done", outcome: "ok" }
      }, "step"),
      isConcurrencySafe: true,
      executionPolicy: async (input) => {
        if (input.id === "first") await admitFirst.promise
        return input.id === "refused" ? "not now" : undefined
      },
    }
    const never = Promise.withResolvers<void>()
    const other = { ...makeTool(async () => { await never.promise; return { content: "other", outcome: "ok" } }, "other"), isConcurrencySafe: true }
    const turn = harness({ tools: new RequestToolMap([["step", step], ["other", other]]) })
    const calls: ToolCall[] = [
      { id: "other", name: "other", input: {} },
      ...["first", "refused", "last"].map((id) => ({ id, name: "step", input: { id } })),
    ]
    for (const call of calls) turn.onToolUse(call)
    await lastWaits.promise
    expect(order).toEqual(["enter last"])
    admitFirst.resolve()
    const settled = turn.settle(calls)
    while (order.length < 4) await Bun.sleep(1)
    never.resolve()
    expect((await settled).toolResults.map(({ outcome }) => outcome)).toEqual(["ok", "ok", "error", "ok"])
    expect(order).toEqual(["enter last", "enter first", "run first", "run last"])
  })

  it("An aborted turn aborts its running tool calls through the turn signal", async () => {
    const turnAbort = new AbortController()
    const toolStarted = Promise.withResolvers<AbortSignal>()
    const toolCall: ToolCall = { id: "tool_wait", name: "waiter", input: {} }


    const tool = makeTool(async (_input, context): Promise<ToolResult> => {
      if (!context.signal) throw new Error("missing tool signal")
      toolStarted.resolve(context.signal)
      await new Promise<void>((resolve) => {
        context.signal!.addEventListener("abort", () => resolve(), { once: true })
      })
      return { content: "foreground aborted", outcome: "error" }
    })

    const turn = harness({ tools: new RequestToolMap([[tool.name, tool]]), signal: turnAbort.signal })

    turn.onToolUse(toolCall)
    const settling = turn.settle([toolCall])
    const toolSignal = await toolStarted.promise

    expect(toolSignal.aborted).toBe(false)
    turnAbort.abort()

    const result = await settling

    expect(toolSignal.aborted).toBe(true)
    expect(result.toolResults).toEqual([
      { toolUseId: "tool_wait", content: [{ type: "text", text: "foreground aborted" }], outcome: "interrupted" },
    ])
    expect(turn.events).toContainEqual({
      kind: "tool_result",
      toolUseId: "tool_wait",
      content: [{ type: "text", text: "foreground aborted" }],
      outcome: "interrupted",
    })
  })


  it("keeps background tools alive across a turn interrupt, ending them only when their owner closes", async () => {
    const turnAbort = new AbortController()
    const owner = backgroundOwner()
    const toolStarted = Promise.withResolvers<AbortSignal>()
    const backgroundCall: ToolCall = { id: "tool_bg", name: "process", input: {} }

    const background: RuntimeTool = {
      ...makeTool(async (_input, context): Promise<ToolResult> => {
        if (!context.signal) throw new Error("missing tool signal")
        toolStarted.resolve(context.signal)
        await new Promise<void>((resolve) => {
          context.signal!.addEventListener("abort", () => resolve(), { once: true })
        })
        return { content: "background ended", outcome: "ok" }
      }, "process"),
      execution: { mode: "background", traceKind: "subagent" },
    }

    const turn = harness({
      tools: new RequestToolMap([[background.name, background]]),
      signal: turnAbort.signal,
      background: owner,
    })

    turn.onToolUse(backgroundCall)
    const settling = turn.settle([backgroundCall])
    const toolSignal = await toolStarted.promise
    expect(toolSignal.aborted).toBe(false)

    // A turn interrupt (the next logical turn beginning, or ESC) must NOT kill a
    // background subagent dispatched to outlive the turn. This is the regression.
    turnAbort.abort()
    await Promise.resolve()
    expect(toolSignal.aborted).toBe(false)

    // The owner's close is the durable boundary that does stop it.
    void owner.close()
    const result = await settling
    expect(toolSignal.aborted).toBe(true)
    expect(result.toolResults).toEqual([
      { toolUseId: "tool_bg", content: [{ type: "text", text: "background ended" }], outcome: "ok" },
    ])
  })

  it("owner close awaits a background dispatch queued at the gate and stops it from ever executing", async () => {
    const owner = backgroundOwner()
    const blockerStarted = Promise.withResolvers<void>()
    const releaseBlocker = Promise.withResolvers<void>()
    let backgroundExecuted = false

    // Exclusive by default: the background dispatch queues behind it on the
    // admission gate (ARCH-TOOLS-004) instead of starting.
    const blocker = makeTool(async (): Promise<ToolResult> => {
      blockerStarted.resolve()
      await releaseBlocker.promise
      return { content: "blocker done", outcome: "ok" }
    }, "blocker")
    const background: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        backgroundExecuted = true
        return { content: "background ran", outcome: "ok" }
      }, "process"),
      execution: { mode: "background", traceKind: "subagent" },
      isConcurrencySafe: true,
    }

    const turn = harness({
      tools: new RequestToolMap([[blocker.name, blocker], [background.name, background]]),
      background: owner,
    })

    const blockerCall: ToolCall = { id: "tool_blocker", name: "blocker", input: {} }
    const backgroundCall: ToolCall = { id: "tool_bg", name: "process", input: {} }
    turn.onToolUse(blockerCall)
    turn.onToolUse(backgroundCall)
    const settling = turn.settle([blockerCall, backgroundCall])
    await blockerStarted.promise

    let closed = false
    const closing = owner.close().then(() => { closed = true })
    await Bun.sleep(1)
    // The queued dispatch is owned work: close cannot report settlement while
    // the call could still reach the tool.
    expect(closed).toBe(false)
    expect(backgroundExecuted).toBe(false)

    releaseBlocker.resolve()
    await closing

    expect(closed).toBe(true)
    expect(backgroundExecuted).toBe(false)

    const result = await settling
    expect(result.toolResults.find((entry) => entry.toolUseId === "tool_bg")?.outcome).toBe("interrupted")
  })

  it("settles a suspended durable tool without emitting a tool result", async () => {
    const toolCall: ToolCall = { id: "tool_wait", name: "waiter", input: {} }
    const checkpoints: unknown[] = []
    const writer: SessionFactWriter = discardingSessionFactWriter({
      record: async () => null,
      recordBatch: async () => { throw new Error("unused request audit") },
      recordGuarded: async () => null,
      transaction: async (fn) => { fn() },
      dispose: () => {},
      putInFlight: async (_kind, _key, payload) => { checkpoints.push(payload) },
    })

    const tool = makeTool(async (): Promise<ToolResult> => ({
      content: "",
      outcome: "interrupted",
      suspendTurn: true,
    }))
    const turn = harness({
      tools: new RequestToolMap([[tool.name, tool]]),
      toolContext: {
        ...makeContext(),
        conversationId: "conversation-suspended",
        sessionEventWriter: writer,
        flushCanonicalMessages: async () => {},
      },
    })

    turn.onToolUse(toolCall)

    const batch = await turn.settle([toolCall])
    expect(batch.toolResults).toEqual([])
    expect(batch.suspended).toBe(true)
    expect(batch.terminate).toBe(false)
    // The suspended call gets neither a canonical result nor a projection; it
    // stays available to the resume path.
    expect(turn.events).toEqual([])
    expect(checkpoints).toEqual([])
  })

  it.each([
    [true, ["bash_1"]],
    [false, ["read_1", "bash_1"]],
  ])("bounds a batch by its admission bound with reads exempt %p, and never replaces uncapped output", async (readsExempt, replaced) => {
    const output = (id: string) => `${id}\n${"x".repeat(25_000)}`
    const read = { ...makeTool(async () => ({ content: output("read_1"), outcome: "ok" })), name: "read", action: "file_read" as const }
    const skill = { ...makeTool(async () => ({ content: output("skill_1"), outcome: "ok" })), name: "skill", uncappedOutput: true }
    const bash = makeTool(async () => ({ content: output("bash_1"), outcome: "ok" }), "bash")
    const admitted: number[] = []
    const calls: ToolCall[] = [read, skill, bash].map((tool, index) => ({ id: `${tool.name}_1`, name: tool.name, input: { index } }))
    const turn = harness({
      tools: new RequestToolMap([read, skill, bash].map((tool) => [tool.name, tool])),
      outputBound: { chars: 20_000, readsExempt, admit: (chars) => { admitted.push(chars) } },
    })

    for (const call of calls) turn.onToolUse(call)
    const batch = await turn.settle(calls)

    const persisted = batch.toolResults.filter((result) => result.content.some((part) => part.type === "text" && part.text.startsWith("<persisted-output>")))
    expect(persisted.map((result) => result.toolUseId)).toEqual(replaced)
    const chars = batch.toolResults.flatMap((result) => result.content).reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0)
    expect(admitted).toEqual([chars])
  })

  it("uses runtime execution metadata, not display metadata, to bypass the stream gate", async () => {
    let foregroundStarted = false
    const backgroundStarted = Promise.withResolvers<void>()
    // Gated on the assistant append, so nothing releases it before settlement.
    const foreground: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        foregroundStarted = true
        return { content: "foreground", outcome: "ok" }
      }, "foreground"),
      deferUntilAssistantCommitted: true,
    }
    const background: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        backgroundStarted.resolve()
        return { content: "background", outcome: "ok" }
      }, "process"),
      execution: { mode: "background", traceKind: "subagent" },
    }

    const turn = harness({
      tools: new RequestToolMap([
        [foreground.name, foreground],
        [background.name, background],
      ]),
      background: backgroundOwner(),
    })

    const foregroundCall: ToolCall = { id: "tool_foreground", name: "foreground", input: {} }
    const backgroundCall: ToolCall = { id: "tool_background", name: "process", input: {} }
    turn.onToolUse(foregroundCall)
    turn.onToolUse(backgroundCall)
    await backgroundStarted.promise
    expect(foregroundStarted).toBe(false)

    await turn.settle([foregroundCall, backgroundCall])
    expect(foregroundStarted).toBe(true)
  })

  it("publishes live foreground output while a deferred call waits for the assistant commit", async () => {
    let committed = false
    const commitStatesSeenByDeferred: boolean[] = []
    const ordinaryRan = Promise.withResolvers<void>()
    const deferred: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        commitStatesSeenByDeferred.push(committed)
        return { content: "deferred", outcome: "ok" }
      }, "deferred"),
      deferUntilAssistantCommitted: true,
    }
    const ordinary = makeTool(async (_input, context): Promise<ToolResult> => {
      context.onExecutionOutput?.("live output")
      ordinaryRan.resolve()
      return { content: "ordinary", outcome: "ok" }
    }, "ordinary")

    const turn = harness({
      tools: new RequestToolMap([
        [deferred.name, deferred],
        [ordinary.name, ordinary],
      ]),
      commitAssistant: () => { committed = true },
    })

    const deferredCall: ToolCall = { id: "tool_deferred", name: "deferred", input: {} }
    const ordinaryCall: ToolCall = { id: "tool_ordinary", name: "ordinary", input: {} }
    turn.onToolUse(deferredCall)
    turn.onToolUse(ordinaryCall)
    // The ordinary call runs off the eager stream-gate open; that open must
    // not wake the deferred call before the assistant commit.
    await ordinaryRan.promise
    expect(turn.events).toContainEqual({ kind: "tool_execution_output", toolUseId: "tool_ordinary", output: "live output" })
    expect(commitStatesSeenByDeferred).toEqual([])

    await turn.settle([deferredCall, ordinaryCall])
    expect(commitStatesSeenByDeferred).toEqual([true])
  })

  describe("a nested call of a tool that must follow its message", () => {
    /** A turn whose `script` calls the deferred `control` once and whose handler ends its batch, as the code tool does. */
    function scriptTurn(options: { readonly controls: number; readonly commitAssistant: () => void }) {
      const order: string[] = []
      const reached = Promise.withResolvers<void>()
      const control: RuntimeTool = { ...makeTool(async () => { order.push("control ran"); return { content: "ran", outcome: "ok" } }, "control"), isConcurrencySafe: true, deferUntilAssistantCommitted: true }
      const script: RuntimeTool = {
        ...makeTool(async (_input, context) => {
          const batch = context.createNestedToolDispatchBatch({ tools: new Map([[control.name, control]]), parentToolUseId: context.toolUseId, onNestedStart: () => { reached.resolve() } })
          const ended = Promise.withResolvers<void>()
          context.signal?.addEventListener("abort", () => { ended.resolve() }, { once: true })
          try {
            const calls = Promise.all(Array.from({ length: options.controls }, () => Effect.runPromise(batch.execute("control", {}))))
            await Promise.race([calls, ended.promise])
            return { content: "script done", outcome: "ok" }
          } finally {
            await Effect.runPromise(batch.close())
          }
        }, "script"),
        gateAdmission: "none",
      }
      const flushed: (readonly string[])[] = []
      const turn = harness({
        tools: new RequestToolMap([[script.name, script], [control.name, control]]),
        commitAssistant: () => { options.commitAssistant(); order.push("message committed") },
        toolContext: { ...makeContext(), flushCanonicalMessages: async (ids) => { order.push("flushed"); flushed.push([...ids ?? []]) } },
      })
      return { turn, order, flushed, reached: reached.promise }
    }

    it("runs after the message commits and one flush, however many calls need it", async () => {
      const run = scriptTurn({ controls: 2, commitAssistant: () => {} })
      const calls = [{ id: "script", name: "script", input: {} }, { id: "direct", name: "control", input: {} }]
      run.turn.onToolUse(calls[0]!)
      await run.reached
      expect(run.order).toEqual([])
      const { toolResults } = await run.turn.settle(calls)
      expect(toolResults.map(({ outcome }) => outcome)).toEqual(["ok", "ok"])
      expect(run.order).toEqual(["message committed", "flushed", "control ran", "control ran", "control ran"])
      expect(run.flushed).toEqual([["script", "direct"]])

      const alone = scriptTurn({ controls: 2, commitAssistant: () => {} })
      alone.turn.onToolUse(calls[0]!)
      await alone.turn.settle([calls[0]!])
      expect(alone.order).toEqual(["message committed", "flushed", "control ran", "control ran"])
      expect(alone.flushed).toEqual([["script"]])
    })

    it("settles the turn when the message never commits, and never runs the call", async () => {
      const refused = new Error("append refused")
      const run = scriptTurn({ controls: 1, commitAssistant: () => { throw refused } })
      const call = { id: "script", name: "script", input: {} }
      run.turn.onToolUse(call)
      await run.reached
      await expect(run.turn.settle([call])).rejects.toThrow("append refused")
      expect(run.order).toEqual([])
    })
  })

  it("A call deferred until the assistant commit never runs once its turn aborted", async () => {
    const turnAbort = new AbortController()
    let deferredRuns = 0
    const deferred: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        deferredRuns += 1
        return { content: "deferred", outcome: "ok" }
      }, "deferred"),
      deferUntilAssistantCommitted: true,
      isConcurrencySafe: true,
    }
    const turn = harness({ tools: new RequestToolMap([[deferred.name, deferred]]), signal: turnAbort.signal })

    const call: ToolCall = { id: "tool_deferred", name: "deferred", input: {} }
    turn.onToolUse(call)
    turnAbort.abort()
    const batch = await turn.settle([call])

    expect(deferredRuns).toBe(0)
    // The assistant append carries its not-run result, so settlement owes it none.
    expect(turn.notRun).toEqual(["tool_deferred"])
    expect(batch.toolResults).toEqual([])
  })

  it("A call that waits for a concurrency permit when its turn stops never runs, and its not-run result joins the assistant", async () => {
    const turnAbort = new AbortController()
    const firstStarted = Promise.withResolvers<void>()
    const runs: string[] = []
    const tool = makeTool(async (input, context): Promise<ToolResult> => {
      runs.push(JSON.stringify(input))
      firstStarted.resolve()
      await new Promise<void>((resolve) => { context.signal!.addEventListener("abort", () => resolve(), { once: true }) })
      return { content: "stopped", outcome: "error" }
    })
    const turn = harness({ tools: new RequestToolMap([[tool.name, tool]]), signal: turnAbort.signal })

    const first: ToolCall = { id: "tool_first", name: tool.name, input: { id: "first" } }
    const second: ToolCall = { id: "tool_second", name: tool.name, input: { id: "second" } }
    turn.onToolUse(first)
    turn.onToolUse(second)
    await firstStarted.promise
    turnAbort.abort()
    const batch = await turn.settle([first, second])

    expect(runs).toEqual([JSON.stringify({ id: "first" })])
    expect(turn.notRun).toEqual(["tool_second"])
    expect(batch.toolResults.map((result) => result.toolUseId)).toEqual(["tool_first"])
  })

  it("commits the one normalized input object that dynamic admission and execution use", async () => {
    const order: string[] = []
    let admittedInput: Readonly<{ [key: string]: unknown }> | undefined
    let executedInput: { [key: string]: unknown } | undefined
    const committedInputs: unknown[] = []
    const sessionId = "session"
    const bus = new EventBus()
    const bridge = createRunnerBusBridge({ sessionId, emit: createEmit(bus) })
    const writer = discardingSessionFactWriter({
      async record(fact) {
        if (fact.type !== "tool.input.completed") throw new Error("unexpected fact")
        order.push("input committed")
        committedInputs.push(fact.payload.input)
        return { ...fact, id: "input", aggregateId: `session:${sessionId}`, sessionId, position: 1, seq: 1, timestamp: Date.now() }
      },
    })
    const subscription = subscribeSessionRuntimeFacts(bus, { sessionId, sessionEventWriter: writer })
    const tool: RuntimeTool = {
      ...makeTool(async (input): Promise<ToolResult> => {
        order.push("execute")
        executedInput = input
        return { content: "done", outcome: "ok" }
      }, "dynamic"),
      inputSchema: {
        type: "object",
        properties: { amount: { type: "number" }, unit: { type: "string" } },
        required: ["amount"],
        additionalProperties: false,
      },
      prepareAdmission: async (input) => ({ repair: { input: { ...input, unit: "seconds" }, notice: "Note: the amount was read as seconds." } }),
      isConcurrencySafe: (input) => {
        order.push("admission")
        admittedInput = input
        return true
      },
    }
    const call: ToolCall = { id: "tool_dynamic", name: "dynamic", input: { amount: "7" }, modelRequestId: "request" }
    const turn = harness({
      tools: new RequestToolMap([[tool.name, tool]]),
      toolContext: { ...makeContext(), sessionId, conversationId: "conversation", sessionEventWriter: writer },
    })

    try {
      const registered = turn.onToolUse(call)
      emitToolInputComplete(bridge.onEvent, { ...registered, execution: { mode: "foreground", trace_kind: "tool" } })
      await turn.settle([call])
    } finally {
      subscription.unsubscribe()
      await bus.dispose()
    }

    expect(order).toEqual(["input committed", "admission", "execute"])
    expect(admittedInput).toBe(executedInput)
    expect(executedInput).toEqual({ amount: 7, unit: "seconds" })
    expect(committedInputs).toEqual([executedInput])
  })

  it("serializes invalid input through its validation result without admission or execution", async () => {
    let admitted = false
    let executed = false
    const tool: RuntimeTool = {
      ...makeTool(async (): Promise<ToolResult> => {
        executed = true
        return { content: "unexpected", outcome: "ok" }
      }, "validated"),
      inputSchema: {
        type: "object",
        properties: { amount: { type: "number" } },
        required: ["amount"],
        additionalProperties: false,
      },
      isConcurrencySafe: () => {
        admitted = true
        return true
      },
    }
    const call: ToolCall = { id: "tool_invalid", name: "validated", input: { amount: "not-a-number" } }
    const turn = harness({ tools: new RequestToolMap([[tool.name, tool]]) })

    turn.onToolUse(call)
    const result = await turn.settle([call])

    expect(admitted).toBe(false)
    expect(executed).toBe(false)
    expect(result.toolResults[0]).toMatchObject({ toolUseId: "tool_invalid", outcome: "error" })
    expect(result.toolResults[0]?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("expected as `number`") })
  })

})
