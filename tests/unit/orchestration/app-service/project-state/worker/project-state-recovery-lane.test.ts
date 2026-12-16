import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createRuntimeEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { openProjectState, owedAtRestart } from "../../../../../helpers/project-recovery.js"
import { contentEvidence } from "../../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { buildDurableSubagentCreated, buildSubagentCompleted, buildSubagentPrompted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { countStateRequests, type StateRequest } from "../../../../../helpers/state-requests.js"
import { readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { removeOwnerPid, writeOwnerPid } from "../../../../../../src/orchestration/session/pid-lock.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { holdQueuedUserInput, QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { writeCommandHandover } from "../../../../../../src/orchestration/session/command-handover.js"
import { createHistoryCorrection, registerHistoryCorrection } from "../../../../../../src/orchestration/session/conversation/tree/conversation-history-correction-pass.js"
import { createConversationMessageEntry } from "../../../../../../src/orchestration/session/conversation/tree/conversation-message-entry.js"
import { appendBelowWriteGate } from "../../../../../helpers/legacy-conversation-history.js"
import { checkpointFinalizedToolResult } from "../../../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { testDirectories } from "../../../../../helpers/directories.js"
import { CHILD_SESSION_DELETION_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/control/children/child-session-deletion.js"
import { publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
import { cleanup, closeFixtures } from "./_project-state-recovery-fixture.js"
import { createProjectStateService } from "../../../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { createSessionRecoveryGate } from "../../../../../../src/orchestration/app-service/project-state/worker/session-recovery-gate.js"
import { createProjectStateSessionsService } from "../../../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import type { ProjectStateOperation } from "../../../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { enqueue } from "../../_project-state-worker-fixture.js"

afterEach(closeFixtures)

describe("project recovery behind the writer lane", () => {
  /** A project over the lane-owned runtime store, as the state Worker opens it. */
  function laneFixture() {
    const projectRoot = mkdtempSync(join(tmpdir(), "project-recovery-gate-"))
    const store = createRuntimeEventStore(resolveEventStoreDbFile(projectRoot))
    const reader = asAsyncEventReadSurface(store)
    const manager = createSessionManager({ projectRoot, executionCwd: projectRoot, store, writer: store })
    cleanup.push(async () => {
      try { await store.close() } finally { rmSync(projectRoot, { recursive: true, force: true }) }
    })
    return { store, reader, manager, directories: testDirectories(projectRoot) }
  }

  async function cutChat(fixtureState: ReturnType<typeof laneFixture>, name: string) {
    const { store, reader, manager, directories } = fixtureState
    const sessionId = await manager.createChat({ name, initialState: "active" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const tree = await tryOpenConversationTree({ sessionId, conversationId: session.conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      const asked = await tree.appendMessages([{ kind: "user", content: "unfinished", origin: "human" }])
      if (asked.kind !== "committed") throw asked.cause
    } finally { tree.dispose() }
    removeOwnerPid(sessionId, directories.projectRoot)
    return { sessionId, conversationId: session.conversationId }
  }

  test("a process start pauses a cut session without reading its history, and its next write lands after its crash record", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const cut = await cutChat(state, "cut")
    const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })

    gate.owe((await claim("ownerless")).owed)
    store.writerLane.admitWritesThrough(gate.admission)

    expect(gate.owed()).toEqual([cut.sessionId])
    expect(await manager.read(cut.sessionId)).toMatchObject({ lifecycleState: "inactive" })
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ recorded: false })

    await manager.updateLabel(cut.sessionId, { label: "renamed" }, "user")

    expect(gate.owed()).toEqual([])
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ end: { reason: "crash" }, recorded: true })
    const facts = await reader.readSlice({ sessionId: cut.sessionId })
    const positions = (type: string) => facts.facts.flatMap((fact) => !(fact instanceof Error) && fact.type === type ? [fact.position] : [])
    expect(Math.max(...positions("chat.entries.appended"))).toBeLessThan(Math.max(...positions("session.label.updated")))
    expect(await owedAtRestart({ directories, reader, writer: store })).toEqual([])
  })

  test("a start that ends before a claimed session recovers leaves it owed to the next start, once", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const cut = await cutChat(state, "cut before recovery")

    const first = await openProjectState({ directories, reader, writer: store }).claim("ownerless")
    // The process ends here: the session is paused and its recovery is owed.
    const next = openProjectState({ directories, reader, writer: store })
    const second = await next.claim("ownerless")

    expect(first.owed).toEqual([{ sessionId: cut.sessionId, cause: "crash" }])
    expect(second.owed).toEqual([{ sessionId: cut.sessionId, cause: "crash" }])
    expect(await next.recover({ sessionId: cut.sessionId, cause: "crash" })).toBeNull()
    expect(await readChatTurnEnd(reader, cut.conversationId)).toMatchObject({ end: { reason: "crash" }, recorded: true })
    expect((await next.claim("ownerless")).owed).toEqual([])
  })

  test("a process start makes the same reads whatever the project's history", async () => {
    // A start that read each past session's history waited longer with every
    // session the project ever ran (ARCH-SUBSTRATE-032). Only the claim's one fold of the
    // workspace's active-session family returns more facts with more
    // sessions; every other request returns the same facts.
    const isActiveSessionFold = ({ method, query }: StateRequest): boolean =>
      method === "readPage" && query !== undefined && query.aggregateId === undefined && query.aggregatePrefix === undefined && query.sessionId === undefined && (query.types?.includes("session.created") ?? false)
    const claimReads = async (pastSessions: number) => {
      const state = laneFixture()
      const { store, reader, manager } = state
      for (let index = 0; index < pastSessions; index++) {
        const past = await cutChat(state, `past ${index}`)
        await manager.updateLifecycleState(past.sessionId, "inactive")
      }
      await cutChat(state, "cut")
      const counter = countStateRequests(reader)
      const { owed } = await openProjectState({ directories: state.directories, reader: counter.reader, writer: store }).claim("ownerless")
      expect(owed).toHaveLength(1)
      const requests = counter.take()
      expect(requests.filter(isActiveSessionFold)).toHaveLength(1)
      return requests.map((request) => `${request.method} ${request.query?.types?.join(",") ?? ""}${isActiveSessionFold(request) ? "" : ` ${request.facts} facts`}`).sort()
    }
    expect(await claimReads(12)).toEqual(await claimReads(2))
  })

  /** Launches subagent `childSessionId` from the last turn of `parent`'s
   *  conversation. A child that `completes` finished its run after every owner
   *  died; any other child was cut in the middle of its run. */
  async function launchSubagent(fixtureState: ReturnType<typeof laneFixture>, parent: { readonly sessionId: string; readonly conversationId: string }, childSessionId: string, run: "completes" | "is cut" | "reply lost") {
    const { store, manager, directories } = fixtureState
    const toolUseId = `${childSessionId}-call`
    const childRunId = `${childSessionId}-run`
    const conversationId = `${childSessionId}-conversation`
    const toolInput = { persona: "explorer", description: "Review" }
    const evidence = contentEvidence(JSON.stringify(toolInput))
    const parentFacts = createSessionFactWriter({ sessionId: parent.sessionId, writer: store })
    await parentFacts.record({
      type: "tool.input.completed", version: 1, actor: "agent",
      payload: { toolUseId, toolName: "subagent", input: toolInput, inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview, executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request" },
    })
    parentFacts.dispose()
    const tree = await tryOpenConversationTree({ ...parent, store: asAsyncEventReadSurface(store), writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "subagent", input: toolInput }] })
      if (run !== "reply lost") await tree.appendMessage({ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Dispatched." }] })
    } finally { tree.dispose() }
    await manager.publishSubagent({
      id: childSessionId, conversationId, description: "Review", executionCwd: directories.projectRoot,
      launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId }, initialRoles: {},
      runBinding: prepareSessionFactAppend(childSessionId, buildDurableSubagentCreated({
        childSessionId, childRunId, conversationId,
        parentSessionId: parent.sessionId, parentConversationId: parent.conversationId, parentToolCallId: toolUseId,
        modelRequestId: "request", persona: { name: "explorer", kind: "persona" },
        capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
        admittedModuleIds: [], skillsRevision: 1, model: "test/model", tools: [], executionCwd: directories.projectRoot,
        budget: { maxTurns: 4, maxTokens: 1_000 }, parentDepth: 0, description: "Review",
      })),
      assignment: "review",
      promptFact: prepareSessionFactAppend(childSessionId, buildSubagentPrompted({ childRunId, prompt: "review", task: "review", toolNames: [] })),
    })
    if (run !== "is cut") {
      const childFacts = createSessionFactWriter({ sessionId: childSessionId, writer: store })
      const content = run === "reply lost" ? `${"Reviewed. ".repeat(55)}full-tail` : "Reviewed."
      await childFacts.record(buildSubagentCompleted({ childRunId, status: "completed", isError: false, content, durationMs: 1 }))
      childFacts.dispose()
    }
    removeOwnerPid(parent.sessionId, directories.projectRoot)
    return { sessionId: childSessionId, conversationId, toolUseId }
  }

  test("a lost launch reply recovers its recorded outcome and the full child notice once, before follow-up", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const parent = await cutChat(state, "parent")
    const child = await launchSubagent(state, parent, "review-child", "reply lost")
    const { gate, claim, projectionReader } = openProjectState({ directories, reader, writer: store })
    gate.owe((await claim("ownerless")).owed)
    store.writerLane.admitWritesThrough(gate.admission)
    const tree = await tryOpenConversationTree({ ...parent, store: projectionReader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      await Promise.all([gate.settle([parent.sessionId]), projectionReader.aggregateSeq(`session:${parent.sessionId}`)])
      await tree.appendMessage({ kind: "user", content: "Continue.", origin: "human" })
      const branch = await tree.getBranch()
      const replies = branch.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(replies).toHaveLength(1)
      expect(replies[0]?.toolUseId).toBe(child.toolUseId)
      expect(replies[0]?.interrupted).not.toBe(true)
      const text = replies[0]?.content[0]
      if (text?.type !== "text") throw new Error("missing recovered reply")
      expect(text.text).toContain("ok")
      expect(text.text).toContain("launch reply")
      expect(text.text).not.toContain("Reviewed.")
      expect(branch.filter((entry) => entry.kind === "message" && entry.message.kind === "user" && typeof entry.message.content === "string" && entry.message.content.includes("full-tail"))).toHaveLength(1)
      expect(await crashRecords(reader, parent.conversationId)).toHaveLength(1)
      expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
      expect(await reader.readInFlight(parent.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    } finally { tree.dispose() }
  })

  test("deferred repair takes a command handover, checks historical damage, then delivers held messages in acceptance order", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const { sessionId, conversationId } = await cutChat(state, "command")
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      const toolUseId = "command"
      const assistantId = await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", name: "read", id: "older", input: {} }] })
      const result = { kind: "toolResult" as const, toolUseId: "older", content: [{ type: "text" as const, text: "Found." }] }
      const gap = `<conversationHistoryGap reason="orphan tool results">${JSON.stringify([result])}</conversationHistoryGap>`
      await appendBelowWriteGate(store, { sessionId, conversationId }, [
        createConversationMessageEntry({ kind: "user", origin: "system", content: gap }, "gap", assistantId, new Date().toISOString()),
        createConversationMessageEntry({ kind: "assistant", content: [{ type: "tool_use", name: "bash", id: toolUseId, input: {} }] }, "new", "gap", new Date().toISOString()),
      ])
      await store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 1, actor: "agent", timestamp: 1,
        payload: { toolUseId, toolName: "bash", input: {}, inputBytes: 2, inputSha256: "input", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
      })
      await writeCommandHandover({ reader, writer: store, row: {
        handoffId: "handoff-5", sessionId, conversationId, toolUseId, processId: "bash-bg-00000001",
        description: "build", logPath: "/p/cmd.log", recordPath: "/p/cmd.outcome.json", channel: "/serve/h-1.sock",
        token: "owned:1", pid: process.pid, startedAtMs: 1, kept: true,
      } })
      for (const key of ["z", "a"]) await holdQueuedUserInput(store, sessionId, { target: "conversation", conversationId }, key, key)
      const { gate, projectionReader, sessions } = openProjectState({ directories, reader, writer: store })
      registerHistoryCorrection(projectionReader, createHistoryCorrection({ dbFile: resolveEventStoreDbFile(directories.projectRoot), store: projectionReader, writer: store }))
      store.writerLane.admitWritesThrough(gate.admission)
      await sessions.request({ kind: "session.defer-recovery", id: sessionId, conversationId, owner: "gone" })
      expect(await reader.readInFlight(sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toHaveLength(2)
      await Promise.all([projectionReader.aggregateSeq(`session:${sessionId}`), gate.settle([sessionId])])
      const branch = await tree.getBranch()
      const replies = branch.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
      expect(replies[0]).toEqual(result)
      expect(replies[1]).toMatchObject({ toolUseId, content: [{ type: "text", text: expect.stringContaining("bash-bg-00000001") }] })
      expect(replies[1]?.interrupted).not.toBe(true)
      expect(branch.slice(-2).map((entry) => entry.id)).toEqual(["z", "a"])
      expect(await resultsOf(reader, sessionId, toolUseId)).toEqual([])
      expect(await reader.readInFlight(sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toEqual([])
      expect(await crashRecords(reader, conversationId)).toHaveLength(1)
    } finally { tree.dispose() }
  })

  for (const late of ["owner", "result"] as const) {
    test(`a late ${late} supersedes an outstanding recovery claim`, async () => {
      const state = laneFixture()
      const { store, reader, directories } = state
      const cut = await cutChat(state, "late evidence")
      const tree = await tryOpenConversationTree({ ...cut, store: reader, writer: store })
      if (!tree) throw new Error("missing tree")
      const facts = createSessionFactWriter({ sessionId: cut.sessionId, writer: store })
      try {
        const toolUseId = "late-call"
        await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "read", input: {} }] })
        await facts.record({
          type: "tool.input.completed", version: 1, actor: "agent",
          payload: { toolUseId, toolName: "read", input: {}, inputBytes: 2, inputSha256: "input", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
        })
        const counter = countStateRequests(reader)
        const { gate, claim, projectionReader } = openProjectState({ directories, reader: counter.reader, writer: store })
        gate.owe((await claim("ownerless")).owed)
        if (late === "owner") writeOwnerPid(cut.sessionId, directories.projectRoot)
        else await checkpointFinalizedToolResult(facts, {
          conversationId: cut.conversationId, toolUseId, toolName: "read", registrationOrdinal: 0, budgetExempt: true, turnBudgetChars: 16_000,
          content: [{ type: "text", text: "Late result" }], outcome: "ok",
        })
        store.writerLane.admitWritesThrough(gate.admission)
        await Promise.all([projectionReader.aggregateSeq(`session:${cut.sessionId}`), gate.settle([cut.sessionId])])
        const replies = (await tree.getBranch()).flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : [])
        if (late === "owner") {
          expect(replies).toEqual([])
          expect(await resultsOf(reader, cut.sessionId, toolUseId)).toHaveLength(0)
          expect(await crashRecords(reader, cut.conversationId)).toHaveLength(0)
        } else {
          expect(replies).toEqual([{ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Late result" }] }])
          expect(await resultsOf(reader, cut.sessionId, toolUseId)).toHaveLength(1)
          expect(await crashRecords(reader, cut.conversationId)).toHaveLength(1)
          expect(counter.take().filter(({ method, query }) => method === "readSlice" && query?.types?.includes("tool.execution_output.recorded")).map(({ query }) => query?.toolUseIds)).toEqual([[toolUseId]])
        }
      } finally { tree.dispose(); facts.dispose() }
    })
  }

  /** A cut chat that launched a subagent, whose child completed after the
   *  chat's owner died: its recovery publishes the child's completion. */
  async function cutSubagentParent(fixtureState: ReturnType<typeof laneFixture>) {
    const cut = await cutChat(fixtureState, "subagent parent")
    await launchSubagent(fixtureState, cut, "subagent-child", "completes")
    return cut
  }

  /** How many times each fold read its history from the first position,
   *  keyed by the aggregate or session it names and the fact types it reads. */
  function foldsFromStart(requests: readonly StateRequest[]): Map<string, number> {
    const folds = new Map<string, number>()
    for (const request of requests) {
      if (request.method !== "readPage" || request.args[2] !== 0) continue
      const scope = request.query?.aggregateId ?? request.query?.aggregatePrefix ?? (request.query?.sessionId === undefined ? "workspace" : `session-scoped ${request.query.sessionId}`)
      const key = `${scope} ${request.query?.types?.join(",") ?? "all"}`
      folds.set(key, (folds.get(key) ?? 0) + 1)
    }
    return folds
  }

  test("one Worker lifetime folds each session family and each conversation from its start once, whatever the session count", async () => {
    const lifetime = async (pastSessions: number) => {
      const state = laneFixture()
      const { store, manager: seedManager, directories } = state
      for (let index = 0; index < pastSessions; index++) await seedManager.createChat({ name: `past ${index}`, initialState: "inactive" })
      const cut = await cutSubagentParent(state)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const { gate, projectionReader, manager, claim } = openProjectState({ directories, reader: counter.reader, writer: store })
      gate.owe((await claim("ownerless")).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed()).toEqual([cut.sessionId])
      await gate.settle([cut.sessionId])
      // Recovery published the child's completion into the parent's conversation.
      expect(JSON.stringify(store.read({ aggregateId: `conversation:${cut.conversationId}` }).map((fact) => fact.payload))).toContain("subagent-completions:subagent-child-run")
      // A later owner in the same Worker opens the recovered conversation.
      const reopened = await tryOpenConversationTree({ ...cut, store: projectionReader, writer: store })
      reopened?.dispose()
      await manager.listActive()
      const started = foldsFromStart(counter.take())
      // A generation close claims again over the same reader.
      await claim("closed-generation")
      await claim("closed-generation")
      const refolded = [...foldsFromStart(counter.take()).keys()].filter((key) => started.has(key))
      return { started, refolded }
    }
    const foldCounts: number[] = []
    for (const pastSessions of [3, 30]) {
      const { started, refolded } = await lifetime(pastSessions)
      expect([...started].filter(([, folds]) => folds > 1)).toEqual([])
      expect(started.get("workspace session.created")).toBe(1)
      expect(refolded).toEqual([])
      foldCounts.push(started.size)
    }
    // No past session is folded at all.
    expect(foldCounts[1]).toBe(foldCounts[0])
  })

  /** The store positions of the crash records a recovery appended to a conversation. */
  async function crashRecords(reader: ReturnType<typeof laneFixture>["reader"], conversationId: string): Promise<number[]> {
    const facts = await reader.readSlice({ aggregateId: `conversation:${conversationId}`, types: ["chat.entries.appended"] })
    return facts.facts.flatMap((fact) => !(fact instanceof Error) && JSON.stringify(fact.payload).includes(`"id":"itb-crash-`) ? [fact.position] : [])
  }

  /** The results recorded for one call in a session. */
  async function resultsOf(reader: ReturnType<typeof laneFixture>["reader"], sessionId: string, toolUseId: string) {
    const facts = await reader.readSlice({ aggregateId: `session:${sessionId}` })
    return facts.facts.filter((fact) => !(fact instanceof Error) && fact.type === "tool.result.recorded" && JSON.stringify(fact.payload).includes(toolUseId))
  }

  /** A session that stays active after its owner died, as a child does that a
   *  client tab shows until the process crashes. */
  async function leftActive(fixtureState: ReturnType<typeof laneFixture>, sessionId: string) {
    await fixtureState.manager.updateLifecycleState(sessionId, "active")
    removeOwnerPid(sessionId, fixtureState.directories.projectRoot)
  }

  for (const first of ["the child settles", "a write reaches the parent"] as const) {
    test(`a cut chat and its completed subagent both owe recovery, and each recovers once when ${first} first`, async () => {
      const state = laneFixture()
      const { store, reader, directories } = state
      const cut = await cutChat(state, "subagent parent")
      const child = await launchSubagent(state, cut, "subagent-child", "completes")
      await leftActive(state, child.sessionId)
      const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })
      gate.owe((await claim("ownerless")).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed().toSorted()).toEqual([cut.sessionId, child.sessionId].toSorted())

      if (first === "the child settles") await gate.settle([child.sessionId])
      else await manager.updateLabel(cut.sessionId, { label: "renamed" }, "user")
      await gate.settle([cut.sessionId, child.sessionId])

      expect(gate.owed()).toEqual([])
      const crash = await crashRecords(reader, cut.conversationId)
      expect(crash).toHaveLength(1)
      expect(await resultsOf(reader, cut.sessionId, child.toolUseId)).toHaveLength(1)
      const labels = (await reader.readSlice({ aggregateId: `session:${cut.sessionId}`, types: ["session.label.updated"] })).facts.flatMap((fact) => fact instanceof Error ? [] : [fact.position])
      // The write that reached the parent first lands after its crash record.
      expect(labels).toHaveLength(first === "a write reaches the parent" ? 1 : 0)
      for (const position of labels) expect(position).toBeGreaterThan(crash[0] ?? Infinity)
      expect(await owedAtRestart({ directories, reader, writer: store })).toEqual([])
    })
  }

  test("a cut chat, its cut subagent, and that subagent's completed subagent all owe recovery, and each recovers once", async () => {
    const state = laneFixture()
    const { store, reader, directories } = state
    const grandparent = await cutChat(state, "grandparent")
    const parent = await launchSubagent(state, grandparent, "subagent-parent", "is cut")
    const tree = await tryOpenConversationTree({ sessionId: parent.sessionId, conversationId: parent.conversationId, store: reader, writer: store })
    if (!tree) throw new Error("missing tree")
    try {
      const asked = await tree.appendMessages([{ kind: "user", content: "review", origin: "human" }])
      if (asked.kind !== "committed") throw asked.cause
    } finally { tree.dispose() }
    const child = await launchSubagent(state, parent, "subagent-child", "completes")
    await leftActive(state, parent.sessionId)
    await leftActive(state, child.sessionId)
    const { gate, claim } = openProjectState({ directories, reader, writer: store })
    gate.owe((await claim("ownerless")).owed)
    store.writerLane.admitWritesThrough(gate.admission)
    expect(gate.owed()).toHaveLength(3)

    await gate.settle([child.sessionId])
    await gate.settle([grandparent.sessionId, parent.sessionId])

    expect(gate.owed()).toEqual([])
    expect(await crashRecords(reader, grandparent.conversationId)).toHaveLength(1)
    expect(await crashRecords(reader, parent.conversationId)).toHaveLength(1)
    expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
  })

  test("background repairs run one at a time behind client work, a write to an owed session repairs it first, and every owed session repairs once", async () => {
    // A start queued every owed repair ahead of new work, so an executor's
    // generation admit waited for all of them (ARCH-SUBSTRATE-032).
    const { store, manager } = laneFixture()
    const order: string[] = []
    const gate = createSessionRecoveryGate(async ({ sessionId }) => {
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      order.push(`repaired ${sessionId}`)
    })
    store.writerLane.admitWritesThrough(gate.admission)
    const owed = Array.from({ length: 8 }, (_, index) => `owed-${index}`)
    gate.owe(owed.map((sessionId) => ({ sessionId, cause: "crash" })))
    const unexpected = () => { throw new Error("unexpected maintenance") }
    const service = createProjectStateService({
      reader: store,
      recover: async () => {},
      owedRecoveries: gate.owed,
      settleRecovery: gate.settle,
      appendWriteItem: (item) => gate.append(item, store.writerLane.appendWriteItem),
      pruneSupersededEvents: unexpected, pruneSupersededKeyedEvents: unexpected, pruneRetiredFamilyChunk: unexpected,
      dropRetiredIndexes: unexpected, pruneSupersededStep: unexpected, incrementalVacuumStep: unexpected, retireFinalizedCheckpointPage: unexpected,
      sessions: createProjectStateSessionsService(manager),
      historyCorrection: { corrected: async () => "clean" },
      notifySessionChange: () => {},
      onStored: store.onStored,
      notifyStored: () => {},
      close: async () => {},
    })
    const served = async (label: string, operation: ProjectStateOperation) => { order.push(`${label} ${(await enqueue(service, "execution", operation)).kind}`) }
    const write = (sessionId: string): ProjectStateOperation => ({ kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId, events: [], inFlight: [{ op: "put", kind: "probe", key: "k", payload: {} }] } } })
    await Promise.all([
      served("admit", { kind: "generation.admit", projectId: "p", generation: 1 }),
      served("write other", write("other")),
      served("write owed-7", write("owed-7")),
    ])
    await service.close()

    // The repair that started with the service finishes first; client work then
    // waits for no other background repair.
    expect(order.slice(0, 5)).toEqual(["repaired owed-0", "admit ok", "write other stored", "repaired owed-7", "write owed-7 stored"])
    expect(order.filter((entry) => entry.startsWith("repaired ")).toSorted()).toEqual(owed.map((sessionId) => `repaired ${sessionId}`).toSorted())
    expect(gate.owed()).toEqual([])
  })

  for (const owing of ["the parent", "its subagent child"] as const) {
    test(`a generation close finishes a retained deletion of a workflow child while ${owing} owes recovery, which runs once`, async () => {
      const state = laneFixture()
      const { store, reader, directories } = state
      const parent = await cutChat(state, "workflow parent")
      const child = await launchSubagent(state, parent, "subagent-child", "completes")
      if (owing === "the parent") {
        await state.manager.updateLifecycleState(child.sessionId, "inactive")
      } else {
        await state.manager.updateLifecycleState(parent.sessionId, "inactive")
        await leftActive(state, child.sessionId)
      }
      await publishTestWorkflow(state.manager, { id: "workflow-child", launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId: "workflow-call" } })
      const { gate, manager, claim } = openProjectState({ directories, reader, writer: store })
      gate.owe((await claim("ownerless")).owed)
      store.writerLane.admitWritesThrough(gate.admission)
      expect(gate.owed()).toEqual([owing === "the parent" ? parent.sessionId : child.sessionId])
      await manager.admitDeletion("workflow-child")

      expect((await claim("closed-generation")).degraded).toEqual([])

      expect(await reader.readInFlight("workflow-child", CHILD_SESSION_DELETION_IN_FLIGHT_KIND)).toEqual([])
      expect(gate.owed()).toEqual([])
      expect(await crashRecords(reader, parent.conversationId)).toHaveLength(owing === "the parent" ? 1 : 0)
      expect(await crashRecords(reader, child.conversationId)).toHaveLength(owing === "the parent" ? 0 : 1)
      expect(await resultsOf(reader, parent.sessionId, child.toolUseId)).toHaveLength(1)
    })
  }
})
