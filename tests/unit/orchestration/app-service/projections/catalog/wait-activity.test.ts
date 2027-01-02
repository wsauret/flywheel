import { tmpdir } from "node:os"
import { describe, expect, test } from "bun:test"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { createWaitActivity } from "../../../../../../src/orchestration/app-service/projections/catalog/wait-activity.js"
import { createFrontendProjection, type SessionChange } from "../../../../../../src/orchestration/app-service/projections/frontend-projection.js"
import type { RuntimeSummaryProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/runtime-summary-projection.js"
import type { SessionEntry } from "../../../../../../src/orchestration/session-store/types.js"
import { chatEntry, durableRow, fakeSessionStore, managerWithSessions, subagentEntry, workflowEntry } from "../../_frontend-projection-fixtures.js"

const flushed = () => Bun.sleep(2)
const parked = { runnerState: "idle", streamPhase: null, waitingOnBackgroundWork: true } as const

/** One chat that waits on `children` agents, among `chats` other chats that each wait on two agents of their own. */
function project(children: number, chats: number) {
  const entries = new Map<string, SessionEntry>()
  const agents = (owner: string, count: number) => Array.from({ length: count }, (_, index) => ({ kind: "agent" as const, name: `Audit ${index + 1}`, sessionId: `${owner}-agent-${index + 1}` }))
  const add = (id: string, count: number) => {
    const work = agents(id, count)
    entries.set(id, chatEntry({ ...parked, description: id, awaitedWork: work }))
    for (const { sessionId } of work) entries.set(sessionId, subagentEntry({ runnerState: "streaming", streamPhase: "generating" }))
  }
  add("parent", children)
  for (let index = 0; index < chats; index++) add(`chat-${index}`, 2)
  const store = fakeSessionStore(entries)
  const manager = managerWithSessions([...entries].flatMap(([id, entry]) => entry.kind === "chat" ? [durableRow(id, { lifecycleState: "active" })] : []))
  return { entries, store, manager }
}

describe("wait activity", () => {
  test("names what a chat waits on: the agent whose activity changed last, else the work that started last, else the count, and nothing once the wait ends", () => {
    const entries = new Map<string, SessionEntry>([
      ["parent", chatEntry({ ...parked, awaitedWork: [{ kind: "agent", sessionId: "a" }, { kind: "agent", sessionId: "b" }] })],
      ["other", chatEntry({ ...parked, awaitedWork: [{ kind: "agent", name: "Audit the feed", sessionId: "c" }, { kind: "command", name: "Run the unit tests" }] })],
      ["a", subagentEntry()], ["b", subagentEntry()], ["c", subagentEntry()],
    ])
    const store = fakeSessionStore(entries)
    const waits = createWaitActivity({ sessionStore: store, stepIntervalMs: 0 })
    const told: string[] = []
    waits.subscribe((ids) => { told.push(...ids) })
    const act = (id: string, step: string | undefined) => { entries.get(id)!.step = step; store.emitChange(id) }

    expect(waits.step("parent")).toBe("Waiting on 2 agents")
    expect(waits.step("other")).toBe("1 agent, 1 command: Run the unit tests")
    act("a", "Reading the watcher tests")
    expect(waits.step("parent")).toBe("2 agents: Reading the watcher tests")
    act("b", "Running the feed tests")
    expect(waits.step("parent")).toBe("2 agents: Running the feed tests")
    // The step of an agent that ends its turn leaves, and the other agent's stands.
    act("b", undefined)
    expect(waits.step("parent")).toBe("2 agents: Reading the watcher tests")
    // No words of one chat's agents reach another chat's row.
    expect(waits.step("other")).toBe("1 agent, 1 command: Run the unit tests")
    expect(told.includes("other")).toBe(false)

    // One agent ends: the registry writes a new list.
    entries.delete("b")
    entries.get("parent")!.awaitedWork = [{ kind: "agent", sessionId: "a" }]
    store.emitChange()
    expect(waits.step("parent")).toBe("1 agent: Reading the watcher tests")
    // The wait ends: the words leave with it, at once.
    told.length = 0
    entries.get("parent")!.awaitedWork = []
    store.emitChange("parent")
    expect(waits.step("parent")).toBeUndefined()
    expect(told).toEqual(["parent"])
    act("a", "A late step")
    expect(waits.step("parent")).toBeUndefined()
    waits.dispose()
  })

  test("a chat's row says its open turn's step, else what it waits on, else Thinking while its turn runs or is about to continue, and nothing at rest", async () => {
    const entries = new Map<string, SessionEntry>([
      ["both", chatEntry({ runnerState: "streaming", streamPhase: "generating", step: "Writing the plan", awaitedWork: [{ kind: "agent", name: "Audit the feed", sessionId: "a" }] })],
      ["waits", chatEntry({ ...parked, awaitedWork: [{ kind: "command" }, { kind: "command" }] })],
      // A parked chat wakes for a turn that holds only a hidden wait call: its turn runs and shows no step.
      ["wakes", chatEntry({ runnerState: "streaming", streamPhase: "tool_executing", awaitedWork: [{ kind: "workflow", workflowId: "w" }, { kind: "agent", sessionId: "x" }] })],
      ["replies", chatEntry({ ...parked, awaitedWork: [{ kind: "reply" }] })],
      ["starts", chatEntry({ runnerState: "streaming", streamPhase: "waiting" })],
      ["rests", chatEntry({ runnerState: "idle", streamPhase: null })],
      ["a", subagentEntry({ step: "Reading the feed encoder" })],
    ])
    const store = fakeSessionStore(entries)
    const waits = createWaitActivity({ sessionStore: store })
    const projection = createFrontendProjection({ projectRoot: tmpdir(), sessionStore: store, manager: managerWithSessions([...entries.keys()].map((id) => durableRow(id))), waitActivity: waits })
    const step = async (id: string) => (await projection.liveCatalogRow(id))?.step
    expect(await step("both")).toBe("Writing the plan")
    expect(await step("waits")).toBe("Waiting on 2 commands")
    expect(await step("wakes")).toBe("Waiting on 1 agent and 1 workflow")
    expect(await step("replies")).toBe("Waiting for message response")
    expect(await step("starts")).toBe("Thinking")
    expect(await step("rests")).toBeUndefined()
    // The turn's step ends with the turn, and the row then says what the chat waits on.
    Object.assign(entries.get("both")!, { ...parked, step: undefined })
    expect(await step("both")).toBe("1 agent: Reading the feed encoder")
    // The awaited work ends before the turn that reads its result starts.
    entries.get("both")!.awaitedWork = []
    store.emitChange("both")
    expect(await step("both")).toBe("Thinking")
    projection.dispose()
    waits.dispose()
  })

  test("the row of an interrupted session names only the agents that still work, and a parent that waits names each child it waits on", async () => {
    const awaitedWork: SessionEntry["awaitedWork"] = [{ kind: "agent", name: "Held", sessionId: "held", interrupted: true }, { kind: "agent", name: "Audit", sessionId: "works" }, { kind: "workflow", name: "Review", workflowId: "workflow", interrupted: true }]
    const entries = new Map<string, SessionEntry>([
      ["parent", chatEntry({ ...parked, awaitedWork })],
      ["works", subagentEntry({ step: "Reading the feed encoder" })], ["held", subagentEntry({ step: "An old step" })], ["member", workflowEntry()],
    ])
    const store = fakeSessionStore(entries)
    const waits = createWaitActivity({ sessionStore: store, stepIntervalMs: 0 })
    expect(waits.step("parent")).toStartWith("3 agents: ")
    // The interrupt changes only the turn.
    entries.get("parent")!.waitingOnBackgroundWork = false
    store.emitChange("parent")
    expect(waits.step("parent")).toBe("1 agent: Reading the feed encoder")
    entries.get("held")!.step = "A late step"
    store.emitChange("held")
    expect(waits.step("parent")).toBe("1 agent: Reading the feed encoder")
    // The Resume of a child changes the list alone.
    entries.get("parent")!.awaitedWork = [awaitedWork[1]!, { kind: "workflow", name: "Review", workflowId: "workflow" }]
    store.emitChange("parent")
    expect(waits.step("parent")).toBe("2 agents: Reading the feed encoder")
    entries.get("parent")!.awaitedWork = [awaitedWork[0]!]
    store.emitChange("parent")
    expect(waits.step("parent")).toBeUndefined()
    waits.dispose()
  })

  test("a row that said Thinking after its wait drops the words when the chat comes to rest without another turn", async () => {
    const entries = new Map<string, SessionEntry>([["parent", chatEntry({ ...parked, awaitedWork: [{ kind: "command" }] })]])
    const store = fakeSessionStore(entries)
    const waits = createWaitActivity({ sessionStore: store })
    const projection = createFrontendProjection({ projectRoot: tmpdir(), sessionStore: store, manager: managerWithSessions([durableRow("parent")]), waitActivity: waits, maxSnapshotHz: 1_000_000 })
    const steps: (string | undefined)[] = []
    const unsubscribe = projection.subscribe((changes) => { for (const change of changes) if (change.kind !== "removed") steps.push(change.row.step) })
    try {
      await flushed()
      entries.get("parent")!.awaitedWork = []
      store.emitChange("parent")
      await flushed()
      expect(steps.at(-1)).toBe("Thinking")
      entries.get("parent")!.waitingOnBackgroundWork = false
      store.emitChange("parent")
      await flushed()
      expect(steps.at(-1)).toBeUndefined()
    } finally {
      unsubscribe()
      projection.dispose()
      waits.dispose()
    }
  })

  test("counts the running agents of an awaited workflow, and names the workflow while none runs", () => {
    const entries = new Map<string, SessionEntry>([["parent", chatEntry({ ...parked, awaitedWork: [{ kind: "workflow", name: "Review the change", workflowId: "workflow" }] })]])
    const store = fakeSessionStore(entries)
    const waits = createWaitActivity({ sessionStore: store, stepIntervalMs: 0 })
    expect(waits.step("parent")).toBe("1 workflow: Review the change")
    for (const id of ["w1", "w2", "w3"]) { entries.set(id, workflowEntry()); store.emitChange(id) }
    expect(waits.step("parent")).toBe("3 agents: Review the change")
    entries.get("w2")!.step = "Reading the reviewer brief"
    store.emitChange("w2")
    expect(waits.step("parent")).toBe("3 agents: Reading the reviewer brief")
    entries.delete("w2")
    store.emitChange()
    expect(waits.step("parent")).toBe("2 agents: Review the change")
    waits.dispose()
  })

  test("a row changes at most once in the interval, however often its agents change, and ends on the newest words", async () => {
    const { entries, store } = project(20, 0)
    let now = 1_000
    const waits = createWaitActivity({ sessionStore: store, stepIntervalMs: 20, now: () => now })
    let told = 0
    waits.subscribe(() => { told++ })
    // The row has rested for the interval since its first words.
    now += 20
    for (let change = 0; change < 200; change++) {
      const agent = `parent-agent-${(change % 20) + 1}`
      entries.get(agent)!.step = `Step ${change}`
      store.emitChange(agent)
      now += 0.05
    }
    // The first change shows at once, and the other 199 wait for one timer.
    expect(told).toBe(1)
    expect(waits.step("parent")).toBe("20 agents: Step 0")
    now += 20
    await Bun.sleep(25)
    expect(told).toBe(2)
    expect(waits.step("parent")).toBe("20 agents: Step 199")
    waits.dispose()
  })

  test("an awaited agent or a waiting chat that leaves the store within the second leaves no words and no later publication", async () => {
    const entries = new Map<string, SessionEntry>([
      ["parent", chatEntry({ ...parked, awaitedWork: [{ kind: "agent", sessionId: "a" }, { kind: "agent", sessionId: "b" }] })],
      ["other", chatEntry({ ...parked, awaitedWork: [{ kind: "agent", sessionId: "c" }] })],
      ["a", subagentEntry()], ["b", subagentEntry()], ["c", subagentEntry()],
    ])
    const store = fakeSessionStore(entries)
    // The test moves the clock, so a slow host cannot pass the interval between two changes.
    let now = 0
    const waits = createWaitActivity({ sessionStore: store, stepIntervalMs: 15, now: () => now })
    now += 15
    const told: string[] = []
    waits.subscribe((ids) => { told.push(...ids) })
    const act = (id: string, step: string) => { entries.get(id)!.step = step; store.emitChange(id) }
    act("a", "Reading the watcher tests")
    act("c", "Reading the feed")
    // The first change of each row shows at once, and the second waits for the row's timer.
    act("a", "Running the watcher tests")
    act("c", "Running the feed")
    expect(told).toEqual(["parent", "other"])

    // The agent leaves while the chat still waits: the timer publishes the row without its words.
    entries.delete("a")
    // The other chat leaves with its timer pending: its row ends now, and the timer never fires.
    entries.delete("other")
    store.emitChange()
    expect(waits.step("other")).toBeUndefined()
    expect(told).toEqual(["parent", "other", "other"])
    await Bun.sleep(25)
    expect(waits.step("parent")).toBe("Waiting on 2 agents")
    expect(told).toEqual(["parent", "other", "other", "parent"])
    // An agent that outlives its chat reaches no row.
    act("c", "A late step")
    await Bun.sleep(25)
    expect(told).toHaveLength(4)
    expect(waits.step("other")).toBeUndefined()
    waits.dispose()
  })

  // Work count (AGENTS.md section 7): one activity change of one agent costs the same reads
  // with 1, 5 or 20 agents under its chat and with 10 or 300 listed chats that wait on agents of their own.
  test("one agent's change costs no durable read and a fixed number of store reads, for any number of agents and chats", async () => {
    const counts: { children: number; chats: number; durable: number; storeGets: number; storeSweeps: number; rowsProjected: number; changes: number }[] = []
    for (const chats of [10, 300]) for (const children of [1, 5, 20]) {
      const { entries, store, manager } = project(children, chats)
      const countedStore = countStateRequests(store)
      const countedManager = countStateRequests(manager)
      const projected: string[] = []
      const summaries: RuntimeSummaryProjection = { admit: async () => {}, view: (id) => { projected.push(id); return { totalsLoading: true } }, subscribe: () => () => {}, settled: async () => {}, dispose() {} }
      const waits = createWaitActivity({ sessionStore: countedStore.reader, stepIntervalMs: 0 })
      const projection = createFrontendProjection({ projectRoot: tmpdir(), sessionStore: countedStore.reader, manager: countedManager.reader, summaries, waitActivity: waits, maxSnapshotHz: 1_000_000 })
      const batches: SessionChange[][] = []
      const unsubscribe = projection.subscribe((changes) => { batches.push([...changes]) })
      await flushed()
      // The first change of the chat's row adds it to the diff, with its metadata read.
      entries.get("parent-agent-1")!.step = "Warm"
      store.emitChange("parent-agent-1")
      await flushed()
      countedStore.take(); countedManager.take(); projected.length = 0; batches.length = 0

      const CHANGES = 10
      for (let change = 0; change < CHANGES; change++) {
        const agent = `parent-agent-${(change % children) + 1}`
        entries.get(agent)!.step = `Reading file ${change}`
        store.emitChange(agent)
        await flushed()
      }
      const storeRequests = countedStore.take()
      counts.push({
        children, chats,
        durable: countedManager.take().length / CHANGES,
        storeGets: storeRequests.filter(({ method }) => method === "get" || method === "has").length / CHANGES,
        storeSweeps: storeRequests.filter(({ method }) => method === "allIds").length,
        rowsProjected: projected.length / CHANGES,
        changes: batches.flat().length / CHANGES,
      })
      expect(batches.flat().every((change) => change.kind === "updated" && change.row.id === "parent")).toBe(true)
      expect(batches.flat().at(-1)).toMatchObject({ row: { step: `${children} agent${children === 1 ? "" : "s"}: Reading file ${CHANGES - 1}` } })
      unsubscribe()
      waits.dispose()
    }
    const [first, ...rest] = counts
    for (const count of rest) expect({ ...count, children: 0, chats: 0 }).toEqual({ ...first!, children: 0, chats: 0 })
    expect(first).toMatchObject({ durable: 0, storeSweeps: 0, rowsProjected: 1, changes: 1 })
  })
})
