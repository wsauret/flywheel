import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { applyMemoryBatch, createMemoryStoreConfig, readMemoryStore, type MemoryStoreConfig } from "../../../../../../src/orchestration/modules/learning/memory-store.js"
import { buildMemoryCurationInput, readMemoryCurationState } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-contract.js"
import { curateMemory } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation.js"
import { applyMemoryCuration, type MemoryCurationApplyDeps } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-apply.js"
import type { AgentInstructionSet } from "../../../../../../src/orchestration/agent-runtime/request/prompt/instructions/project-instructions.js"
import { testSkillRevision } from "../../../../../helpers/skill-fixtures.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const tempDir = temporaryDirectories()
let store: LocalSqliteEventStore
let writer: SessionFactWriter
let config: MemoryStoreConfig
let instructions: AgentInstructionSet

beforeEach(() => {
  const root = tempDir("memory-curation-apply-")
  store = createSqliteEventStore(join(root, "flywheel.sqlite"))
  writer = createSessionFactWriter({ sessionId: "s1", writer: asAsyncEventWriter(store) })
  const project = join(root, "project")
  const home = join(root, "home")
  mkdirSync(join(project, ".flywheel", "memory"), { recursive: true })
  mkdirSync(join(home, ".flywheel", "memory"), { recursive: true })
  writeFileSync(join(project, ".flywheel", "memory", "MEMORY.json"), JSON.stringify({ version: 1, entries: [
    { content: "Run bun test for unit tests.", protected: false },
    { content: "Unit tests run with bun.", protected: false },
    { content: "Prefers short replies.", protected: false },
    { content: "Release notes come from commits.", protected: false },
  ] }))
  config = createMemoryStoreConfig(project, home)
  instructions = { text: "# AGENTS.md\n\nKeep commits small.", labels: ["AGENTS.md"], userGlobalText: "" }
})

afterEach(() => {
  writer.dispose()
  store.close()
})

async function proposal(operations: readonly object[], options: { readonly skills?: boolean } = {}): Promise<string> {
  const read = readMemoryCurationState(config, instructions)
  if (read.kind !== "ready") throw new Error(read.reason)
  const outcome = await curateMemory({
    input: buildMemoryCurationInput({ state: read.state, skills: options.skills ? testSkillRevision([]) : undefined, today: "2026-12-05" }),
    request: async () => ({ output: JSON.stringify({ operations }), model: "m" }),
    record: async (fact) => { await writer.record(fact) },
    sessionId: "s1",
    trigger: { kind: "requested" },
  })
  if (outcome.kind !== "recorded" || outcome.proposal.result.kind !== "proposed") throw new Error("expected a proposal")
  return outcome.proposal.proposalId
}

function deps(): MemoryCurationApplyDeps & { readonly writes: string[] } {
  const writes: string[] = []
  return {
    writes,
    reader: asAsyncEventReadSurface(store),
    config,
    write: async (target, operations) => {
      writes.push(`${target}:${operations.map((operation) => operation.action).join(",")}`)
      return applyMemoryBatch(config, target, operations)
    },
  }
}

const entries = (target: "project" | "global"): string[] => {
  const file = target === "project" ? config.locations.project : config.locations.global
  return JSON.parse(readFileSync(join(file.baseDir, file.relativePath), "utf8")).entries.map((entry: { content: string }) => entry.content)
}

describe("applyMemoryCuration", () => {
  it("applies only the chosen operations to the exact entries the proposal named", async () => {
    const id = await proposal([
      { op: "merge", entries: ["p1", "p2"], content: "Run unit tests with bun test.", reason: "Same fact." },
      { op: "delete", entry: "p4", reason: "Stale." },
    ])

    const result = await applyMemoryCuration(deps(), { proposalId: id, chosen: [1] })

    expect(result).toEqual({ kind: "applied", written: ["project"], leftInMemory: [] })
    expect(entries("project")).toEqual(["Run unit tests with bun test.", "Prefers short replies.", "Release notes come from commits."])
  })

  it("adds a moved entry to the other store before it removes it", async () => {
    const id = await proposal([{ op: "move", entry: "p3", destination: { kind: "memory" }, reason: "Follows the person." }])
    const probe = deps()

    expect(await applyMemoryCuration(probe, { proposalId: id, chosen: [1] })).toEqual({ kind: "applied", written: ["global", "project"], leftInMemory: [] })
    expect(probe.writes).toEqual(["global:add", "project:remove"])
    expect(entries("global")).toEqual(["Prefers short replies."])
    expect(entries("project")).not.toContain("Prefers short replies.")
  })

  it("removes a move to an instruction file only when the chat reports the destination written", async () => {
    const id = await proposal([
      { op: "move", entry: "p4", destination: { kind: "instructions", file: "AGENTS.md" }, reason: "A repository rule." },
      { op: "delete", entry: "p3", reason: "Stale." },
    ])

    expect(await applyMemoryCuration(deps(), { proposalId: id, chosen: [1, 2], moved: [] })).toEqual({ kind: "applied", written: ["project"], leftInMemory: [{ operation: 1, destination: "instruction file AGENTS.md", entry: "Release notes come from commits." }] })
    expect(entries("project")).toEqual(["Run bun test for unit tests.", "Unit tests run with bun.", "Release notes come from commits."])
  })

  it("frees the space of a move to a skill in the same batch as the other chosen edits of its store", async () => {
    config = { ...config, limits: { project: 2_500, global: 60 } }
    await applyMemoryBatch(config, "global", [
      { action: "add", content: "Username rule for branch names." },
      { action: "add", content: "Short replies." },
    ])
    const id = await proposal([
      { op: "move", entry: "g1", destination: { kind: "skill", id: "git-branch-creation" }, reason: "Belongs to the skill." },
      { op: "rewrite", entry: "g2", content: "Prefers short, direct replies in chat.", reason: "Clearer." },
    ], { skills: true })
    const probe = deps()

    expect(await applyMemoryCuration(probe, { proposalId: id, chosen: [1, 2], moved: [1] })).toEqual({ kind: "applied", written: ["global"], leftInMemory: [] })
    expect(probe.writes).toEqual(["global:remove,replace"])
    expect(entries("global")).toEqual(["Prefers short, direct replies in chat."])
  })

  it("applies the chosen operations when other entries and the instructions changed since the proposal", async () => {
    const id = await proposal([{ op: "delete", entry: "p4", reason: "Stale." }])
    instructions = { ...instructions, text: `${instructions.text}\nNew rule.` }
    await applyMemoryBatch(config, "project", [{ action: "replace", oldText: "Prefers short replies.", content: "Prefers very short replies." }])

    expect(await applyMemoryCuration(deps(), { proposalId: id, chosen: [1] })).toEqual({ kind: "applied", written: ["project"], leftInMemory: [] })
    expect(entries("project")).toEqual(["Run bun test for unit tests.", "Unit tests run with bun.", "Prefers very short replies."])
  })

  it("applies nothing when a chosen entry changed since the proposal", async () => {
    const id = await proposal([
      { op: "delete", entry: "p1", reason: "Stale." },
      { op: "move", entry: "p3", destination: { kind: "memory" }, reason: "Follows the person." },
    ])
    await applyMemoryBatch(config, "project", [{ action: "replace", oldText: "Prefers short replies.", content: "Prefers very short replies." }])
    const probe = deps()

    expect(await applyMemoryCuration(probe, { proposalId: id, chosen: [1, 2] })).toMatchObject({ kind: "refused", written: [] })
    expect(probe.writes).toEqual([])
    expect(entries("project")).toContain("Run bun test for unit tests.")
    expect(readMemoryStore(config, "global")).toMatchObject({ ok: true, entries: [] })
  })
})
