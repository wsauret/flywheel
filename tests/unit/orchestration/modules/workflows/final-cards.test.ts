import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Schema } from "effect"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { attachProjectionFoldCache, openProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { contentEvidence } from "../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { extractToolContentFact } from "../../../../../src/infra/substrate/runtime-facts/tool-content-extraction.js"
import type { SessionToolSummaryReader } from "../../../../../src/orchestration/module-contract/module-seams.js"
import { createWorkflowToolSummaryReader } from "../../../../../src/orchestration/modules/workflows/history/tool-summary.js"
import * as runEvidence from "../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { childSessionResultFact } from "../../../../../src/orchestration/session/control/children/child-session-completion.js"
import { recordChildWorkflowStop } from "../../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { createSessionManager, type SessionManager } from "../../../../../src/orchestration/session/manager.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { readToolExecution, TOOL_EXECUTION_FACT_TYPES } from "../../../../../src/orchestration/session/runtime-facts/tool-execution-projection.js"
import { BUDGET_FACT_TYPES } from "../../../../../src/orchestration/session/runtime-facts/budget-projection.js"
import { SESSION_DURATION_FACT_TYPES } from "../../../../../src/orchestration/session/runtime-facts/session-duration-projection.js"
import { EPISODE_EVIDENCE_FACT_TYPES } from "../../../../../src/orchestration/session-store/duration.js"
import { WorkflowSessionFactSchema } from "../../../../../src/workflows/vm/facts/session-facts.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { holdingHost, trackedSaves } from "../../../../helpers/fold-cache-hosts.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { memberCreated, usageFact } from "../../../../fixtures/session-summary-history.js"
import { terminalWorkflowFacts } from "../../session/_child-session-reconciliation-fixtures.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const tmp = temporaryDirectories()
let store: LocalSqliteEventStore
let manager: SessionManager
let root: string

beforeEach(() => {
  root = tmp("workflow-final-cards-")
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  manager = createSessionManager({ ...projectFolders(root), executionCwd: root, store })
})
afterEach(() => { store.close() })

describe("final workflow cards", () => {
  /** A chat that launched `count` workflows. Each one completed with two
   *  members that each made one call, and its launching call holds its
   *  result. */
  async function parentWithCompletedWorkflows(count: number, parentId = "final-parent") {
    const parent = await manager.createChat({ id: parentId, conversationId: `${parentId}-conversation`, name: "Parent" })
    const writer = asAsyncEventWriter(store)
    const launches: { readonly workflowId: string; readonly toolUseId: string }[] = []
    for (let index = 0; index < count; index++) {
      const workflowId = `${parentId}-workflow-${index}`
      const toolUseId = `${parentId}-tool-${index}`
      const input = { source: { kind: "path", path: "workflow.workflow.yaml" }, summary: "Review", description: "Review" }
      const facts = createSessionFactWriter({ sessionId: parent, writer })
      await facts.record({
        type: "tool.input.completed", version: 2, actor: "agent",
        payload: { toolUseId, providerCallId: toolUseId, providerToolName: "workflow", toolName: "workflow", input, ...inputEvidence(JSON.stringify(input)), executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request" },
      })
      facts.dispose()
      await manager.publishWorkflow({
        id: workflowId, description: "Review", workflowDefinitionId: "workflow", initialRoles: {},
        launchedFrom: { parentSessionId: parent, conversationId: `${parentId}-conversation`, workflowDefinitionId: "workflow", toolUseId, description: "Review" },
        facts: terminalWorkflowFacts("Review", "completed").map((fact) => Schema.decodeUnknownSync(WorkflowSessionFactSchema)(fact)),
      })
      for (const member of [`${workflowId}-a`, `${workflowId}-b`]) {
        for (const { position: _position, id: _id, seq: _seq, ...fact } of [memberCreated(member, workflowId, workflowId), usageFact(0, member, `${member}-usage`)]) store.append(fact)
        store.append({
          aggregateId: `session:${member}`, sessionId: member, timestamp: 1, actor: "agent", type: "tool.input.completed", version: 2,
          payload: { toolUseId: `${member}-call`, providerCallId: `${member}-call`, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
        })
      }
      store.append({ aggregateId: `workflow:${workflowId}`, sessionId: workflowId, type: "workflow.completed", version: 1, timestamp: 5, actor: "flywheel", payload: {} })
      const tool = await readToolExecution(asAsyncEventReadSurface(store), parent, toolUseId)
      if (!tool) throw new Error("expected the launching call")
      const { fact, contentRows } = extractToolContentFact(childSessionResultFact(tool, "Workflow completed.", "ok"))
      await writer.appendBatch([prepareSessionFactAppend(parent, fact, contentRows)])
      launches.push({ workflowId, toolUseId })
    }
    return { parent, launches }
  }

  /** The evidence fields of a call input, from its serialized text. */
  function inputEvidence(text: string) {
    const { bytes, sha256, preview } = contentEvidence(text)
    return { inputBytes: bytes, inputSha256: sha256, inputPreview: preview }
  }

  /** Measures every card of a replay, as a client that draws them does, and
   *  returns the replay after it, which states the recorded entries. */
  async function measureAll(summaries: SessionToolSummaryReader) {
    const snapshot = await summaries.replay()
    const measured = new Map(await Promise.all([...snapshot.summaries].map(async ([id, summary]) => [id, await snapshot.measure(summary)] as const)))
    return { measured, next: await summaries.replay() }
  }

  /** The requests a reader made that read a member's history. */
  const memberTypes = new Set<string>([...BUDGET_FACT_TYPES, ...TOOL_EXECUTION_FACT_TYPES, ...EPISODE_EVIDENCE_FACT_TYPES, ...SESSION_DURATION_FACT_TYPES])
  const readsMembers = (requests: ReturnType<ReturnType<typeof countStateRequests>["take"]>) =>
    requests.filter(({ query }) => (query?.aggregateIds ?? [query?.aggregateId]).some((id) => id?.startsWith("session:final-parent-workflow")) && query?.types?.some((type) => memberTypes.has(type)))

  test("completed cards survive a late runtime pause and match a full computation across builds", async () => {
    const { parent, launches } = await parentWithCompletedWorkflows(2)
    const [first, second] = launches.map(({ toolUseId }) => toolUseId)
    const { workflowId } = launches[1]!
    store.append({ aggregateId: `workflow:${workflowId}`, sessionId: workflowId, type: "queue.state.changed", version: 2, timestamp: 6, actor: "flywheel", payload: { status: "paused", cursor: 0, maxAttempts: null } })
    const { cache, ended } = trackedSaves(openProjectionFoldCache(join(root, "folds.sqlite"), "test-code", {}))
    // The process after an install folds with another code identity.
    const nextBuild = openProjectionFoldCache(join(root, "folds.sqlite"), "next-build-code", {})
    try {
      const reader = asAsyncEventReadSurface(store)
      attachProjectionFoldCache([reader], cache, "test")
      const summaries = createWorkflowToolSummaryReader(reader, parent)
      const unmeasured = (await summaries.replay()).summaries.get(first!)
      // A replay states only the run's own evidence; a final card names no members to watch.
      expect(unmeasured).toMatchObject({ status: "completed", totalToolCount: 0 })
      expect(unmeasured?.memberSessionIds).toBeUndefined()
      const { measured, next } = await measureAll(summaries)
      const full = measured.get(first!)
      expect(full).toMatchObject({ status: "completed", totalToolCount: 2, totalTokens: 220, card: { done: 1, total: 1 } })
      expect(measured.get(second!)).toMatchObject({ status: "completed", card: { done: 1, total: 1 } })
      // The next replay states the entry itself, which a measurement returns as it is.
      const entry = next.summaries.get(first!)
      expect(entry).toEqual(full!)
      expect(await next.measure(entry!)).toBe(entry!)

      await ended()
      store.close()
      store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      // Another placement, such as the state Worker that forks a chat, finds the same entries.
      attachProjectionFoldCache([counter.reader], nextBuild, "other")
      const reopened = await createWorkflowToolSummaryReader(counter.reader, parent).replay()
      // The stored entry of the same format version is proven with no read of any member's history.
      expect(reopened.summaries.get(first!)).toEqual(full!)
      expect(reopened.summaries.get(second!)).toEqual(measured.get(second!)!)
      expect(readsMembers(counter.take())).toEqual([])

      // A reader with no stored entries computes the same cards in full.
      const fresh = createWorkflowToolSummaryReader(asAsyncEventReadSurface(store), parent)
      const computed = (await measureAll(fresh)).measured
      expect(computed.get(first!)).toEqual(full!)
      expect(computed.get(second!)).toEqual(measured.get(second!)!)
    } finally {
      await cache.close()
      await nextBuild.close()
    }
  })

  test("the first draw of a completed card does not wait for the write of its entry", async () => {
    const { parent, launches } = await parentWithCompletedWorkflows(1)
    const { host, calls, endsWhileHeld } = holdingHost("saveFold")
    const { cache, ended } = trackedSaves(openProjectionFoldCache(join(root, "folds.sqlite"), "test-code", {}, host))
    try {
      const reader = asAsyncEventReadSurface(store)
      attachProjectionFoldCache([reader], cache, "test")
      const snapshot = await createWorkflowToolSummaryReader(reader, parent).replay()
      const drawn = snapshot.measure(snapshot.summaries.get(launches[0]!.toolUseId)!)
      expect(await endsWhileHeld(drawn)).toBe(true)
      expect(await drawn).toMatchObject({ status: "completed", totalToolCount: 2 })
      await ended()
      expect(calls).toContain("saveFold")
    } finally { await cache.close() }
  })

  test("a late Cancel of one launch, a member's late fact, and a deleted run each move only their own card", async () => {
    const { parent, launches } = await parentWithCompletedWorkflows(3)
    const [first, second, third] = launches
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const summaries = createWorkflowToolSummaryReader(counter.reader, parent)
    const { next } = await measureAll(summaries)
    const before = next.summaries
    counter.take()

    // A Cancel that corrects the call's result after the run completed.
    expect(await recordChildWorkflowStop({
      reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
      parentSessionId: parent, toolUseId: second!.toolUseId, childSessionId: second!.workflowId, workflowDefinitionId: "workflow", stoppedBy: "agent",
    })).toBe(true)
    const cancelled = await summaries.replay()
    expect([...cancelled.changedToolUseIds]).toEqual([second!.toolUseId])
    expect(cancelled.summaries.get(second!.toolUseId)).toMatchObject({ status: "cancelled", totalToolCount: 0 })
    expect(cancelled.summaries.get(first!.toolUseId)).toBe(before.get(first!.toolUseId)!)
    // Only the moved card's own history is read again: the one read that
    // routes the pass's new facts to every watched card names them all.
    const routing = (query: { readonly aggregateIds?: readonly string[] } | undefined) => query?.aggregateIds?.includes(`workflow:${second!.workflowId}`) === true
    expect(counter.take().filter(({ aggregateId, query }) => !routing(query) && [aggregateId, ...(query?.aggregateIds ?? [])].some((id) => id?.includes(first!.workflowId) || id?.includes(third!.workflowId)))).toEqual([])
    expect(await cancelled.measure(cancelled.summaries.get(second!.toolUseId)!)).toMatchObject({ status: "cancelled", totalToolCount: 2 })
    expect([...(await summaries.replay()).changedToolUseIds]).toEqual([second!.toolUseId])

    // A Resume that passes the Cancel moves only its card, and reads only its new fact.
    const corrected = await readToolExecution(asAsyncEventReadSurface(store), parent, second!.toolUseId)
    counter.take()
    store.append({
      aggregateId: `session:${parent}`, sessionId: parent, timestamp: 8, actor: "flywheel", type: "workflow.tool_result.resumed", version: 1,
      payload: { toolUseId: second!.toolUseId, childSessionId: second!.workflowId, resultEventId: corrected!.resultEventId!, by: "person" },
    })
    const resumed = await summaries.replay()
    expect([...resumed.changedToolUseIds]).toEqual([second!.toolUseId])
    expect(resumed.summaries.get(second!.toolUseId)).toMatchObject({ status: "completed" })
    expect(counter.take().filter(({ query }) => query?.toolUseIds !== undefined)).toEqual([])
    await resumed.measure(resumed.summaries.get(second!.toolUseId)!)
    await summaries.replay()

    // A member's late fact moves its card's figures.
    store.append({
      aggregateId: `session:${first!.workflowId}-a`, sessionId: `${first!.workflowId}-a`, timestamp: 9, actor: "agent", type: "tool.input.completed", version: 2,
      payload: { toolUseId: "late-call", providerCallId: "late-call", providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
    })
    const late = await summaries.replay()
    expect([...late.changedToolUseIds]).toEqual([first!.toolUseId])
    expect(await late.measure(late.summaries.get(first!.toolUseId)!)).toMatchObject({ status: "completed", totalToolCount: 3 })
    expect((await summaries.replay()).summaries.get(first!.toolUseId)).toMatchObject({ status: "completed", totalToolCount: 3 })
    expect(late.summaries.get(third!.toolUseId)).toBe(before.get(third!.toolUseId)!)

    store.append({ aggregateId: `workflow:${third!.workflowId}`, type: "workflow.run.deleted", version: 1, timestamp: 10, actor: "flywheel", sessionId: third!.workflowId, payload: { lastUpdated: new Date(10).toISOString() } })
    const deleted = await summaries.replay()
    expect([...deleted.changedToolUseIds]).toEqual([third!.toolUseId])
    expect(deleted.summaries.has(third!.toolUseId)).toBe(false)
  })

  test("a Cancel that a failed pass read still moves its card on the next pass", async () => {
    const { parent, launches } = await parentWithCompletedWorkflows(2)
    const [first, second] = launches
    const reader = asAsyncEventReadSurface(store)
    const summaries = createWorkflowToolSummaryReader(reader, parent)
    await measureAll(summaries)
    expect(await recordChildWorkflowStop({
      reader, projectionReader: reader, writer: asAsyncEventWriter(store),
      parentSessionId: parent, toolUseId: second!.toolUseId, childSessionId: second!.workflowId, workflowDefinitionId: "workflow", stoppedBy: "agent",
    })).toBe(true)
    // The read that routes the watched aggregates fails once, after the
    // launching calls were read.
    const readPage = reader.readPage.bind(reader)
    let failed = false
    const failing = spyOn(reader, "readPage").mockImplementation((query, ...rest) => {
      if (failed || query.aggregateIds === undefined) return readPage(query, ...rest)
      failed = true
      return Promise.reject(new Error("transient"))
    })
    await expect(summaries.replay()).rejects.toThrow("transient")
    failing.mockRestore()
    expect(failed).toBe(true)
    const next = await summaries.replay()
    expect([...next.changedToolUseIds]).toEqual([second!.toolUseId])
    expect(next.summaries.get(second!.toolUseId)).toMatchObject({ status: "cancelled" })
    expect(next.summaries.get(first!.toolUseId)).toMatchObject({ status: "completed" })
  })

  test("a fact of the workflow that lands between a canceled card's read and its first measurement is in the entry it records", async () => {
    const parent = await manager.createChat({ id: "final-parent", conversationId: "final-parent-conversation", name: "Parent" })
    const writer = asAsyncEventWriter(store)
    const reader = asAsyncEventReadSurface(store)
    const [workflowId, toolUseId] = ["final-parent-workflow", "final-parent-tool"]
    const input = { source: { kind: "path", path: "workflow.workflow.yaml" }, summary: "Review", description: "Review" }
    const facts = createSessionFactWriter({ sessionId: parent, writer })
    await facts.record({ type: "tool.input.completed", version: 2, actor: "agent", payload: { toolUseId, providerCallId: toolUseId, providerToolName: "workflow", toolName: "workflow", input, ...inputEvidence(JSON.stringify(input)), executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request" } })
    facts.dispose()
    await manager.publishWorkflow({
      id: workflowId, description: "Review", workflowDefinitionId: "workflow", initialRoles: {},
      launchedFrom: { parentSessionId: parent, conversationId: "final-parent-conversation", workflowDefinitionId: "workflow", toolUseId, description: "Review" },
      facts: terminalWorkflowFacts("Review", "paused").map((fact) => Schema.decodeUnknownSync(WorkflowSessionFactSchema)(fact)),
    })
    for (const { position: _position, id: _id, seq: _seq, ...fact } of [memberCreated(`${workflowId}-a`, workflowId, workflowId), usageFact(0, `${workflowId}-a`, "usage")]) store.append(fact)
    // A Cancel commits before its teardown moves the workflow.
    expect(await recordChildWorkflowStop({ reader, projectionReader: reader, writer, parentSessionId: parent, toolUseId, childSessionId: workflowId, workflowDefinitionId: "workflow", stoppedBy: "person" })).toBe(true)
    const summaries = createWorkflowToolSummaryReader(reader, parent)
    const snapshot = await summaries.replay()
    for (const fact of terminalWorkflowFacts("Review", "completed").filter(({ type }) => type === "queue.created" || type === "queue.tree.changed")) {
      store.append({ ...fact, aggregateId: `workflow:${workflowId}`, sessionId: workflowId, timestamp: 50 })
    }
    const measured = await snapshot.measure(snapshot.summaries.get(toolUseId)!)
    expect(measured.card).toMatchObject({ done: 1 })
    expect((await summaries.replay()).summaries.get(toolUseId)).toEqual(measured)
  })

  test("an unrelated parent fact costs the same reads whatever the number of final cards or the parent's history", async () => {
    async function readsPerParentFact(cards: number, history: number): Promise<string[]> {
      const { parent } = await parentWithCompletedWorkflows(cards, `final-parent-${cards}`)
      const facts = createSessionFactWriter({ sessionId: parent, writer: asAsyncEventWriter(store) })
      const call = async (toolUseId: string) => {
        const input = { path: toolUseId }
        await facts.record({ type: "tool.input.completed", version: 2, actor: "agent", payload: { toolUseId, providerCallId: toolUseId, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input, ...inputEvidence(JSON.stringify(input)), executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false } })
      }
      for (let index = 0; index < history; index++) await call(`history-${index}`)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const summaries = createWorkflowToolSummaryReader(counter.reader, parent)
      await measureAll(summaries)
      await summaries.replay()
      counter.take()
      await call("unrelated")
      // A pass visits no card that nothing moved.
      const visits = spyOn(runEvidence, "childCallOf")
      const snapshot = await summaries.replay().finally(() => { visits.mockRestore() })
      facts.dispose()
      expect(visits).not.toHaveBeenCalled()
      expect(snapshot.changedToolUseIds.size).toBe(0)
      return counter.take().map(({ method, query }) => `${method}${query?.aggregateId === undefined ? "" : ` ${query.aggregateId.replace(/final-parent-\d+/, "parent")}`}`)
    }
    const few = await readsPerParentFact(2, 2)
    expect(await readsPerParentFact(6, 30)).toEqual(few)
    // No card reads its workflow's aggregate per pass.
    expect(few.filter((read) => read.includes("workflow:"))).toEqual([])
  })

  test("more final cards than a fold family holds open no fold of any one run and fold the index of every run once", async () => {
    const { parent } = await parentWithCompletedWorkflows(70)
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const summaries = createWorkflowToolSummaryReader(counter.reader, parent)
    await measureAll(summaries)
    const runIndexReads = (requests: ReturnType<typeof counter.take>) => requests.filter(({ method, query }) => method === "readPage" && query?.types?.includes("workflow.run.registered"))
    // Only the index of every run reads run facts, never one run's own fold.
    const cold = runIndexReads(counter.take())
    expect(cold.filter(({ query }) => query?.aggregateId !== undefined)).toEqual([])
    expect(cold.filter(({ args }) => args[2] === 0)).toHaveLength(1)
    store.append({ aggregateId: `session:${parent}`, sessionId: parent, type: "session.chat_metadata.updated", version: 1, timestamp: 9, actor: "flywheel", payload: {} })
    await summaries.replay()
    // The index stays held, so a later pass folds no history again.
    const later = counter.take()
    expect(later.filter(({ method, args }) => method === "readPage" && args[2] === 0)).toEqual([])
    expect(later.filter(({ method }) => method === "readSlice")).toEqual([])
  })
})

