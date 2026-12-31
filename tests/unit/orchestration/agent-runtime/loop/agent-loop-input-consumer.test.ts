import { describe, expect, it, jest } from "bun:test"
import { join } from "node:path"

import { resumeInput, type AgentLoopInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js"
import { createAgentLoopInputWaiter } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-input-consumer.js"
import type { PersonWait } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-state.js"
import { ChatTurnMailbox } from "../../../../../src/orchestration/chat/turn-mailbox.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types.js"
import { consumeAgentLoopMessageInput } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-input.js"
import type { ProcessorTime } from "../../../../../src/orchestration/agent-runtime/tools/bash/execution/processor-claims.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { unendingCommand } from "../tools/bash/_bash-fixtures.js"

const temporaryDirectory = temporaryDirectories()

type WaiterInput = Parameters<typeof createAgentLoopInputWaiter>[0]
type RunningTask = { readonly id: string; readonly type: string; readonly ageSeconds: number; readonly heldTime?: ProcessorTime }

/** A registry that holds each task for good, started `ageSeconds` ago. */
function registryRunning(tasks: readonly RunningTask[]) {
  const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
  for (const { id, type, ageSeconds, heldTime } of tasks) {
    const startedAtMs = Date.now() - ageSeconds * 1000
    if (type === "background_command") void unendingCommand(registry, { id, startedAtMs, ...(heldTime ? { heldTime } : {}) })
    else registry.track({ done: new Promise<BackgroundWorkResult>(() => {}), meta: { id, type, description: `${id} work` }, startedAtMs })
  }
  return registry
}

// The loop owns the person wait; this fake applies its hand-back transitions.
function waiter(overrides: Partial<WaiterInput> & { recordInterruption?: () => Promise<void>; personWait?: PersonWait } = {}) {
  const { recordInterruption, personWait: seeded, state, ...rest } = overrides
  let personWait = seeded
  const base = state ?? (() => ({ turnCount: 1, handoffWritten: false }))
  return createAgentLoopInputWaiter({
    prepareWaitForInput: () => {
      throw new Error("prepareWaitForInput not provided")
    },
    consume: async () => "continue",
    ...rest,
    state: () => ({ ...base(), ...(personWait ? { personWait } : {}) }),
    handBack: async (recordTurnEnd) => {
      personWait ??= { turnEnd: "unrecorded" }
      if (recordTurnEnd) { await recordInterruption?.(); personWait = { turnEnd: "recorded" } }
    },
  })
}

describe("agent loop input wait reservations", () => {
  it("expires each managed wait once at the rest of its deadline, states the requested duration, joins its reservation, and uses a fresh estimate on rewait", async () => {
    const mailbox = new ChatTurnMailbox()
    const timers: { seconds: number; expire: () => void; cleared: boolean }[] = []
    const consumed: AgentLoopInput[] = []
    // The wait asked for 3600 seconds, and 200 of them passed before this park.
    let openWait = { expiry: { seconds: 3600, deadlineMs: Date.now() + 3_400_000 }, replyWaitIds: [] }
    let parked = Promise.withResolvers<void>()
    const wait = waiter({
      state: () => ({ turnCount: 1, handoffWritten: false, wait: openWait }),
      prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
      scheduleWaitExpiry: (duration, expire) => {
        const timer = { seconds: duration, expire, cleared: false }
        timers.push(timer)
        parked.resolve()
        return () => { timer.cleared = true }
      },
      consume: async (raw) => { consumed.push(raw); return "continue" },
    })
    const first = wait(true, undefined)
    await parked.promise
    expect(timers[0]?.seconds).toBeCloseTo(3400, 0)
    timers[0]!.expire()
    await expect(first).resolves.toBe("continue")
    expect(mailbox.parked).toBe(false)
    expect(timers[0]?.cleared).toBe(true)
    expect(consumed).toEqual([expect.objectContaining({ kind: "message", origin: "silent-system", runtimeNotice: true, text: expect.stringContaining("wait_expired") })])
    expect(consumed[0]).toMatchObject({ text: expect.stringContaining("<seconds>3600</seconds>") })
    expect(timers).toHaveLength(1)

    openWait = { expiry: { seconds: 180, deadlineMs: Date.now() + 180_000 }, replyWaitIds: [] }
    parked = Promise.withResolvers<void>()
    const second = wait(true, undefined)
    await parked.promise
    expect(timers[1]?.seconds).toBeCloseTo(180, 0)
    mailbox.enqueueNextTurn("a person's message")
    timers[1]!.expire()
    await expect(second).resolves.toBe("continue")
    expect(timers[1]?.cleared).toBe(true)
    expect(timers).toHaveLength(2)
    expect(consumed).toHaveLength(2)
    expect(consumed[1]).toMatchObject({ kind: "message", text: "a person's message", origin: "human" })
    expect(consumed[1]).not.toHaveProperty("runtimeNotice")
  })

  /** One park of a wait that began `waitedSeconds` ago, until it ends on its own: how long it lasted, on a faked clock,
   *  and its notice. */
  async function expiredPark(tasks: readonly RunningTask[], seconds: number, waitedSeconds = 0) {
    jest.useFakeTimers()
    try {
      const mailbox = new ChatTurnMailbox()
      const parkedAtMs = Date.now()
      const parked = Promise.withResolvers<AbortSignal>()
      let notice = ""
      const done = waiter({
        state: () => ({ turnCount: 1, handoffWritten: false, wait: { expiry: { seconds, deadlineMs: parkedAtMs + (seconds - waitedSeconds) * 1000 }, replyWaitIds: [] } }),
        backgroundTasks: registryRunning(tasks),
        prepareWaitForInput: (signal) => { if (signal) parked.resolve(signal); return mailbox.prepareWaitForInput(signal) },
        consume: async (raw) => { if (raw.kind === "message") notice = raw.text; return "continue" },
      })(true, undefined)
      const expiry = await parked.promise
      await Promise.resolve()
      while (!expiry.aborted) jest.advanceTimersByTime(10_000)
      const lasted = (Date.now() - parkedAtMs) / 1000
      await done
      return { lasted, notice }
    } finally {
      jest.useRealTimers()
    }
  }

  it("ends a wait on a new command after four minutes, asks about each command, and still lists the children", async () => {
    const { lasted, notice } = await expiredPark([
      { id: "suite", type: "background_command", ageSeconds: 200 },
      { id: "build", type: "background_command", ageSeconds: 5000 },
      { id: "child", type: "subagent", ageSeconds: 500 },
    ], 3600)
    expect(lasted).toBe(240)
    expect(notice).toContain("This wait ended after 240 of its 3600 seconds, because it opened on work that had run for less than 8 minutes. The work still runs. Do you expect it to take this long?")
    expect([...notice.matchAll(/<process_id>(.*)<\/process_id>/g)].map((match) => match[1])).toEqual(["suite", "build"])
    expect(notice).toContain('<processes>[{"id":"child","kind":"subagent","elapsed_seconds":740}]</processes>')
    expect(notice).toContain("<pending>3</pending>")
  })

  it("keeps the wait's own duration when it is shorter or its work is not new, and asks at its end too", async () => {
    for (const [ageSeconds, seconds] of [[250, 60], [10, 240], [500, 3600]] as const) {
      const { lasted, notice } = await expiredPark([{ id: "suite", type: "background_command", ageSeconds }], seconds)
      expect(lasted).toBe(seconds)
      expect(notice).toContain("This wait expired once. The work still runs. Do you expect it to take this long?")
    }
  })

  it("counts the early look from the opening of a wait that parks again later, as after a request or a restart", async () => {
    const parkedAgain = (waitedSeconds: number) => expiredPark([{ id: "suite", type: "background_command", ageSeconds: 400 + waitedSeconds }], 3600, waitedSeconds)
    // The work passes eight minutes meanwhile; its age at the opening decides.
    expect((await parkedAgain(100)).lasted).toBe(140)
    expect(await parkedAgain(300)).toMatchObject({ lasted: 0, notice: expect.stringContaining("This wait ended after 300 of its 3600 seconds") })
    // Past the wait's own deadline, as after a long restart or a sleep of the machine, it simply expired.
    expect(await parkedAgain(3700)).toMatchObject({ lasted: 0, notice: expect.stringContaining("This wait expired once.") })
  })

  it("asks nothing while the agent's commands take turns for processor time, and says that they do", async () => {
    // It runs its turn, and its turns do not end.
    const turns = { heldMs: () => 100_000, hold: () => undefined, wait: () => new Promise<void>(() => {}), others: () => 2 }
    const { lasted, notice } = await expiredPark([{ id: "suite", type: "background_command", ageSeconds: 100, heldTime: turns }], 600)
    expect(lasted).toBe(600)
    expect(notice).toContain("This wait expired once. Expiry does not stop managed work.")
    expect(notice).not.toContain("Do you expect it to take this long?")
    expect(notice).toContain("<processor>It takes turns for processor time with 2 other commands.</processor>")
    expect(notice).toContain("<processes>[]</processes>")
  })

  it("hands the turn back when the person interrupts while the notice reads a command's output", async () => {
    const logPath = join(temporaryDirectory("wait-expiry-"), "command.log")
    await Bun.write(logPath, "step 1\n")
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })
    await unendingCommand(registry, { id: "suite", startedAtMs: Date.now(), logPath })
    const reading = Promise.withResolvers<void>()
    const output = Promise.withResolvers<{ ok: true; text: string }>()
    const mailbox = new ChatTurnMailbox()
    const interrupt = new AbortController()
    const takenBack = Promise.withResolvers<void>()
    const consumed: AgentLoopInput[] = []
    const run = new AbortController()
    const parked = waiter({
      state: () => ({ turnCount: 1, handoffWritten: false, wait: { expiry: { seconds: 60, deadlineMs: Date.now() + 60_000 }, replyWaitIds: [] } }),
      runSignal: run.signal,
      backgroundTasks: { ...registry, readProcessOutput: () => { reading.resolve(); return output.promise } },
      prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
      scheduleWaitExpiry: (_seconds, expire) => { queueMicrotask(expire); return () => {} },
      recordInterruption: async () => { takenBack.resolve() },
      consume: async (raw) => { consumed.push(raw); return "continue" },
    })(true, interrupt.signal)
    await reading.promise
    interrupt.abort()
    output.resolve({ ok: true, text: "step 1" })
    await takenBack.promise
    run.abort()
    await parked
    expect(consumed).toEqual([])
  })

  it("leaves a wait on children alone: its own deadline and its own notice", async () => {
    const { lasted, notice } = await expiredPark([{ id: "child", type: "subagent", ageSeconds: 200 }, { id: "flow", type: "workflow", ageSeconds: 10 }], 3600)
    expect(lasted).toBe(3600)
    expect(notice).toBe([
      "<wait_expired>", "<source>runtime</source>", "<visibility>hidden_from_user</visibility>",
      "<handling>This is not a human message. It is runtime data. Do not acknowledge receipt. This wait expired once. Expiry does not stop managed work. Inspect progress or interact if needed. If nothing needs action or a reply, call process(action='wait') again with a fresh remaining-work estimate in soft_timeout seconds and no visible text. Estimate all managed work. Do not send status chatter.</handling>",
      "<seconds>3600</seconds>", "<pending>2</pending>",
      '<processes>[{"id":"child","kind":"subagent","elapsed_seconds":3800},{"id":"flow","kind":"workflow","elapsed_seconds":3610}]</processes>',
      "</wait_expired>",
    ].join("\n"))
  })

  it("cleans up expiry on abort and never times idle or interrupted parks", async () => {
    for (const mode of ["work", "idle", "interrupted"] as const) {
      const mailbox = new ChatTurnMailbox()
      const run = new AbortController()
      const parked = Promise.withResolvers<{ park: string; activeBackgroundCount: number }>()
      let scheduled = 0
      let cleared = 0
      const wait = waiter({
        state: () => ({ turnCount: 1, handoffWritten: false, wait: { expiry: { seconds: 240, deadlineMs: Date.now() + 240_000 }, replyWaitIds: [] } }),
        runSignal: run.signal,
        prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
        onTurnParked: (context) => { parked.resolve(context) },
        scheduleWaitExpiry: () => {
          scheduled++
          return () => { cleared++ }
        },
        ...(mode === "interrupted" ? { personWait: { turnEnd: "recorded" as const } } : {}),
      })(mode === "work", run.signal)
      const context = await parked.promise
      run.abort()
      await expect(wait).resolves.toBe("empty")
      expect(context).toMatchObject({ park: mode === "work" ? "waiting_on_work" : mode, activeBackgroundCount: 0 })
      expect(mailbox.parked).toBe(false)
      expect(scheduled).toBe(mode === "work" ? 1 : 0)
      expect(cleared).toBe(scheduled)
    }
  })

  it("cleans up expiry when the input reservation fails", async () => {
    const failure = new Error("input failed")
    let cleared = false
    const result = waiter({
      state: () => ({ turnCount: 1, handoffWritten: false, wait: { expiry: { seconds: 240, deadlineMs: Date.now() + 240_000 }, replyWaitIds: [] } }),
      prepareWaitForInput: () => ({
        commit: async () => { throw failure },
        cancel: async () => {},
      }),
      scheduleWaitExpiry: () => () => { cleared = true },
    })(true, undefined)
    await expect(result).rejects.toBe(failure)
    expect(cleared).toBe(true)
  })

  it("a reply-only park has no expiry and wakes on the reply or an interrupt", async () => {
    for (const interrupted of [false, true]) {
      const mailbox = new ChatTurnMailbox()
      const turn = new AbortController()
      const parked = Promise.withResolvers<void>()
      const takenBack = Promise.withResolvers<void>()
      let timers = 0
      let recorded = 0
      const consumed: AgentLoopInput[] = []
      const wait = waiter({
        state: () => ({ turnCount: 1, handoffWritten: false, wait: { replyWaitIds: ["ask"] } }),
        backgroundTasks: registryRunning([{ id: "ask", type: "reply_wait", ageSeconds: 0 }, { id: "build", type: "background_command", ageSeconds: 230 }]),
        prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
        onTurnParked: (context) => { (context.userResumeRequired ? takenBack : parked).resolve() },
        recordInterruption: async () => { recorded++ },
        scheduleWaitExpiry: () => { timers++; return () => {} },
        consume: async (raw) => { consumed.push(raw); return "continue" },
      })(true, turn.signal)
      await parked.promise
      if (interrupted) {
        turn.abort()
        await takenBack.promise
        mailbox.enqueueResume()
      } else mailbox.enqueueSilentSystem("parent replied")
      await expect(wait).resolves.toBe("continue")
      expect(timers).toBe(0)
      expect(recorded).toBe(interrupted ? 1 : 0)
      expect(consumed[0]).toMatchObject(interrupted ? { kind: "resume" } : { kind: "message", text: "parent replied" })
    }
  })

  it("joins reservation cleanup before propagating a durable park failure", async () => {
    const parkError = new Error("durable park failed")
    const cleanup = Promise.withResolvers<void>()
    const cancelStarted = Promise.withResolvers<void>()
    let commitCalls = 0
    let settled = false

    const wait = waiter({
      prepareWaitForInput: () => ({
        commit: async () => {
          commitCalls += 1
          return null
        },
        cancel: async () => {
          cancelStarted.resolve()
          await cleanup.promise
        },
      }),
      onTurnParked: async () => { throw parkError },
    })

    const result = wait(false, undefined)
    void result.then(() => { settled = true }, () => { settled = true })
    await cancelStarted.promise
    expect(settled).toBe(false)
    expect(commitCalls).toBe(0)

    cleanup.resolve()
    await expect(result).rejects.toBe(parkError)
  })

  it("cancels a woken mailbox reservation without consuming its input", async () => {
    const mailbox = new ChatTurnMailbox()
    const reservation = mailbox.prepareWaitForInput()
    expect(mailbox.parked).toBe(true)

    mailbox.enqueueNextTurn("kept for recovery")
    expect(mailbox.parked).toBe(false)
    await reservation.cancel()

    expect(mailbox.drainPending()).toEqual({ kind: "message", text: "kept for recovery", origin: "human" })
  })

  it("a background notification or a wake during an interrupted park folds into history, starts no turn, and the loop waits for the Resume", async () => {
    const mailbox = new ChatTurnMailbox()
    const consumed: { kind: string; startLogicalTurn: boolean | undefined }[] = []
    const folded = Promise.withResolvers<void>()
    let resumed = 0
    const wait = waiter({
      onTurnParked: () => { if (consumed.length === 2) folded.resolve() },
      prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
      onTurnResumed: () => { resumed += 1 },
      consume: async (input, options) => {
        consumed.push({ kind: input.kind, startLogicalTurn: options.startLogicalTurn })
        return "continue"
      },
    })

    mailbox.enqueueSilentSystem("A background task finished.")
    mailbox.enqueueWake()
    const parked = wait(false, undefined, true)
    await folded.promise
    expect(resumed).toBe(0)
    expect(consumed).toEqual([{ kind: "message", startLogicalTurn: false }, { kind: "wake", startLogicalTurn: false }])

    mailbox.enqueueResume()
    await expect(parked).resolves.toBe("continue")
    expect(resumed).toBe(1)
    expect(consumed.at(-1)).toEqual({ kind: "resume", startLogicalTurn: true })
  })

  it("a command's request after an interrupt starts a turn, as the person's message does", async () => {
    const mailbox = new ChatTurnMailbox()
    const consumed: { kind: string; startLogicalTurn: boolean | undefined }[] = []
    let resumed = 0
    const wait = waiter({
      prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
      onTurnResumed: () => { resumed += 1 },
      consume: async (input, options) => {
        consumed.push({ kind: input.kind, startLogicalTurn: options.startLogicalTurn })
        return "continue"
      },
    })

    mailbox.enqueueRequestWithContext("Run the campaign.", "backlog")
    // Ends the park when the command does not, so a failure states what the command did.
    mailbox.enqueueResume()
    await expect(wait(false, undefined, true)).resolves.toBe("continue")
    expect(consumed).toEqual([{ kind: "request-context", startLogicalTurn: true }])
    expect(resumed).toBe(1)
  })

  it("folds peer messages and visible nudges after an interrupt without starting a turn", async () => {
    const fromParent = { text: "from the parent", producer: { kind: "session" as const, sessionId: "parent", conversationId: "parent-conversation", toolUseId: "call-1", hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } } }
    const { WorkflowInjectionQueue } = await import("../../../../../src/orchestration/workflow-host/execution/injection-queue.js")
    const queue = new WorkflowInjectionQueue()
    const mailbox = new ChatTurnMailbox()
    mailbox.enqueueNextTurn(fromParent)
    queue.enqueueMessage(fromParent)
    queue.enqueue("a visible nudge")

    for (const source of [mailbox, queue]) {
      const consumed: { origin: string | undefined; startLogicalTurn: boolean | undefined }[] = []
      const wait = waiter({
        prepareWaitForInput: (signal) => source.prepareWaitForInput(signal),
        consume: async (input, options) => {
          consumed.push({ origin: input.kind === "message" ? input.origin : input.kind, startLogicalTurn: options.startLogicalTurn })
          return "continue"
        },
      })
      source.enqueueResume()
      await expect(wait(false, undefined, true)).resolves.toBe("continue")
      expect(consumed).toEqual([
        { origin: "session", startLogicalTurn: false },
        ...(source === queue ? [{ origin: undefined, startLogicalTurn: false }] : []),
        { origin: "resume", startLogicalTurn: true },
      ])
    }
  })

  it("a message from another session is visible, but it needs no reply and is never the person's turn, input, or recall", async () => {
    const producer = { kind: "session" as const, sessionId: "parent", conversationId: "parent-conversation", toolUseId: "call-1", hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } }
    const origins: string[] = []
    const visible: boolean[] = []
    const effects = { cleared: 0, origins, visible, replies: 0 }
    const sink = {
      clearRequestContext: () => { effects.cleared += 1 },
      logicalTurnStarted: (origin: "user" | "background") => { effects.origins.push(origin) },
      pushUser: (_content: string, humanTyped: boolean) => { effects.visible.push(humanTyped) },
      admit: () => {},
      visibleReplyRequired: () => { effects.replies += 1 },
    }
    await consumeAgentLoopMessageInput({ kind: "message", text: "from the parent", origin: "session", producer }, true, false, sink)
    expect(effects).toEqual({ cleared: 0, origins: ["background"], visible: [true], replies: 0 })
    await consumeAgentLoopMessageInput({ kind: "message", text: "from the person", origin: "human" }, true, false, sink)
    expect(effects).toEqual({ cleared: 1, origins: ["background", "user"], visible: [true, true], replies: 1 })

    const mailbox = new ChatTurnMailbox()
    const personArrived = mailbox.observeUserInput()
    mailbox.enqueueNextTurn({ text: "from the parent", producer })
    expect(personArrived()).toBe(false)
    expect(mailbox.withdrawHuman()).toBeNull()
    expect(mailbox.drainUserMessages()).toEqual([])
    expect(mailbox.drainPending()).toMatchObject({ kind: "message", origin: "session", producer })

    // A message the hop limit holds never joins one that may wake the loop.
    mailbox.enqueueHeldMessage({ text: "held at the limit", producer })
    mailbox.enqueueNextTurn({ text: "may wake", producer })
    expect(mailbox.drainPending()).toMatchObject({ text: "held at the limit", held: true })
    expect(mailbox.drainPending()).not.toHaveProperty("held")
  })

  it("an answered park, and a park on background work, folds a message the hop limit holds into history and parks again", async () => {
    for (const parkedOnBackgroundWork of [false, true]) {
      const producer = { kind: "session" as const, sessionId: "peer", conversationId: "peer-conversation", toolUseId: "call-5", hop: 5, envelope: { name: "Parent", relation: "parent" as const, waits: false } }
      const mailbox = new ChatTurnMailbox()
      const consumed: { text: string; startLogicalTurn: boolean | undefined; startsTurn: boolean }[] = []
      const folded = Promise.withResolvers<void>()
      let resumed = 0
      const wait = waiter({
        onTurnParked: () => { if (consumed.length === 1) folded.resolve() },
        prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
        onTurnResumed: () => { resumed += 1 },
        consume: async (input, options) => {
          if (input.kind === "message") consumed.push({ text: input.text, startLogicalTurn: options.startLogicalTurn, startsTurn: options.startsTurn })
          return "continue"
        },
      })
      mailbox.enqueueHeldMessage({ text: "held at the limit", producer })
      const parked = wait(parkedOnBackgroundWork, undefined)
      await folded.promise
      expect(resumed).toBe(0)
      expect(consumed).toEqual([{ text: "held at the limit", startLogicalTurn: false, startsTurn: false }])

      mailbox.enqueueNextTurn({ text: "the person" })
      await expect(parked).resolves.toBe("continue")
      expect(resumed).toBe(1)
      // A turn that waits on background work continues when it reads input.
      expect(consumed.at(-1)).toEqual({ text: "the person", startLogicalTurn: true, startsTurn: !parkedOnBackgroundWork })
    }
  })

  it("reports all awaited tasks and records an interrupted turn end only for a park on work", async () => {
    for (const [activeTasks, expected, firstPark] of [[2, 1, "waiting_on_work"], [1, 1, "waiting_on_work"], [0, 0, "idle"]] as const) {
      const mailbox = new ChatTurnMailbox()
      const interrupt = new AbortController()
      let recorded = 0
      const parks: string[] = []
      const first = Promise.withResolvers<number>()
      const interrupted = Promise.withResolvers<void>()
      const wait = waiter({
        runSignal: new AbortController().signal,
        prepareWaitForInput: (signal) => mailbox.prepareWaitForInput(signal),
        backgroundTasks: registryRunning(Array.from({ length: activeTasks }, (_, index) => ({ id: `task-${index}`, type: "subagent", ageSeconds: 0 }))),
        recordInterruption: async () => { recorded += 1 },
        onTurnParked: ({ park, activeBackgroundCount }) => {
          parks.push(park)
          if (park === "interrupted") interrupted.resolve()
          else first.resolve(activeBackgroundCount)
        },
      })
      const parked = wait(false, interrupt.signal)
      const reported = await first.promise
      interrupt.abort()
      await interrupted.promise
      // A park whose turn already ended has nothing to record, but the
      // person still holds the turn it gave back, even while its background
      // work still runs.
      expect(reported).toBe(activeTasks)
      expect(recorded).toBe(expected)
      expect(parks).toEqual([firstPark, "interrupted"])
      mailbox.enqueueResume()
      await expect(parked).resolves.toBe("continue")
    }
  })

  it("the injection queue hands a step worker the Resume ahead of later messages", async () => {
    const { WorkflowInjectionQueue } = await import("../../../../../src/orchestration/workflow-host/execution/injection-queue.js")
    const queue = new WorkflowInjectionQueue()
    queue.enqueueResume()
    queue.enqueueMessage("steer")
    expect(queue.drainPending()).toEqual(resumeInput())
    expect(queue.drainPending()).toMatchObject({ kind: "message", origin: "human" })
  })
})
