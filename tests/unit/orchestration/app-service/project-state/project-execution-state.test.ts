import { describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventReaderService, EventStoreService, EventStoreWriterLaneService, EventStoreWriterService } from "../../../../../src/infra/substrate/store/event-store-effect.js"
import type { EventStoreAppend, StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createProjectExecutionState } from "../../../../../src/orchestration/app-service/project-state/project-execution-state.js"
import { createProjectStateClient, ProjectStateRefusedError, type ProjectStateClient } from "../../../../../src/orchestration/app-service/project-state/project-state-client.js"
import type { ProjectStateOperation } from "../../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { decodeProjectStateMessage, decodeProjectStateRequest, encodeProjectStateResponseFrame, encodeProjectStateStored, operationUnits, type ProjectStateResponseFrame } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { createProjectStateSessionsService } from "../../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import { createProjectStateService } from "../../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { createSessionManager, type SessionMetadataChange } from "../../../../../src/orchestration/session/manager.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { prepareFileMutationOperation } from "../../../../../src/orchestration/session/file-mutations/file-mutation-fact-writers.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { resolveRetainedPatch } from "../../../../../src/orchestration/session/metadata/catalog/session-change-sources.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../../helpers/directories.js"

function fact(payload: { [key: string]: unknown } = {}): EventStoreAppend {
  return { aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, timestamp: 1, actor: "test", payload }
}

function fixture() {
  const projectRoot = mkdtempSync(join(tmpdir(), "execution-state-"))
  const store = createRuntimeEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  const ready = Promise.withResolvers<void>()
  let receive: ((frame: ProjectStateResponseFrame) => boolean) | undefined
  let receiveStored: ((events: readonly StoredFact[]) => void) | undefined
  let receiveChange: ((change: SessionMetadataChange) => void) | undefined
  let refuses: (operation: ProjectStateOperation) => boolean = () => false
  const sessions = createProjectStateSessionsService(createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store, writer: store }))
  const service = createProjectStateService({
    reader: store,
    recover: async () => { throw new Error("unexpected recovery") },
    owedRecoveries: () => [],
    settleRecovery: async () => {},
    historyCorrection: { corrected: async () => "clean" },
    appendWriteItem: store.writerLane.appendWriteItem,
    pruneSupersededEvents: store.pruneSupersededEvents,
    pruneSupersededKeyedEvents: (aggregate, type, key) => store.pruneSupersededKeyedEvents(aggregate, type, key),
    eraseDeletedSessionsStep: () => { throw new Error("unexpected erase of deleted sessions") },
    pruneSupersededStep: () => { throw new Error("unexpected superseded prune") },
    incrementalVacuumStep: () => { throw new Error("unexpected incremental vacuum") },
    sweepableContentOpen: () => { throw new Error("unexpected sweep of staged content") },
    removeStagedContentStep: () => { throw new Error("unexpected sweep of staged content") },
    sharePromptText: {
      rewrite: () => { throw new Error("unexpected move of prompt text") },
      settle: () => { throw new Error("unexpected move of prompt text") },
    },
    sessions,
    async *commandFolds() {},
    notifySessionChange: (change) => receiveChange?.(change),
    onStored: store.onStored,
    notifyStored(events) {
      const notification = decodeProjectStateMessage(structuredClone(encodeProjectStateStored(events)))
      if (notification?.kind !== "stored") throw new Error("invalid stored notification")
      receiveStored?.(notification.events)
    },
    close: () => store.close(),
  })
  const client = createProjectStateClient({
    send(request, encoded) {
      const decoded = decodeProjectStateRequest(structuredClone(encoded))
      if (!decoded) throw new Error("invalid request")
      void ready.promise.then(async () => {
        const served = refuses(decoded.operation) ? { result: { kind: "refused" as const, reason: "pressure" as const } } : await service.enqueue(decoded.lane, decoded.operation, { bytes: encoded.byteLength, units: operationUnits(decoded.operation) })
        if (receive?.(encodeProjectStateResponseFrame({ id: decoded.id, ...served })) === false) throw new Error("invalid response")
      })
    },
    onResponse(listener) { receive = listener },
    onClose() {},
    onStored(listener) { receiveStored = listener; return () => { receiveStored = undefined } },
    onSessionChange(listener) { receiveChange = listener; return () => { receiveChange = undefined } },
    close: () => service.close(),
  })
  return {
    projectRoot, store, client, ready,
    /** Refuses every request, or each one that `when` names. */
    refuse(when: boolean | typeof refuses) { refuses = typeof when === "boolean" ? () => when : when },
    async close() {
      ready.resolve()
      try { await client.close() } finally { rmSync(projectRoot, { recursive: true, force: true }) }
    },
  }
}

/** The fixture's client with each append held until the test answers it.
 *  `sent` lists the `n` of each append in the order it went out. */
function heldAppends(client: ProjectStateClient) {
  const sent: unknown[] = []
  const gates = new Map<unknown, () => void>()
  let holding = true
  return {
    sent,
    client: {
      ...client,
      async control(operation: Parameters<ProjectStateClient["control"]>[0]) {
        if (operation.kind !== "append") return client.control(operation)
        const n = operation.item.events[0]?.payload.n
        sent.push(n)
        const answer = client.control(operation)
        if (holding) await new Promise<void>((resolve) => { gates.set(n, resolve) })
        return answer
      },
    } satisfies ProjectStateClient,
    answer(n: number) { gates.get(n)?.() },
    release() { holding = false; for (const open of gates.values()) open() },
  }
}

const numbered = (n: number, sessionId = "s", fields: Partial<EventStoreAppend> = {}): EventStoreAppend => ({ ...fact({ n }), aggregateId: `session:${sessionId}`, sessionId, ...fields })
const settleTurns = async () => { for (let turn = 0; turn < 5; turn += 1) await Bun.sleep(1) }

describe("project execution state", () => {
  test("acknowledges each append at its commit and keeps at most four in flight", async () => {
    const f = fixture()
    f.ready.resolve()
    const held = heldAppends(f.client)
    const execution = await createProjectExecutionState(held.client)
    try {
      const appends = Array.from({ length: 6 }, (_, n) => execution.eventStore.append(numbered(n)))
      await settleTurns()
      expect(held.sent).toEqual([0, 1, 2, 3])
      held.answer(0)
      expect(await Promise.race([appends[0]!.then(({ seq }) => seq), Bun.sleep(25).then(() => "still waiting")])).toBe(0)
      held.release()
      expect((await Promise.all(appends)).map(({ seq }) => seq)).toEqual([0, 1, 2, 3, 4, 5])
    } finally {
      held.release()
      await execution.eventStoreRuntime.dispose()
      await f.close()
    }
  })

  test("an interrupt waits for the appends in flight only, however much other sessions stored and queued", async () => {
    const f = fixture()
    f.ready.resolve()
    const work: { sentBefore: number; requests: number }[] = []
    try {
      for (const others of [20, 200]) {
        for (let n = 0; n < others; n += 1) await f.store.append(numbered(n, `stored-${n}`))
        const counter = countStateRequests(f.client)
        const held = heldAppends(counter.reader)
        const execution = await createProjectExecutionState(held.client)
        const queued = Array.from({ length: others }, (_, n) => execution.eventStore.append(numbered(n, `queued-${n}`)))
        await settleTurns()
        counter.take()
        const own = execution.eventStore.append(numbered(-1, `cut-${others}`))
        const interrupt = execution.eventStore.append(numbered(-2, `cut-${others}`, { urgent: true }))
        held.release()
        expect((await own).seq).toBe(0)
        expect(await interrupt).not.toHaveProperty("urgent")
        const requests = counter.take().length
        await Promise.all(queued)
        expect(held.sent.indexOf(-1)).toBe(held.sent.indexOf(-2) - 1)
        work.push({ sentBefore: held.sent.indexOf(-2), requests })
        await execution.eventStoreRuntime.dispose()
      }
      expect(work[0]!.sentBefore).toBeLessThanOrEqual(5)
      expect(work[1]).toEqual(work[0]!)
    } finally {
      await f.close()
    }
  })

  test("every save of a cut session, and the record that waits for them, goes ahead of the queued saves of other sessions", async () => {
    const f = fixture()
    f.ready.resolve()
    const sentBefore: number[] = []
    try {
      for (const others of [20, 200]) {
        const held = heldAppends(f.client)
        const execution = await createProjectExecutionState(held.client)
        const session = `cut-${others}`
        const queued = Array.from({ length: others }, (_, n) => execution.eventStore.append(numbered(n, `queued-${n}`)))
        const cut = Promise.withResolvers<void>()
        const earlier = [-1, -2].map((n) => execution.eventStore.append(numbered(n, session)))
        await settleTurns()
        execution.eventStore.openInterruptWindow(session, cut.promise)
        held.release()
        await Promise.all(earlier)
        await Promise.all([-3, -4].map((n) => execution.eventStore.append(numbered(n, session))))
        expect((await execution.eventStore.append(numbered(-5, session))).seq).toBe(4)
        sentBefore.push(held.sent.indexOf(-5))
        expect(held.sent.filter((n) => Number(n) < 0)).toEqual([-1, -2, -3, -4, -5])
        cut.resolve()
        await Promise.all(queued)
        await execution.eventStoreRuntime.dispose()
      }
      expect(sentBefore[0]).toBeLessThan(20)
      expect(sentBefore[1]).toBe(sentBefore[0]!)
    } finally {
      await f.close()
    }
  })

  test("stages the content of queued appends together and still sends the appends in order", async () => {
    const f = fixture()
    f.ready.resolve()
    const sent: string[] = []
    const gate = Promise.withResolvers<void>()
    const client: ProjectStateClient = {
      ...f.client,
      async hoistSessionContent(item) {
        const n = item.events[0]?.payload.n
        sent.push(`stage ${n}`)
        if (n === 0) await gate.promise
        if (n === 1) throw new Error("content refused")
        return f.client.hoistSessionContent(item)
      },
      control(operation) {
        if (operation.kind === "append") sent.push(`append ${operation.item.events[0]?.payload.n}`)
        return f.client.control(operation)
      },
    }
    const execution = await createProjectExecutionState(client)
    try {
      const appends = Promise.allSettled([0, 1, 2].map((n) => execution.eventStore.append(numbered(n))))
      await settleTurns()
      expect(sent).toEqual(["stage 0", "stage 1", "stage 2"])
      gate.resolve()
      expect((await appends).map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"])
      expect(sent.slice(3)).toEqual(["append 0", "append 2"])
    } finally {
      gate.resolve()
      await execution.eventStoreRuntime.dispose()
      await f.close()
    }
  })

  test("a failure among appends in flight settles alone and sends nothing twice", async () => {
    const f = fixture()
    f.ready.resolve()
    const sent: unknown[] = []
    const client: ProjectStateClient = {
      ...f.client,
      async control(operation) {
        const n = operation.kind === "append" ? operation.item.events[0]?.payload.n : undefined
        if (n === undefined) return f.client.control(operation)
        sent.push(n)
        if (n === 1) throw new Error("transport lost before the send")
        const answer = await f.client.control(operation)
        if (n === 2) throw new Error("transport lost after the commit")
        return answer
      },
    }
    const execution = await createProjectExecutionState(client)
    try {
      const outcomes = await Promise.allSettled([0, 1, 2, 3].map((n) => execution.eventStore.append(numbered(n))))
      expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "rejected", "fulfilled"])
      expect(sent).toEqual([0, 1, 2, 3])
      expect(f.store.read().map(({ payload, seq }) => [payload.n, seq])).toEqual([[0, 0], [2, 1], [3, 2]])
    } finally {
      await execution.eventStoreRuntime.dispose()
      await f.close()
    }
  })

  test("the state client's own writer accepts an urgent append and never stores the mark", async () => {
    const f = fixture()
    f.ready.resolve()
    try {
      expect(await f.client.writer.append(numbered(1, "s", { urgent: true }))).not.toHaveProperty("urgent")
      expect(f.store.read()).toHaveLength(1)
    } finally { await f.close() }
  })

  test("prepares retained publication evidence through the default execution writer", async () => {
    const f = fixture()
    let execution: Awaited<ReturnType<typeof createProjectExecutionState>> | undefined
    try {
      f.ready.resolve()
      execution = await createProjectExecutionState(f.client)
      const writer = createSessionFactWriter({ sessionId: "s", writer: execution.eventWriter })
      const [prepared] = await prepareFileMutationOperation({
        sessionEventWriter: writer,
        origin: { kind: "tool_call", toolUseId: "edit" },
      }, [{
        change: { path: join(f.projectRoot, "created"), displayPath: "created", changeKind: "created", beforeContent: null, afterContent: "new\n" },
        evidence: { beforeSnapshot: null },
      }])
      const evidence = prepared?.evidence
      if (evidence?.patch.kind !== "retained") throw new Error("Publication evidence was not retained")
      const retained = await resolveRetainedPatch(execution.eventStore, "s", { kind: "evidence", evidence })
      expect(retained.kind === "patch" ? retained.unifiedDiff : undefined).toContain("+new")
      expect(await execution.eventStore.readSessionContentNode?.("s", evidence.patch.reference.root)).toBeTruthy()
    } finally {
      await execution?.eventStoreRuntime.dispose()
      await f.close()
    }
  })

  test("acquires remote history after readiness without opening SQLite and commits through the state owner", async () => {
    const f = fixture()
    let execution: Awaited<ReturnType<typeof createProjectExecutionState>> | undefined
    let connection: WeakRef<Database> | undefined
    const exec = Database.prototype.exec
    const probe = spyOn(Database.prototype, "exec").mockImplementation(function(this: Database, sql: string) {
      if (sql === "PRAGMA busy_timeout = 5000") connection = new WeakRef(this)
      return exec.call(this, sql)
    })
    try {
      const acquiring = createProjectExecutionState(f.client)
      await Promise.resolve()
      expect(connection).toBeUndefined()
      f.ready.resolve()
      execution = await acquiring
      probe.mockRestore()
      expect(connection).toBeUndefined()
      const { eventStore: store, eventStoreRuntime: runtime } = execution
      expect("commitItems" in store).toBe(false)
      expect("transaction" in store).toBe(false)
      expect(execution.sessionManager).toBe(f.client.sessions)
      // Reads go through the state client itself; the execution store serves writes.
      expect(execution.eventReader).toBe(f.client)
      expect(await runtime.runPromise(EventReaderService)).toBe(f.client)
      expect(await runtime.runPromise(EventStoreService)).toBe(store)
      expect(await runtime.runPromise(EventStoreWriterService)).toBe(store)
      expect(await runtime.runPromise(EventStoreWriterLaneService)).toBe(store.writerLane)

      const observed: StoredFact[] = []
      let stoppedCalls = 0
      const stop = store.onStored(() => { stoppedCalls += 1 })
      stop()
      store.onStored((events) => observed.push(...events))
      await store.putInFlight("s", "tool", "k", { running: true })
      expect(observed).toHaveLength(0)
      expect(await store.readInFlight("s", "tool")).toHaveLength(1)
      const terminalResult = await store.appendGuarded({ ...fact(), expectedSeq: 0, inFlight: [{ op: "drop", kind: "tool", key: "k" }] })
      if (terminalResult.kind !== "stored" || !terminalResult.events[0]) throw new Error("terminal append did not store")
      const terminal = terminalResult.events[0]
      expect(await store.readInFlight("s", "tool")).toHaveLength(0)
      expect(observed.map((event) => event.id)).toEqual([terminal.id])
      await expect(store.appendGuarded({ ...fact(), expectedSeq: 0, inFlight: [{ op: "put", kind: "tool", key: "rolled-back", payload: {} }] })).resolves.toMatchObject({ kind: "conflict" })
      expect(await store.readInFlight("s", "tool")).toHaveLength(0)
      expect(observed).toHaveLength(1)
      await expect(store.appendBatchGuarded([
        { ...fact(), expectedSeq: 1 },
        { ...fact(), expectedSeq: 1 },
      ])).resolves.toMatchObject({ kind: "conflict" })
      expect(observed).toHaveLength(1)
      expect(await store.aggregateSeq("session:s")).toBe(0)

      await store.putInFlight("s", "tool", "a", { value: 1 })
      await store.putInFlight("s", "tool", "b", { value: 1 })
      expect(await store.swapInFlightBatch("s", [
        { op: "swap", kind: "tool", key: "a", expectedRaw: '{"value":1}', payload: { value: 2 } },
        { op: "swap", kind: "tool", key: "b", expectedRaw: "wrong", payload: null },
      ])).toBe(false)
      expect((await store.readInFlight("s", "tool")).map((cell) => cell.raw)).toEqual(['{"value":1}', '{"value":1}'])
      expect(await store.swapInFlight("s", "tool", "a", '{"value":1}', { value: 2 })).toBe(true)
      await store.dropInFlight("s", "tool", "b")
      f.refuse(true)
      await expect(store.swapInFlight("s", "tool", "a", '{"value":2}', null)).rejects.toBeInstanceOf(ProjectStateRefusedError)
      f.refuse(false)

      await execution.sessionManager.createChat({ id: "chat", initialState: "inactive" })
      const other = await f.client.writer.append(fact({ other: true }))
      expect(observed.at(-1)?.id).toBe(other.id)
      expect(observed.some((event) => event.aggregateId === "session:chat")).toBe(true)
      const slice = await store.readSlice({})
      expect(slice.facts).toEqual(f.store.read())
      expect(slice.facts).toEqual(observed)
      expect(new Set(observed.map((event) => event.id)).size).toBe(observed.length)
      expect(stoppedCalls).toBe(0)
      expect(await store.pruneSupersededEvents("session:s", "queue.state.changed")).toBe(0)
      expect(await store.pruneSupersededKeyedEvents("session:s", "step.resume_revert.recorded", "$.attemptId")).toBe(0)

      const pending = store.append(fact({ draining: true }))
      await runtime.dispose()
      const final = await pending
      expect(observed.at(-1)?.id).toBe(final.id)
      const count = observed.length
      await f.client.writer.append(fact({ survives: true }))
      expect(f.client.available).toBe(true)
      expect(observed).toHaveLength(count)
      expect(await store.capturePosition()).toBe(await f.client.capturePosition())
      await runtime.dispose()
    } finally {
      probe.mockRestore()
      await execution?.eventStoreRuntime.dispose()
      await f.close()
    }
  })

  test("a later transport refusal never retries an already committed atomic item", async () => {
    const f = fixture()
    f.ready.resolve()
    const execution = await createProjectExecutionState(f.client)
    try {
      // Both appends are in flight before the first one commits.
      f.refuse((operation) => operation.kind === "append" && operation.item.events[0]?.payload.second === true)
      const first = execution.eventStore.append(fact({ first: true }))
      const second = execution.eventStore.append(fact({ second: true }))
      const outcomes = await Promise.allSettled([first, second])
      expect(outcomes[0]).toMatchObject({ status: "fulfilled", value: { seq: 0 } })
      expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { reason: "pressure" } })
      f.refuse(false)
      expect(f.store.read()).toHaveLength(1)
      expect(f.store.read()[0]?.payload).toEqual({ first: true })
    } finally {
      await execution.eventStoreRuntime.dispose()
      await f.close()
    }
  })
})
