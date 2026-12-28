import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createMemoryStoreConfig, type MemoryStoreConfig } from "../../../../../../src/orchestration/modules/learning/memory-store.js"
import { buildMemoryCurationInput, readMemoryCurationState } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-contract.js"
import { curateMemory, type MemoryCurationProposal, type MemoryCurationRequest } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation.js"
import { applyMemoryCuration } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-apply.js"
import { maintainMemory } from "../../../../../../src/orchestration/modules/learning/curation/memory-maintenance.js"
import { memoryHistoryRows, memoryJournal, renderMemoryHistory } from "../../../../../../src/orchestration/modules/learning/curation/memory-journal.js"
import { auditedMemoryWrite, curationBatchWrite } from "../../../../../../src/orchestration/modules/learning/memory-write.js"
import type { AgentInstructionSet } from "../../../../../../src/orchestration/agent-runtime/request/prompt/instructions/project-instructions.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const tempDir = temporaryDirectories()
let store: LocalSqliteEventStore
let writer: SessionFactWriter
let config: MemoryStoreConfig
let projectRoot: string
const instructions: AgentInstructionSet = { text: "# AGENTS.md\n\nKeep commits small.", labels: ["AGENTS.md"], userGlobalText: "" }

const ENTRIES = [
  { content: "Run bun test for unit tests.", protected: false },
  { content: "Unit tests run with bun.", protected: false },
  { content: "The user likes short replies, mostly.", protected: false },
  { content: "Release notes come from commits.", protected: false },
  { content: "Commits stay small.", protected: false },
  { content: "Never push on Fridays.", protected: true },
  { content: "Deploys go through staging first.", protected: false },
]

beforeEach(() => {
  const root = tempDir("memory-maintenance-")
  store = createSqliteEventStore(join(root, "flywheel.sqlite"))
  writer = createSessionFactWriter({ sessionId: "s1", writer: asAsyncEventWriter(store) })
  projectRoot = join(root, "project")
  const home = join(root, "home")
  mkdirSync(join(projectRoot, ".flywheel", "memory"), { recursive: true })
  mkdirSync(join(home, ".flywheel", "memory"), { recursive: true })
  writeFileSync(join(projectRoot, ".flywheel", "memory", "MEMORY.json"), JSON.stringify({ version: 1, entries: ENTRIES }))
  config = createMemoryStoreConfig(projectStateDir(projectRoot), home)
})

afterEach(() => {
  writer.dispose()
  store.close()
})

/** Operation 1 merges, 2 rewrites, 3 deletes, 4 claims a duplicate, 5 flags
 *  a protected entry, and 6 moves an entry to global memory. */
const OPERATIONS = [
  { op: "merge", entries: ["p1", "p2"], content: "Run unit tests with bun test.", reason: "Same fact." },
  { op: "rewrite", entry: "p3", content: "The user prefers short replies.", reason: "Clearer." },
  { op: "delete", entry: "p4", reason: "Trivial." },
  { op: "rewrite", entry: "p5", content: "Keep commits small.", reason: "Matches the instructions.", claim: "duplicate", quote: "Keep commits small." },
  { op: "flag", entry: "p6", reason: "Looks stale." },
  { op: "move", entry: "p7", destination: { kind: "memory" }, reason: "Applies everywhere." },
]

async function propose(): Promise<MemoryCurationProposal> {
  const read = readMemoryCurationState(config, instructions)
  if (read.kind !== "ready") throw new Error(read.reason)
  const outcome = await curateMemory({
    input: buildMemoryCurationInput({ state: read.state, skills: undefined, today: "2026-12-06" }),
    request: async () => ({ output: JSON.stringify({ operations: OPERATIONS }), model: "curator" }),
    record: async (fact) => { await writer.record(fact) },
    sessionId: "s1",
    trigger: { kind: "automatic", reasons: [{ target: "project", reason: "fill" }] },
  })
  if (outcome.kind !== "recorded" || outcome.proposal.result.kind !== "proposed") throw new Error("expected a proposal")
  return outcome.proposal
}

/** Maintenance wired as a chat wires it: the audited memory writer under the
 *  proposal's curation origin, and a check that answers `verdicts`. */
async function maintain(proposal: MemoryCurationProposal, answer: (candidates: readonly number[]) => string | Error | undefined) {
  const checked: number[][] = []
  const request: MemoryCurationRequest = async (_systemPrompt, instruction) => {
    const parsed: { candidates: { id: number }[] } = JSON.parse(instruction)
    const candidates = parsed.candidates.map((candidate) => candidate.id)
    checked.push(candidates)
    const output = answer(candidates)
    if (output instanceof Error) throw output
    return output === undefined ? undefined : { output, model: "checker" }
  }
  const reader = asAsyncEventReadSurface(store)
  const write = auditedMemoryWrite({ config, origin: { kind: "curation", proposalId: proposal.proposalId }, projectRoot, writer, reader })
  const outcome = await maintainMemory({
    proposal,
    config,
    request,
    apply: (chosen) => applyMemoryCuration({ reader, config, write: curationBatchWrite(write, config, () => {}) }, { proposalId: proposal.proposalId, chosen }),
  })
  return { outcome, checked }
}

const verdicts = (equivalent: readonly number[]) => (candidates: readonly number[]) =>
  JSON.stringify({ verdicts: candidates.map((id) => ({ id, verdict: equivalent.includes(id) ? "equivalent" : "changed" })) })

const projectEntries = (): string[] =>
  JSON.parse(readFileSync(join(projectRoot, ".flywheel", "memory", "MEMORY.json"), "utf8")).entries.map((entry: { content: string }) => entry.content)

describe("unattended memory maintenance", () => {
  it("checks only same-store rewrites and merges without a claim, and applies the equivalent ones through audited writes", async () => {
    const proposal = await propose()

    const { outcome, checked } = await maintain(proposal, verdicts([1, 2]))

    expect(checked).toEqual([[1, 2]])
    expect(outcome.kind === "applied" && outcome.result.kind).toBe("applied")
    expect(projectEntries()).toEqual([
      "Run unit tests with bun test.",
      "The user prefers short replies.",
      "Release notes come from commits.",
      "Commits stay small.",
      "Never push on Fridays.",
      "Deploys go through staging first.",
    ])
    const journal = await memoryJournal(asAsyncEventReadSurface(store)).replay()
    expect(journal.writes.map((record) => record.write.origin)).toEqual([{ kind: "curation", proposalId: proposal.proposalId }])
    const history = renderMemoryHistory(memoryHistoryRows(journal))
    expect(history).toContain(`curation proposal ${proposal.proposalId.slice(0, 12)} (automatic: project fill)`)
    expect(history).toContain("+ Run unit tests with bun test.")
    expect(history).toContain("- Unit tests run with bun.")
  })

  it("applies only the candidates the check judges equivalent", async () => {
    const proposal = await propose()

    await maintain(proposal, verdicts([2]))

    expect(projectEntries()).toContain("Run bun test for unit tests.")
    expect(projectEntries()).toContain("The user prefers short replies.")
  })

  const failedChecks: readonly [string, () => string | Error | undefined][] = [
    ["a malformed answer", () => "Both look fine."],
    ["an invalid verdict alongside a valid one", () => JSON.stringify({ verdicts: [{ id: 1, verdict: "equivalent" }, { id: 2, verdict: "uncertain" }] })],
    ["an answer without a verdict for every candidate", () => JSON.stringify({ verdicts: [{ id: 1, verdict: "equivalent" }] })],
    ["no answer", () => undefined],
    ["a failed request", () => new Error("provider down")],
  ]
  it.each(failedChecks)("writes nothing after %s", async (_name, answer) => {
    const proposal = await propose()

    const { outcome } = await maintain(proposal, answer)

    expect(outcome).toEqual({ kind: "unchanged" })
    expect(projectEntries()).toEqual(ENTRIES.map((entry) => entry.content))
    expect((await memoryJournal(asAsyncEventReadSurface(store)).replay()).writes).toEqual([])
  })

  it("leaves an operation whose entry was edited after the review, and keeps the hand edit", async () => {
    const proposal = await propose()
    const edited = ENTRIES.map((entry) => entry.content === "Unit tests run with bun." ? { ...entry, content: "Unit tests run with bun test --bail." } : entry)
    writeFileSync(join(projectRoot, ".flywheel", "memory", "MEMORY.json"), JSON.stringify({ version: 1, entries: edited }))

    const { checked } = await maintain(proposal, verdicts([1, 2]))

    expect(checked).toEqual([[2]])
    expect(projectEntries()).toContain("Unit tests run with bun test --bail.")
    expect(projectEntries()).toContain("Run bun test for unit tests.")
    expect(projectEntries()).toContain("The user prefers short replies.")
  })
})
