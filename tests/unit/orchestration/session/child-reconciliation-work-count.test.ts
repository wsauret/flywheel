import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { readChildCompletionConversation } from "../../../../src/orchestration/session/control/children/child-completion-conversation"
import { holdChildReconciliationIndex, readChildReconciliationChanges } from "../../../../src/orchestration/session/control/children/child-reconciliation-index"
import { heldProjection } from "../../../../src/infra/substrate/projection/projection-registry"
import { reconcileChildSessionCompletions } from "../../../../src/orchestration/session/control/children/child-session-reconciliation"
import { recordChildWorkflowStop } from "../../../../src/orchestration/session/control/children/child-workflow-result"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { parseSessionRuntimeFact } from "../../../../src/orchestration/session/runtime-facts/session-runtime-event-types"
import { extractToolContentFact } from "../../../../src/infra/substrate/runtime-facts/tool-content-extraction"
import { TOOL_CONTENT_INLINE_MAX_BYTES } from "../../../../src/infra/substrate/runtime-facts/tool-content"
import { buildHandoffWrittenFact } from "../../../../src/workflows/output-contract/facts"
import { readTerminalHandoff } from "../../../../src/workflows/vm/recovery/workflow-completion"
import { parseWorkflowRunFact } from "../../../../src/workflows/run/run-facts"
import { readWorkflowControl } from "../../../../src/workflows/vm/recovery/recovery-fold"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { countStateRequests, factsRead } from "../../../helpers/state-requests"
import { addSubagentChild, addWorkflowChild, reconcileChatLaunchedWorkflowCompletions, recordTerminalResult, replaceWorkflowState, setupWorkflowParent } from "./_child-session-reconciliation-fixtures"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { buildDurableSubagentCreated, buildSubagentCompleted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { installedChildSessionHistory } from "../../../../src/orchestration/session/control/module-session-operations"
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work"
import { registerLiveSessionControl, registerLiveWorkflowControl } from "../../../../src/orchestration/session/control/live-session-control"

const temporaryDirectory = temporaryDirectories()
const stores: LocalSqliteEventStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
// The scale tests below write dozens of children through synchronous SQLite
// before they count one sweep. That setup takes about a second on an idle
// machine and has taken over 7 s on a contended 4-CPU runner, past Bun's 5 s
// default. They assert request counts, never time, so a wide deadline only
// stops a slow machine from failing them.
const scaleSetupTimeoutMs = 30_000

// A fresh reader models a reopen. All writes and reads use the same connection.
function openStore() {
  const store = createSqliteEventStore(":memory:")
  stores.push(store)
  return store
}

async function setup(status: "completed" | "failed" | "paused" = "completed", suffix = "") {
  const projectRoot = temporaryDirectory("child-reconciliation-cost-")
  const store = openStore()
  return { ...await setupWorkflowParent(store, projectRoot, status, suffix, {}), projectRoot }
}

describe("child reconciliation work", () => {
  test.each(["chat", "nested"] as const)("unchanged %s sweeps do not reoffer actively owned completion holds", async (parentKind) => {
    const costs: number[][] = []
    for (const children of [2, 20]) {
      const { store, writer, parentSessionId, projectRoot } = await setup("paused", `-held-${children}`)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      let offers = 0
      let callbacks = 0
      let writes = 0
      const registry = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: async () => { offers += 1; await new Promise<void>(() => {}) } })
      const unregister = registerLiveSessionControl(counter.reader, {
        sessionId: parentSessionId, state: async () => "running", deliver: async () => ({ status: "delivered", startsTurn: false }),
        ...(parentKind === "chat" ? { backgroundTasks: registry } : { member: { workflowId: `parent-workflow-${children}`, backgroundTasks: registry, modules: async () => undefined, compact: async () => false, interrupt: async () => false, releaseForegroundBash: () => false, transferForegroundForReplacement: async () => {}, terminateBackgroundWork: () => false } }),
        notify: async (notification) => { offers += 1; await counter.reader.aggregateSeq(`session:${parentSessionId}`); await writer.putInFlight(parentSessionId, "chat.queued_background_notification", notification.key ?? "notice", { conversationId: "conversation", text: notification.text }); writes += 1; return true },
      })
      const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot, deliverNotification: async () => { callbacks += 1; return false } }
      try {
        for (let i = 0; i < children; i += 1) {
          await addSubagentChild(store, writer, projectRoot, parentSessionId, `conversation-held-${children}`, i, "completed")
          await reconcileChildSessionCompletions(input)
        }
        offers = 0
        writes = 0
        const sweeps: number[] = []
        for (let i = 0; i < 3; i += 1) {
          counter.take()
          await reconcileChildSessionCompletions(input)
          sweeps.push(counter.take().length)
        }
        expect(offers).toBe(0)
        expect(callbacks).toBe(0)
        expect(writes).toBe(0)
        costs.push(sweeps)
      } finally { unregister() }
    }
    expect(costs[1]).toEqual(costs[0])
  }, scaleSetupTimeoutMs)
  test("control advances after workflow renames without folding prior settings history", async () => {
    for (const length of [2, 40]) {
      const { store } = await setup("paused", `-control-${length}`)
      const childSessionId = `child-control-${length}`
      const registered = store.read({ aggregateId: `workflow:${childSessionId}`, types: ["workflow.run.registered"] })[0]
      if (!registered) throw new Error("missing registration")
      const fact = parseWorkflowRunFact({ type: registered.type, version: registered.version, actor: registered.actor, payload: registered.payload })
      if (fact.type !== "workflow.run.registered") throw new Error("wrong registration")
      const rename = (i: number) => store.append({
        aggregateId: `workflow:${childSessionId}`, sessionId: childSessionId, timestamp: Date.now(),
        ...parseWorkflowRunFact({
          type: "workflow.run.settings.updated", version: 1, actor: "flywheel",
          payload: { settings: { ...fact.payload.settings, label: `Name ${i}` }, labelSource: "user" },
        }),
      })
      for (let i = 0; i < length; i += 1) rename(i)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      await readWorkflowControl(counter.reader, childSessionId)
      counter.take()
      rename(length)
      expect((await readWorkflowControl(counter.reader, childSessionId)).aggregateSeq).toBe(store.aggregateSeq(`workflow:${childSessionId}`) + 1)
      expect(factsRead(counter.take())).toBe(1)
    }
  })

  test("stopped workflow handoff reads advance without prior output history", async () => {
    for (const count of [2, 40]) {
      const { store } = await setup("paused", `-outputs-${count}`)
      const sessionId = `child-outputs-${count}`
      const append = (i: number) => store.append({
        ...buildHandoffWrittenFact({ attemptId: `step-${i}`, agentName: `Step ${i}`, definitionId: "work", workflowDefinitionId: "workflow", content: { summary: `output ${i}` } }),
        aggregateId: `workflow:${sessionId}`, sessionId, timestamp: Date.now(),
      })
      for (let i = 0; i < count; i += 1) append(i)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      await readTerminalHandoff(counter.reader, sessionId)
      counter.take()
      append(count)
      expect((await readTerminalHandoff(counter.reader, sessionId))?.content).toEqual({ summary: `output ${count}` })
      expect(factsRead(counter.take())).toBe(1)
    }
  })

  test("completion validation reads only newly appended parent conversation facts", async () => {
    for (const length of [2, 40]) {
      const { store, writer, parentSessionId, conversationId } = await setup("completed", `-history-${length}`)
      const tree = await tryOpenConversationTree({ store: asAsyncEventReadSurface(store), writer, sessionId: parentSessionId, conversationId })
      if (!tree) throw new Error("missing parent")
      for (let i = 0; i < length; i += 1) await tree.appendMessage({ kind: "user", content: `message ${i}` })
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const input = { reader: counter.reader, projectionReader: counter.reader, writer }
      const first = await readChildCompletionConversation({ input }, parentSessionId, conversationId)
      first?.dispose()
      counter.take()
      await tree.appendMessage({ kind: "user", content: "new message" })
      const next = await readChildCompletionConversation({ input }, parentSessionId, conversationId)
      expect((await next?.getState())?.leafId).toBe(await tree.getLeafId())
      next?.dispose()
      tree.dispose()
      // The tree's one fold both validates and serves the conversation.
      expect(factsRead(counter.take())).toBe(1)
    }
  })

  test("the first sweep and its held batches do not grow with unrelated workspace history", async () => {
    const costs: Array<{ requests: number; facts: number; held: number }> = []
    for (const unrelated of [2, 60]) {
      const { store, writer, parentSessionId, projectRoot } = await setup("completed", `-seed-${unrelated}`)
      for (let i = 0; i < unrelated; i += 1) {
        store.append({ aggregateId: `session:unrelated-${unrelated}`, sessionId: `unrelated-${unrelated}`, timestamp: Date.now(), type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: `unrelated-${i}` } })
        store.append({ aggregateId: `workflow:unrelated-${unrelated}`, sessionId: `unrelated-${unrelated}`, timestamp: Date.now(), type: "queue.mutated", version: 1, actor: "flywheel", payload: { index: i } })
      }
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
      await reconcileChildSessionCompletions(input)
      const first = counter.take()
      const { index } = await readChildReconciliationChanges(counter.reader, parentSessionId)
      costs.push({ requests: first.length, facts: factsRead(first), held: index.pending.facts.length + index.pending.workflowIds.size })
    }
    expect(costs[1]).toEqual(costs[0])
  })

  // Version 3 is the current result shape, which the writer stores as
  // version 4 when its text moves to content rows.
  test("advances past a parent result whose text is stored in content rows", async () => {
    const version = 3
    const { store, writer, parentSessionId, projectRoot } = await setup("completed", `-reference-${version}`)
    const input = { parentSessionId, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, projectRoot }
    await reconcileChildSessionCompletions(input)
    const large = extractToolContentFact(parseSessionRuntimeFact({
      type: "tool.result.recorded", version, actor: "flywheel",
      payload: { toolUseId: "read-tool", outcome: "ok", details: { displayContent: "x".repeat(TOOL_CONTENT_INLINE_MAX_BYTES * 2) } },
    }))
    expect(large.contentRows).toHaveLength(1)
    expect<number>(large.fact.version).toBe(version + 1)
    store.append(prepareSessionFactAppend(parentSessionId, large.fact, large.contentRows))

    await reconcileChildSessionCompletions(input)
  })

  test("a reopened parent's first sweep costs the same requests for 4 and 80 subagent children and any history", async () => {
    const costs: Array<{ first: number; changed: number; changedFacts: number }> = []
    for (const children of [4, 80]) {
      for (const history of [2, 40]) {
        const projectRoot = temporaryDirectory("child-reconciliation-reopen-")
        const store = openStore()
        const writer = asAsyncEventWriter(store)
        const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
        const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
        const tree = await tryOpenConversationTree({ store: asAsyncEventReadSurface(store), writer, sessionId: parentSessionId, conversationId: "parent-conversation" })
        if (!tree) throw new Error("missing parent")
        for (let i = 0; i < history; i += 1) await tree.appendMessage({ kind: "user", content: `message ${i}` })
        tree.dispose()
        const statuses = ["paused", "created", "completed", "completed"] as const
        for (let i = 0; i < children; i += 1) await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", i, statuses[i % statuses.length] ?? "completed", history)
        // The parent's earlier owner settled every finished child.
        await reconcileChildSessionCompletions({ parentSessionId, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer })
        // A reopen in a new process: nothing is held for this reader yet.
        const counter = countStateRequests(asAsyncEventReadSurface(store))
        const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
        await reconcileChildSessionCompletions(input)
        const first = counter.take().length
        const childWriter = createSessionFactWriter({ sessionId: "child-1", writer: asAsyncEventWriter(store) })
        await childWriter.record(buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "Reviewed.", durationMs: 1 }))
        childWriter.dispose()
        counter.take()
        expect((await reconcileChildSessionCompletions(input)).reconciledCount).toBe(1)
        const changed = counter.take()
        costs.push({ first, changed: changed.length, changedFacts: factsRead(changed) })
      }
    }
    const [base] = costs
    expect(costs).toEqual(costs.map(() => base ?? { first: 0, changed: 0, changedFacts: 0 }))
  }, scaleSetupTimeoutMs)

  test("a script's child costs the same when it ends and when its call gets a result, for any count of siblings and any history of the child", async () => {
    const owner = installedChildSessionHistory()
    const readRuns = owner.readParentReconciliationRuns
    const runs: number[] = []
    using _runReads = spyOn(owner, "readParentReconciliationRuns").mockImplementation(async (...args) => {
      const byChild = await readRuns(...args)
      runs.push(...[...byChild.values()].map((read) => read.runs.length))
      return byChild
    })
    const costs: unknown[] = []
    for (const [children, history] of [[3, 2], [30, 2], [3, 40]] as const) {
      const projectRoot = temporaryDirectory("child-reconciliation-script-")
      const store = openStore()
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
      for (let i = 0; i < children; i += 1) await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", i, "created", 0, "script")
      const append = (sessionId: string, fact: ReturnType<typeof buildSubagentCompleted>, timestamp = Date.now()) => store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp, ...fact })
      const completed = (childRunId: string) => buildSubagentCompleted({ childRunId, status: "completed", isError: false, content: "Reviewed.", durationMs: 1 })
      // The earlier runs of each child that ends below.
      for (const child of ["child-0", "child-1"]) for (let i = 0; i < history; i += 1) {
        const childRunId = `${child}-earlier-${i}`
        append(child, buildDurableSubagentCreated({
          childSessionId: child, childRunId, conversationId: child.replace("child", "conversation"), parentSessionId, parentConversationId: "parent-conversation", parentToolCallId: "an-earlier-call",
          persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
          admittedModuleIds: [], skillsRevision: 1, tools: [], executionCwd: projectRoot, budget: { maxTurns: 4, maxTokens: 1_000 }, parentDepth: 0, description: "Review",
        }), i + 1)
        append(child, completed(childRunId), i + 1)
      }
      const settled: string[] = []
      const counter = countStateRequests<AsyncEventStateReadSurface>({ ...asAsyncEventReadSurface(store), settleBefore: async (ids) => { settled.push(...ids) } })
      const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, deliverNotification: async () => true }
      const release = holdChildReconciliationIndex(counter.reader, parentSessionId)
      const notices = () => store.readInFlight(parentSessionId, "chat.queued_background_notification").length
      /** What one sweep costs after one change. */
      const sweep = async () => {
        settled.length = 0
        runs.length = 0
        counter.take()
        await reconcileChildSessionCompletions(input)
        const requests = counter.take()
        return { settled: [...settled], requests: requests.length, facts: factsRead(requests), runs: [...runs], notices: notices() }
      }
      try {
        await sweep()
        const cost = []
        // The script waits for each child, so no end reaches the conversation.
        for (const n of [0, 1]) {
          append(`child-${n}`, completed(`run-${n}`))
          cost.push(await sweep())
        }
        // It took the first result, and it was cut before it took the second.
        const calls = createSessionFactWriter({ sessionId: parentSessionId, writer })
        for (const [n, outcome] of [[0, "ok"], [1, "interrupted"]] as const) {
          await calls.record({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: `script#${n}`, outcome, parentToolUseId: "script" } })
          cost.push(await sweep())
        }
        calls.dispose()
        expect(cost.map((each) => each.notices)).toEqual([0, 0, 0, 1])
        expect(cost.map((each) => each.settled)).toEqual([0, 1, 0, 1].map((n) => ["parent", `child-${n}`]))
        costs.push(cost)
      } finally { release() }
    }
    const [base] = costs
    expect(costs).toEqual(costs.map(() => base))
  }, scaleSetupTimeoutMs)

  test("sends over sibling parents read only this parent's members, and a send with no change runs no pass", async () => {
    const children = 2
    const costs: Array<{ idle: string[][]; changed: number; changedFacts: number }> = []
    for (const siblings of [2, 20]) {
      const projectRoot = temporaryDirectory("child-reconciliation-siblings-")
      const store = openStore()
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      for (let p = 0; p <= siblings; p += 1) {
        const id = await manager.createChat({ id: `parent-${p}`, conversationId: `parent-conversation-${p}`, name: "Parent" })
        for (let k = 0; k < children; k += 1) await addSubagentChild(store, writer, projectRoot, id, `parent-conversation-${p}`, p * children + k, "created")
        if (p > 0) await addWorkflowChild(store, projectRoot, id, `workflow-${p}`, `workflow-tool-${p}`, "Work")
      }
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const input = { parentSessionId: "parent-0", reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
      const release = holdChildReconciliationIndex(counter.reader, "parent-0")
      try {
        await reconcileChildSessionCompletions(input)
        const idle: string[][] = []
        for (let round = 0; round < 3; round += 1) {
          for (let p = 1; p <= siblings; p += 1) {
            store.append({ aggregateId: `session:child-${p * children}`, sessionId: `child-${p * children}`, timestamp: Date.now(), ...buildSubagentCompleted({ childRunId: `run-${p * children}-${round}`, status: "completed", isError: false, content: "Reviewed.", durationMs: 1 }) })
            store.append({ aggregateId: `workflow:workflow-${p}`, sessionId: `workflow-${p}`, timestamp: Date.now(), type: "queue.mutated", version: 1, actor: "flywheel", payload: { index: round } })
          }
          counter.take()
          expect(await reconcileChildSessionCompletions(input)).toMatchObject({ reconciledCount: 0, workflowAggregateReads: 0 })
          const requests = counter.take()
          expect(factsRead(requests)).toBe(0)
          // The member catch-up of this parent and its own children, the
          // binding cursor, and one read of the held notifications: no
          // sibling's member and no per-aggregate read of a pass.
          expect(requests.filter(({ method }) => method === "readInFlight")).toHaveLength(1)
          expect(requests.every(({ method, query }) => method === "capturePosition" || method === "readInFlight" || (method === "readPage" && query?.aggregateId === undefined))).toBe(true)
          expect(requests.flatMap(({ method, query }) => method === "readPage" && query?.aggregateIds ? [query.aggregateIds] : [])).toEqual([["session:parent-0", "session:child-0", "session:child-1"]])
          idle.push(requests.map(({ method }) => method))
        }
        // One of this parent's children completes: the next send settles it.
        const childWriter = createSessionFactWriter({ sessionId: "child-1", writer })
        await childWriter.record(buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "Reviewed.", durationMs: 1 }))
        childWriter.dispose()
        counter.take()
        expect((await reconcileChildSessionCompletions(input)).reconciledCount).toBe(1)
        const changed = counter.take()
        costs.push({ idle, changed: changed.length, changedFacts: factsRead(changed) })
      } finally { release() }
    }
    expect(costs[1]).toEqual(costs[0])
  }, scaleSetupTimeoutMs)

  test("a held parent's index and runs outlive registry churn until its last owner releases them, and an unheld one's do not", async () => {
    const costs: Array<{ requests: number; facts: number }> = []
    // Each child adds a launching call to the parent, so the larger parent
    // also has the longer history.
    for (const children of [4, 40]) {
      const projectRoot = temporaryDirectory("child-reconciliation-held-")
      const store = openStore()
      const writer = asAsyncEventWriter(store)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentSessionId = await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
      for (let i = 0; i < children; i += 1) await addSubagentChild(store, writer, projectRoot, parentSessionId, "parent-conversation", i, "created")
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
      /** Whether the parent's next sweep is a first sweep after a finished
       *  sweep and the owners of many other parents that pass through the
       *  registry's families. */
      const coldAfterChurn = async (round: number) => {
        await reconcileChildSessionCompletions(input)
        for (let i = 0; i < 80; i += 1) {
          heldProjection(counter.reader, `child-reconciliation:other-${round}-${i}`, () => ({}))
          heldProjection(counter.reader, `subagent-parent-runs:other-${round}-${i}`, () => ({}))
        }
        return (await readChildReconciliationChanges(counter.reader, parentSessionId)).first
      }
      // A sweep of a parent that no owner holds, such as recovery's, keeps
      // nothing past the registry's bound.
      expect(await coldAfterChurn(0)).toBe(true)
      const releaseActor = holdChildReconciliationIndex(counter.reader, parentSessionId)
      const releaseChild = holdChildReconciliationIndex(counter.reader, parentSessionId)
      expect(await coldAfterChurn(1)).toBe(false)
      counter.take()
      await reconcileChildSessionCompletions(input)
      const idle = counter.take()
      expect(factsRead(idle)).toBe(0)
      expect(idle.length).toBeLessThanOrEqual(5)
      // One child completes after the churn: the held runs owner folds only
      // that child's new fact, not the parent's history and every child's runs.
      const childWriter = createSessionFactWriter({ sessionId: "child-1", writer })
      await childWriter.record(buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "Reviewed.", durationMs: 1 }))
      childWriter.dispose()
      counter.take()
      expect((await reconcileChildSessionCompletions(input)).reconciledCount).toBe(1)
      const changed = counter.take()
      costs.push({ requests: changed.length, facts: factsRead(changed) })
      // A release is idempotent, and the index stays while any owner holds it.
      // The registry builds the probe only for a runs owner that it evicted.
      const evicted = () => {
        const probe = {}
        return heldProjection(counter.reader, `subagent-parent-runs:${parentSessionId}`, () => probe) === probe
      }
      releaseActor()
      releaseActor()
      expect(await coldAfterChurn(2)).toBe(false)
      expect(evicted()).toBe(false)
      releaseChild()
      expect(await coldAfterChurn(3)).toBe(true)
      // The last release removes the runs pin, so churn evicts the owner too.
      expect(evicted()).toBe(true)
    }
    expect(costs[1]).toEqual(costs[0])
  }, scaleSetupTimeoutMs)

  /** Sweeps the parent of a completed workflow, after `prepare`, with a
   *  reader that holds nothing yet, as a reopen in a new process does. */
  async function reopen(suffix: string, prepare: (fixture: Awaited<ReturnType<typeof setup>>, reader: AsyncEventStateReadSurface) => Promise<void>) {
    // A Cancel settles only a workflow that is not final, such as a failed one.
    const fixture = await setup(suffix === "-stopped" ? "failed" : "completed", suffix)
    const { store, writer, parentSessionId } = fixture
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    await prepare(fixture, counter.reader)
    counter.take()
    const result = await reconcileChildSessionCompletions({ parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer })
    return { result, workflowFacts: factsRead(counter.take().filter((request) => request.aggregateId === `workflow:child${suffix}`)) }
  }

  /** The parent's earlier owner settled the call and committed the completion. */
  async function deliver({ store, writer, parentSessionId }: Awaited<ReturnType<typeof setup>>) {
    await reconcileChatLaunchedWorkflowCompletions({ parentSessionId, reader: store, writer })
  }

  test("a reopened parent reads no history of a workflow whose completion it already holds", async () => {
    const { result, workflowFacts } = await reopen("-delivered", deliver)
    expect(result).toMatchObject({ reconciledCount: 0, workflowAggregateReads: 0, durableTerminalChildSessionIds: ["child-delivered"] })
    // The run record's registration, and no fact after the result.
    expect(workflowFacts).toBe(1)
  })

  test.each([
    ["the parent holds no completion entry", "-no-entry"],
    ["the workflow runs in this process", "-live"],
    ["the workflow ran after its result", "-resumed"],
    ["a Stop settled the call", "-stopped"],
  ] as const)("a reopened parent reads the workflow's history when %s", async (_condition, suffix) => {
    const { result } = await reopen(suffix, async (fixture, reader) => {
      const { store, writer, parentSessionId, toolUseId, description } = fixture
      if (suffix === "-no-entry") {
        await recordTerminalResult(store, parentSessionId, toolUseId, "Completed.")
        return
      }
      await deliver(fixture)
      if (suffix === "-live") {
        registerLiveWorkflowControl(reader, {
          kind: "workflow", workflowId: `child${suffix}`, handBackMember: async () => undefined, memberHost: async () => undefined,
          state: async () => "between_steps", deliver: async () => ({ status: "refused", reason: "settled" }), notify: async () => false,
        })
      }
      if (suffix === "-resumed") await replaceWorkflowState(store, `child${suffix}`, description, "completed")
      if (suffix === "-stopped") {
        await recordChildWorkflowStop({
          parentSessionId, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer, childSessionId: `child${suffix}`, toolUseId,
          workflowDefinitionId: "workflow", stoppedBy: "person",
        })
      }
    })
    expect(result.workflowAggregateReads).toBeGreaterThan(0)
  })

  test("reconciliation advances only changed children regardless of siblings or retained history", async () => {
    const costs: Array<{ requests: number; facts: number }> = []
    for (const siblings of [2, 20]) {
      const { store, writer, parentSessionId, projectRoot } = await setup("completed", `-cost-${siblings}`)
      for (let i = 0; i < siblings; i += 1) {
        await addWorkflowChild(store, projectRoot, parentSessionId, `cost-${siblings}-${i}`, `cost-tool-${siblings}-${i}`, "Work")
      }
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const input = { parentSessionId, reader: counter.reader, projectionReader: counter.reader, writer, projectRoot }
      await reconcileChildSessionCompletions(input)
      await reconcileChildSessionCompletions(input)
      counter.take()
      await reconcileChildSessionCompletions(input)
      const idle = counter.take()
      expect(factsRead(idle)).toBe(0)
      expect(idle.length).toBeLessThanOrEqual(5)
      await recordChildWorkflowStop({
        ...input, childSessionId: `cost-${siblings}-0`, toolUseId: `cost-tool-${siblings}-0`,
        workflowDefinitionId: "workflow", stoppedBy: "person",
      })
      counter.take()
      await reconcileChildSessionCompletions(input)
      const changed = counter.take()
      costs.push({ requests: changed.length, facts: factsRead(changed) })
    }
    expect(costs[1]).toEqual(costs[0])
  })
})
