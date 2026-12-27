import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import type { MemoryCurationState } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-contract.js"
import { evaluateMemoryCurationTriggers, memoryCurationReasons, memoryHistoryRows, memoryJournal, renderMemoryHistory } from "../../../../../../src/orchestration/modules/learning/curation/memory-journal.js"
import { memoryCurationProposedFact, memoryWrittenFact } from "../../../../../../src/workflows/learning/memory/memory-fact-writers.js"
import type { LearningScope } from "../../../../../../src/infra/definitions/learning/learning-scope.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { runMemoryCommand } from "../../../../../../src/orchestration/modules/learning/review/memory-command.js"
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"

const tempDir = temporaryDirectories()
let store: LocalSqliteEventStore
let writer: SessionFactWriter

beforeEach(() => {
  store = createSqliteEventStore(join(tempDir("memory-journal-"), "flywheel.sqlite"))
  writer = createSessionFactWriter({ sessionId: "s1", writer: asAsyncEventWriter(store) })
})

afterEach(() => {
  writer.dispose()
  store.close()
})

const hash = (n: number): string => n.toString(16).padStart(64, "0")

async function write(target: LearningScope, from: number | null, to: number, added: string[] = [], removed: string[] = []): Promise<void> {
  await writer.record(memoryWrittenFact({
    target, action: "batch", origin: { kind: "agent", sessionId: "s1" }, mutationId: `m${to}`, contentHash: hash(to),
    changes: { previousContentHash: from === null ? null : hash(from), added: added.map((content) => ({ content, protected: false })), removed: removed.map((content) => ({ content, protected: false })) },
  }))
}

function input(project: number, fill = 0.1, instructions = "i", entries = 1): MemoryCurationState {
  return {
    stores: {
      project: { entries: Array.from({ length: entries }, (_, n) => ({ content: `Entry ${n}.`, protected: false })), contentHash: hash(project), fill },
      global: { entries: [], contentHash: hash(0), fill: 0 },
    },
    instructions: { text: instructions, labels: [], userGlobalText: "" },
    identities: { project: hash(project), global: hash(0), instructions, globalInstructions: "gi" },
  }
}

async function propose(inputs: MemoryCurationState["identities"], operations: Parameters<typeof memoryCurationProposedFact>[0]["result"] = { kind: "proposed", operations: [] }): Promise<void> {
  await writer.record(memoryCurationProposedFact({ proposalId: hash(999), sessionId: "s1", trigger: { kind: "requested" }, model: "m", inputs, result: operations }))
}

describe("memory history", () => {
  it("offers both memory actions as a notice with no argument and warns for a wrong word", async () => {
    const host = { session: undefined, directories: testDirectories("/scratch"), authDirectory: () => "/scratch", projectionReader: asAsyncEventReadSurface(store), runOwnedCommand: undefined }
    expect(await runMemoryCommand(host, undefined)).toEqual({ kind: "message", message: "Use /memory maintain to tidy saved memories, or /memory history to see what was saved." })
    expect((await runMemoryCommand(host, "wrong")).kind).toBe("warning")
  })

  it("lists writes and proposals newest first, marking unrecorded changes before and between writes", async () => {
    await write("global", 4, 5, ["Prefers tabs."])
    await write("project", null, 1, ["Use bun."])
    await propose(input(1).identities)
    await write("project", 7, 2, ["Prefers tabs."], ["Use bun."])

    const rows = memoryHistoryRows(await memoryJournal(asAsyncEventReadSurface(store)).replay())

    expect(rows.map((row) => row.kind)).toEqual(["write", "gap", "proposal", "write", "write", "gap"])
    const text = renderMemoryHistory(rows)
    expect(text).toContain("+ Prefers tabs.")
    expect(text).toContain("- Use bun.")
    expect(text).toContain("changed without a recorded write")
  })

  it("skips a fact it cannot read and keeps folding the facts after it", async () => {
    // A development build before the first release of curation proposals
    // recorded each entry as its bare text, with no sha256.
    store.append({
      aggregateId: "session:s1", type: "memory.curation.proposed", version: 1, timestamp: Date.now(), actor: "agent", sessionId: "s1",
      payload: {
        proposalId: hash(998), sessionId: "s1", trigger: { kind: "automatic", reasons: [{ target: "project", reason: "fill" }] }, model: "m", inputs: input(1).identities,
        result: { kind: "proposed", operations: [{ kind: "rewrite", target: "project", entry: "Use bun.", content: "Use Bun.", reason: "Casing." }] },
      },
    })
    await write("project", 1, 2, ["Prefers tabs."])
    await propose(input(2).identities)

    const journal = await memoryJournal(asAsyncEventReadSurface(store)).replay()

    expect(memoryHistoryRows(journal).map((row) => row.kind)).toEqual(["proposal", "write", "gap"])
    expect(journal.latestProposal?.proposal.proposalId).toBe(hash(999))
  })

  it("filters proposals by the store their operations touch", async () => {
    await propose(input(1).identities, { kind: "proposed", operations: [{ kind: "delete", target: "project", entry: { content: "Use bun.", sha256: hash(3) }, reason: "Stale." }] })
    await propose(input(1).identities)
    const journal = await memoryJournal(asAsyncEventReadSurface(store)).replay()

    expect(memoryHistoryRows(journal, "global").map((row) => row.kind)).toEqual(["proposal"])
    expect(memoryHistoryRows(journal, "project").map((row) => row.kind)).toEqual(["proposal", "proposal"])
  })
})

describe("memory curation triggers", () => {
  it("curates a nonempty store once across two chats after five writes, then waits for changed inputs", async () => {
    for (let n = 1; n <= 5; n++) await write("project", n - 1, n)
    const reader = asAsyncEventReadSurface(store)
    const journal = await memoryJournal(reader).replay()
    expect(memoryCurationReasons(journal, input(5, 0, "i", 0))).toEqual([])
    expect(memoryCurationReasons(journal, input(5))).toEqual([{ target: "project", reason: "writes" }])

    let runs = 0
    const check = () => evaluateMemoryCurationTriggers({
      reader,
      read: () => ({ kind: "ready", state: input(5) }),
      run: async (state) => { runs++; await propose(state.identities) },
    })
    await Promise.all([check(), check()])
    expect(runs).toBe(1)

    const reviewed = await memoryJournal(reader).replay()
    expect(memoryCurationReasons(reviewed, input(5, 0.95))).toEqual([])
    expect(memoryCurationReasons(reviewed, input(6, 0.95))).toEqual([{ target: "project", reason: "fill" }])
    expect(memoryCurationReasons(reviewed, input(5, 0.1, "changed"))).toEqual([{ target: "project", reason: "instructions" }])
  })

  it("does not make a store due again through the maintenance writes of its own proposal", async () => {
    const reader = asAsyncEventReadSurface(store)
    await propose(input(5).identities)
    for (let n = 6; n <= 10; n++) {
      await writer.record(memoryWrittenFact({
        target: "project", action: "batch", origin: { kind: "curation", proposalId: hash(999) }, mutationId: `m${n}`, contentHash: hash(n),
        changes: { previousContentHash: hash(n - 1), added: [{ content: `Merged ${n}.`, protected: false }], removed: [] },
      }))
    }
    expect(memoryCurationReasons(await memoryJournal(reader).replay(), input(10, 0.95))).toEqual([])
    expect(renderMemoryHistory(memoryHistoryRows(await memoryJournal(reader).replay()))).toContain(`project batch by memory maintenance of proposal ${hash(999).slice(0, 12)}`)

    await write("project", 10, 11)
    expect(memoryCurationReasons(await memoryJournal(reader).replay(), input(11, 0.95))).toEqual([{ target: "project", reason: "fill" }])
  })

  it("costs the same reads per settled review whatever the history length", async () => {
    const costOfOneCheck = async (history: number): Promise<number> => {
      for (let n = 1; n <= history; n++) await write("project", n - 1, n)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const check = () => evaluateMemoryCurationTriggers({ reader: counter.reader, read: () => ({ kind: "ready", state: input(1) }), run: async () => {} })
      await check()
      counter.take()
      await write("project", history, history + 1)
      await check()
      const requests = counter.take()
      return requests.reduce((facts, request) => facts + request.facts, 0) * 1000 + requests.length
    }

    const short = await costOfOneCheck(3)
    // One new fact read since the last check.
    expect(Math.floor(short / 1000)).toBe(1)
    writer.dispose()
    store.close()
    store = createSqliteEventStore(join(tempDir("memory-journal-"), "flywheel.sqlite"))
    writer = createSessionFactWriter({ sessionId: "s1", writer: asAsyncEventWriter(store) })
    expect(await costOfOneCheck(30)).toBe(short)
  })
})
