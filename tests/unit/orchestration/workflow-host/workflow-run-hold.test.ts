import { expect, spyOn, test } from "bun:test"
import { WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages"
import { messageDisposition, type LiveRecipientState } from "../../../../src/orchestration/session/message-disposition"
import { PERSON_INTERRUPT_REFUSAL } from "../../../../src/orchestration/session/control/child-continuation"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller"
import { onLiveWorkChanged } from "../../../../src/orchestration/session/control/live-session-control"
import { interruptedTurnEnd } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { heldItems } from "./_workflow-hold-fixture"
import { cleanupProjectRoots, createDeps } from "./_workflow-controller-fixtures"
import { createMockWorkflowHosts } from "./_workflow-host-fixtures"

type Held = Awaited<ReturnType<typeof heldItems>>

async function withItems(options: Parameters<typeof heldItems>[0], act: (f: Held) => Promise<void>): Promise<void> {
  const f = await heldItems(options)
  try { await act(f) } finally { await f.dispose() }
}

const person = (state: LiveRecipientState) => messageDisposition({ state, origin: "human", hop: 0, self: false })
const parent = (state: LiveRecipientState) => messageDisposition({ state, origin: "session", hop: 0, self: false, relation: "parent" })
const fromParent = { kind: "session" as const, sessionId: "parent", conversationId: "parent-conversation", toolUseId: "message", hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } }

test("a whole-run Interrupt part way through many parallel items starts no further agent, and a Resume completes every item once", async () => {
  await withItems({ items: 8 }, async (f) => {
    const cut = f.atStart(3, () => f.runner.interrupt("person"))
    await f.run()
    expect(await cut).toBe(true)
    await f.atRest()
    // The start that was committing when the Interrupt landed is the last one, and it sends no request.
    expect(f.started.length).toBeLessThanOrEqual(4)
    expect(f.requests.size).toBeLessThanOrEqual(3)
    expect(f.runner.interruption()).toBe("person")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    expect(await f.readCut()).toBeNull()
    await f.expectEachItemOnce()
  })
})

test("a person's message to one agent starts no held agent, and a message to the workflow starts them all", async () => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    expect(await f.runner.interrupt("person")).toBe(true)
    await f.atRest()
    const agent = await f.memberControl("i1")
    expect(await agent.deliver({ text: "Go on.", dispatchIds: ["one"] }, person)).toMatchObject({ status: "delivered", startsTurn: true })
    await f.working("i1", 2)
    expect(await f.readCut()).toMatchObject({ by: "person", scope: "unstarted" })
    f.finish("i1")
    await f.until(() => f.succeeded.includes("i1"), "the end of i1")
    // Nothing works now, so the run is interrupted again.
    await f.until(async () => (await f.readCut())?.scope === undefined, "the whole cut")
    expect(f.started).toEqual(["i1", "i2"])

    expect(await f.control().deliver({ text: "All go on.", dispatchIds: ["all"] }, person, WHOLE_WORKFLOW)).toMatchObject({ status: "delivered" })
    await Promise.all([f.working("i2", 2), f.working("i3")])
    expect(await f.readCut()).toBeNull()
    await f.expectEachItemOnce()
  })
})

test("an Interrupt of one agent leaves the starts of the other agents alone", async () => {
  await withItems({ items: 3, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    expect(await f.runner.interrupt("person", await f.address("i1"))).toBe(true)
    f.finish("i2")
    await f.working("i3")
    expect(f.runner.interruption()).toBeUndefined()
    expect(f.recordedCuts).toEqual([])
    expect(await f.runner.handBack(await f.address("i1"))).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("an Interrupt before any agent starts creates no agent session, and a Resume starts every agent", async () => {
  await withItems({ items: 3 }, async (f) => {
    await f.run()
    expect(await f.runner.interrupt("person")).toBe(true)
    await f.atRest()
    expect(f.started).toEqual([])
    expect(await f.members()).toEqual([])
    expect(f.runner.interruption()).toBe("person")
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.control().state()).toBe("interrupted")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("a Resume of one agent continues only it, and the run reads interrupted again when it ends", async () => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    await f.runner.interrupt("person")
    await f.atRest()
    const first = (await f.readCut())!
    expect(await f.runner.handBack(await f.address("i1"))).toEqual({ kind: "continued" })
    await f.working("i1", 2)
    expect(f.runner.interruption()).toBeUndefined()
    expect(await f.readCut()).toEqual({ ...first, scope: "unstarted" })
    f.finish("i1")
    await f.until(() => f.runner.interruption() === "person", "an interrupted run")
    await f.until(() => f.recordedCuts.length === 3, "the record of the interrupt")
    expect(await f.readCut()).toEqual({ by: "person", timestamp: expect.any(Number) })
    expect((await f.readCut())!.timestamp).toBeGreaterThan(first.timestamp)
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "person" })
    expect(f.started).toEqual(["i1", "i2"])
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("the end of every resumed agent leaves the held agents of the run interrupted, and offers its Resume", async () => {
  await withItems({ items: 3, maxParallel: 1 }, async (f) => {
    await f.run()
    await f.working("i1")
    await f.runner.interrupt("person")
    await f.atRest()
    expect(await f.runner.handBack(await f.address("i1"))).toEqual({ kind: "continued" })
    await f.working("i1", 2)
    f.finish("i1")
    await f.until(() => f.runner.interruption() === "person", "an interrupted run with no started agent")
    expect(f.started).toEqual(["i1"])
    expect(await f.control().state()).toBe("interrupted")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test.each(["before", "after"] as const)("an agent resumed alone %s an exit continues in the next run, and every other agent stays held", async (when) => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    await f.runner.interrupt("person")
    await f.atRest()
    const one = await f.address("i1")
    if (when === "before") {
      expect(await f.runner.handBack(one)).toEqual({ kind: "continued" })
      await f.working("i1", 2)
    }
    const requests = f.requests.get("i1")!
    await f.exit()
    await f.start(when === "before" ? "exit" : one)
    await f.working("i1", requests + 1)
    await f.until(async () => await f.runner.cut(await f.address("i2")) !== undefined, "the interrupt of i2")
    expect(await f.readCut()).toMatchObject({ by: "person", scope: "unstarted" })
    f.finish("i1")
    await f.until(() => f.runner.interruption() === "person", "an interrupted run")
    expect(new Set(f.started)).toEqual(new Set(["i1", "i2"]))
    expect(f.requests.get("i2")).toBe(1)
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("an exit after the save of the run's cut, and before an agent saved its own, brings each started agent back interrupted", async () => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    await f.exit()
    await f.recordCut({ by: "person", timestamp: 1 })
    await f.start("exit")
    await f.atRest()
    expect([...f.requests.values()]).toEqual([1, 1])
    expect(await f.runner.cut(await f.address("i1"))).toEqual({ kind: "interrupt", by: "person" })
    expect(f.runner.interruption()).toBe("person")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test.each(["ends", "lives"] as const)("the store narrows a run's cut to a Resume of one agent only after the interrupted sibling saved its own, when the process %s meanwhile", async (process) => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    const sibling = await f.holdTurnEnd("i2")
    expect(await f.runner.interrupt("person")).toBe(true)
    await sibling.reached
    const resumed = f.runner.handBack(await f.address("i1"))
    // The Resume continues its agent at once. Only its record waits.
    await f.working("i1", 2)
    await Promise.race([resumed, Bun.sleep(20)])
    if (process === "ends") {
      await f.crash("exit")
      await f.reopened("i2", 2)
      expect(f.requests.get("i2")).toBe(1)
      expect(await f.runner.cut(await f.address("i2"))).toEqual({ kind: "interrupt", by: "person" })
    } else {
      expect(await f.readCut()).toEqual({ by: "person", timestamp: expect.any(Number) })
      sibling.release()
      expect(await resumed).toEqual({ kind: "continued" })
      expect(await f.readCut()).toMatchObject({ by: "person", scope: "unstarted" })
    }
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("a Resume of one agent that starts the run again saves the interrupt of its sibling first, so a second restart keeps the sibling interrupted", async () => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    await f.exit()
    // The process ended after the save of the run's cut, and before an agent saved its own.
    await f.recordCut({ by: "person", timestamp: 1 })
    await f.start(await f.address("i1"))
    await f.crash("exit")
    await f.reopened("i2", 2)
    expect(f.requests.get("i2")).toBe(1)
    expect(await f.runner.cut(await f.address("i2"))).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.readCut()).toMatchObject({ by: "person", scope: "unstarted" })
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("a whole-run Interrupt is saved at once while the record of a Resume before it still waits", async () => {
  await withItems({ items: 4, maxParallel: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    const sibling = await f.holdTurnEnd("i2")
    expect(await f.runner.interrupt("person")).toBe(true)
    await sibling.reached
    const resumed = f.runner.handBack(await f.address("i1"))
    await f.working("i1", 2)
    const first = (await f.readCut())!.timestamp
    expect(await f.runner.interrupt("person")).toBe(true)
    expect(await f.readCut()).toEqual({ by: "person", timestamp: expect.any(Number) })
    expect((await f.readCut())!.timestamp).toBeGreaterThan(first)
    expect(await resumed).toEqual({ kind: "continued" })
    sibling.release()
    await f.atRest()
    expect(f.started).toEqual(["i1", "i2"])
  })
})

test("an Interrupt while the only running agent hands off is accepted, and the next agent does not start", async () => {
  await withItems({ items: 2, maxParallel: 1 }, async (f) => {
    const commit = f.manager.commitWorkflow
    const interrupted = Promise.withResolvers<boolean>()
    using _commit = spyOn(f.manager, "commitWorkflow").mockImplementation(async (input) => {
      if (input.events.some(({ type }) => type === "attempt.succeeded") && f.recordedCuts.length === 0) interrupted.resolve(await f.runner.interrupt("person"))
      return commit(input)
    })
    await f.run()
    await f.working("i1")
    f.finish("i1")
    expect(await interrupted.promise).toBe(true)
    await f.until(() => f.succeeded.includes("i1"), "the end of i1")
    await f.atRest()
    expect(f.started).toEqual(["i1"])
    expect(f.runner.interruption()).toBe("person")
    // The Interrupt holds the run already, so another one finds nothing to cut.
    expect(await f.runner.interrupt("person")).toBe(false)
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("a Resume of a held run also continues its failed agent", async () => {
  await withItems({ items: 4, maxParallel: 2, failsFirst: true }, async (f) => {
    await f.run()
    await f.working("i2")
    await f.runner.interrupt("person")
    f.finish("i1")
    await f.until(() => f.failed.length === 1, "the failure of i1")
    await f.atRest()
    expect(f.started).toEqual(["i1", "i2"])
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
    expect(f.requests.get("i1")).toBe(1)
  })
})

// Only an agent that has not finished is a target, so the Resume here chose its agent just before that agent failed.
test("a Resume of one agent that failed meanwhile runs it again and leaves the hold on the agents that have not started", async () => {
  await withItems({ items: 4, maxParallel: 2, failsFirst: true }, async (f) => {
    await f.run()
    await f.working("i2")
    const failing = await f.address("i1")
    await f.runner.interrupt("person")
    f.finish("i1")
    await f.until(() => f.failed.length === 1, "the failure of i1")
    expect(await f.runner.handBack(await f.address("i2"))).toEqual({ kind: "continued" })
    f.finish("i2")
    await f.until(() => f.succeeded.includes("i2"), "the end of i2")
    await f.atRest()
    expect(await f.runner.handBack(failing)).toEqual({ kind: "continued" })
    await f.working("i1")
    expect(await f.readCut()).toMatchObject({ by: "person", scope: "unstarted" })
    f.finish("i1")
    await f.until(() => f.succeeded.includes("i1"), "the end of i1")
    await f.atRest()
    expect(f.started).toEqual(["i1", "i2", "i1"])
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.expectEachItemOnce()
  })
})

test("the parent agent releases its own hold, and never a person's", async () => {
  try {
    for (const by of ["person", "agent"] as const) {
      await withItems({ items: 4, maxParallel: 2 }, async (f) => {
        await f.run()
        await Promise.all([f.working("i1"), f.working("i2")])
        await f.runner.interrupt(by)
        await f.atRest()
        expect(await f.runner.handBack(await f.address("i1", "i2"))).toEqual({ kind: "continued" })
        await Promise.all([f.working("i1", 2), f.working("i2", 2)])
        const workflowHosts = createMockWorkflowHosts()
        workflowHosts._runners.set("session", f.runner)
        const controller = createWorkflowController(createDeps({ workflowHosts, eventReader: f.store, projectionReader: f.store, eventWriter: f.store }))
        if (by === "person") {
          expect(await controller.resumeLaunch("session")).toEqual({ ok: false, error: PERSON_INTERRUPT_REFUSAL })
          expect(await controller.resumeLaunch("session", await f.address("i1"))).toEqual({ ok: true, nothingToResume: true })
        }
        // The agents that a person continued still read the parent's message.
        expect(await f.control().deliver({ text: "Use the new schema.", producer: fromParent, dispatchIds: ["parent"] }, parent, WHOLE_WORKFLOW)).toEqual({ status: "delivered", startsTurn: false })
        expect(await f.readCut()).toEqual(by === "person" ? { by: "person", timestamp: expect.any(Number), scope: "unstarted" } : null)
        f.finish("i1")
        await f.until(() => f.succeeded.includes("i1"), "the end of i1")
        if (by === "agent") await f.working("i3")
        else expect(f.started).toEqual(["i1", "i2"])
      })
    }
  } finally { cleanupProjectRoots() }
})

test("an Interrupt cuts and shows each running agent before any store read, and an exit shows nothing", async () => {
  await withItems({ items: 2 }, async (f) => {
    await f.run()
    await Promise.all([f.working("i1"), f.working("i2")])
    const [first, second] = await Promise.all([f.memberControl("i1"), f.memberControl("i2")])
    // The Interrupt from the agent's own view. A store read would end this tick, so each effect is in place at once.
    const own = first.member!.interrupt("person")
    expect(f.shown).toEqual([first.sessionId])
    expect(first.member!.interruptedAt).toEqual(expect.any(Number))
    expect(second.member!.interruptedAt).toBeUndefined()
    const answer = f.runner.interrupt("person")
    expect(f.shown).toEqual([first.sessionId, second.sessionId])
    expect(second.member!.interruptedAt).toEqual(expect.any(Number))
    // The run names its author until the store holds the interrupt, and what a control needs without a store read.
    expect(f.control()).toMatchObject({ unsavedInterrupt: { by: "person", timestamp: second.member!.interruptedAt }, parentSessionId: "parent" })
    expect(await answer).toBe(true)
    expect(await own).toBe(true)
    await f.until(() => f.control().unsavedInterrupt === undefined, "every saved interrupt")
    expect(f.control().view?.attempts.filter(({ status }) => status === "running")).toHaveLength(2)
    expect(f.runner.interruption()).toBe("person")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await Promise.all([f.working("i1", 2), f.working("i2", 2)])
    expect(second.member!.interruptedAt).toBeUndefined()
    const exit = f.runner.interruptForExit()
    expect(second.member!.interruptedAt).toBeUndefined()
    await exit
    await f.exit()
    expect(f.shown).toHaveLength(2)
    await f.start("exit")
    await f.expectEachItemOnce()
  })
})

test.each(["its own view", "its workflow"] as const)("an Interrupt of one agent from %s shows at once, and answers once the store holds the agent's turn end", async (from) => {
  await withItems({ items: 1 }, async (f) => {
    await f.run()
    await f.working("i1")
    const agent = await f.memberControl("i1")
    const address = await f.address("i1")
    const save = await f.holdTurnEnd("i1")
    let answered = false
    const interrupt = async () => {
      const accepted = await (from === "its workflow" ? f.runner.interrupt("person", address) : agent.member!.interrupt("person"))
      answered = true
      return accepted
    }
    // A reader that the change notifies finds the unsaved interrupt of the agent and of its run.
    const notified: unknown[] = []
    const stop = onLiveWorkChanged(f.eventReader, (key) => { if (key === "workflow:session") notified.push([agent.member!.savingInterrupt !== undefined, f.control().unsavedInterrupt?.by]) })
    const answer = interrupt()
    stop()
    expect(notified).toEqual([[true, "person"]])
    expect(f.shown).toEqual([agent.sessionId])
    expect(agent.member!.interruptedAt).toEqual(expect.any(Number))
    await save.reached
    await Bun.sleep(5)
    expect({ answered, saved: await save.savedEnd() }).toEqual({ answered: false, saved: undefined })
    save.release()
    expect(await answer).toBe(true)
    expect(await save.savedEnd()).toEqual(interruptedTurnEnd("person"))
  })
})

test("an Interrupt of one agent whose worker still opens answers once the agent opened and saved it", async () => {
  await withItems({ items: 1 }, async (f) => {
    const opening = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    f.onAttach(async () => { reached.resolve(); await opening.promise })
    await f.run()
    await reached.promise
    const save = await f.holdTurnEnd("i1")
    let answered = false
    const answer = f.runner.interrupt("person", await f.address("i1")).then((accepted) => { answered = true; return accepted })
    await Bun.sleep(5)
    const answeredWhileOpening = answered
    opening.resolve()
    save.release()
    expect(answeredWhileOpening).toBe(false)
    expect(await answer).toBe(true)
    expect(await save.savedEnd()).toEqual(interruptedTurnEnd("person"))
    expect(f.requests.size).toBe(0)
  })
})

test("a whole-run Interrupt stops every agent and then publishes the run's change once, whatever the count of agents", async () => {
  for (const items of [2, 6]) {
    await withItems({ items }, async (f) => {
      await f.run()
      await f.until(() => f.requests.size === items, "every request")
      const stoppedAtPublication: number[] = []
      const stop = onLiveWorkChanged(f.eventReader, (key) => { if (key === "workflow:session") stoppedAtPublication.push(f.shown.length) })
      const answer = f.runner.interrupt("person")
      expect(stoppedAtPublication).toEqual([items])
      stop()
      expect(await answer).toBe(true)
    })
  }
})
