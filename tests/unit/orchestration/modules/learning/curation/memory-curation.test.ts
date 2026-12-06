import { describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { memoryCurationProposalsEnabled } from "../../../../../../src/orchestration/modules/learning/config.js"
import { createMemoryStoreConfig } from "../../../../../../src/orchestration/modules/learning/memory-store.js"
import { buildMemoryCurationInput, decodeMemoryCuration, readMemoryCurationState, type MemoryCurationInput } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation-contract.js"
import { curateMemory, memoryCurationApplyInstructions, memoryCurationChoices } from "../../../../../../src/orchestration/modules/learning/curation/memory-curation.js"
import { contentEvidence } from "../../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import type { MemoryCurationProposedFact } from "../../../../../../src/workflows/learning/memory/memory-facts.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { testSkill, testSkillRevision } from "../../../../../helpers/skill-fixtures.js"

const tempDir = temporaryDirectories()

const SECRET = ["sk", "proj", "aB3".repeat(12)].join("-")
const entry = (content: string) => ({ content, sha256: contentEvidence(content).sha256 })

function prepare(options: { skills?: boolean; extraEntry?: string } = {}): MemoryCurationInput {
  const root = tempDir("memory-curation-")
  const project = join(root, "project")
  const home = join(root, "home")
  mkdirSync(join(project, ".flywheel", "memory"), { recursive: true })
  mkdirSync(join(home, ".flywheel", "memory"), { recursive: true })
  writeFileSync(join(project, ".flywheel", "memory", "MEMORY.json"), JSON.stringify({ version: 1, entries: [
    { content: "Run bun test for unit tests.", protected: false },
    { content: "Never push on Fridays.", protected: true },
    { content: "Unit tests run with bun.", protected: false },
    ...(options.extraEntry ? [{ content: options.extraEntry, protected: false }] : []),
  ] }))
  writeFileSync(join(home, ".flywheel", "memory", "USER.json"), JSON.stringify({ version: 1, entries: [{ content: "Prefers short replies.", protected: false }] }))
  const read = readMemoryCurationState(createMemoryStoreConfig(project, home), {
    text: "# AGENTS.md\n\n- Run bun run test before committing.\n- Keep commits small.",
    labels: ["AGENTS.md"],
    userGlobalText: "",
  })
  if (read.kind !== "ready") throw new Error(read.reason)
  return buildMemoryCurationInput({
    state: read.state,
    skills: options.skills === false ? undefined : testSkillRevision([
      testSkill("bundled-skill"),
      testSkill("own-skill", { managed: "flywheel", source: { kind: "filesystem", authority: "external", reach: "global", packageDir: "/x", owned: true, canonicalDir: "/x", canonicalId: "x", linked: false } }),
      testSkill("unmanaged-skill", { source: { kind: "filesystem", authority: "external", reach: "global", packageDir: "/z", owned: true, canonicalDir: "/z", canonicalId: "z", linked: false } }),
      testSkill("shared-skill", { managed: "user", source: { kind: "filesystem", authority: "external", reach: "global", packageDir: "/y", owned: false, canonicalDir: "/y", canonicalId: "y", linked: false } }),
    ]),
    today: "2026-12-05",
  })
}

const answer = (operations: readonly object[]) => JSON.stringify({ operations })

describe("memory curation decoder", () => {
  it("resolves every operation to the exact entry text it touches", () => {
    const decoded = decodeMemoryCuration(prepare(), answer([
      { op: "merge", entries: ["p1", "p3"], content: "Run unit tests with bun test.", reason: "Same fact twice." },
      { op: "flag", entry: "p2", reason: "Looks stale." },
      { op: "move", entry: "g1", destination: { kind: "skill", id: "own-skill" }, reason: "Belongs with the skill." },
    ]))

    expect(decoded).toEqual({ kind: "proposed", operations: [
      { kind: "merge", target: "project", reason: "Same fact twice.", entries: [entry("Run bun test for unit tests."), entry("Unit tests run with bun.")], content: "Run unit tests with bun test." },
      { kind: "flag", target: "project", reason: "Looks stale.", entry: entry("Never push on Fridays.") },
      { kind: "move", target: "global", reason: "Belongs with the skill.", entry: entry("Prefers short replies."), destination: { kind: "skill", skillId: "own-skill", existing: true } },
    ] })
  })

  it.each([
    ["a change to a protected entry", [{ op: "delete", entry: "p2", reason: "r" }], "protected entry"],
    ["a flag on an editable entry", [{ op: "flag", entry: "p1", reason: "r" }], "flags an editable entry"],
    ["a bundled skill destination", [{ op: "move", entry: "p1", destination: { kind: "skill", id: "bundled-skill" }, reason: "r" }], "bundled skill"],
    ["a skill Flywheel does not manage", [{ op: "move", entry: "p1", destination: { kind: "skill", id: "shared-skill" }, reason: "r" }], "does not manage"],
    ["an owned skill without a managed contract", [{ op: "move", entry: "p1", destination: { kind: "skill", id: "unmanaged-skill" }, reason: "r" }], "does not manage"],
    ["an unloaded instruction file", [{ op: "move", entry: "p1", destination: { kind: "instructions", file: "OTHER.md" }, reason: "r" }], "instruction file that is not loaded"],
    ["an unknown entry", [{ op: "delete", entry: "p9", reason: "r" }], "entry that the stores do not hold"],
    ["an entry named twice", [{ op: "delete", entry: "p1", reason: "r" }, { op: "rewrite", entry: "p1", content: "x", reason: "r" }], "already names"],
    ["an op outside the set", [{ op: "archive", entry: "p1", reason: "r" }], "not rewrite, merge, move, delete, or flag"],
    ["a claim quoting no authority line", [{ op: "delete", entry: "p1", reason: "r", claim: "duplicate", quote: "Never run tests." }], "not one complete line"],
    ["a claim quoting only part of a line", [{ op: "delete", entry: "p1", reason: "r", claim: "duplicate", quote: "bun run test" }], "not one complete line"],
    ["a duplicate claim without a quote", [{ op: "delete", entry: "p1", reason: "r", claim: "duplicate" }], "without a quote"],
  ])("refuses %s", (_name, operations, reason) => {
    const decoded = decodeMemoryCuration(prepare(), answer(operations))
    expect(decoded.kind).toBe("refused")
    expect(decoded.kind === "refused" && decoded.reason).toContain(reason)
  })

  it("admits a claim that quotes one complete loaded instruction line", () => {
    expect(decodeMemoryCuration(prepare(), answer([{ op: "delete", entry: "p1", reason: "Stated already.", claim: "duplicate", quote: "Run bun run test before committing." }]))).toEqual({
      kind: "proposed",
      operations: [{ kind: "delete", target: "project", reason: "Stated already.", entry: entry("Run bun test for unit tests."), claim: { kind: "duplicate", quote: "Run bun run test before committing." } }],
    })
  })

  it("offers no skill destination while Skills is off", () => {
    const input = prepare({ skills: false })
    expect(input.systemPrompt).not.toContain("skill")
    expect(JSON.parse(input.instruction)).not.toHaveProperty("skills")
    const decoded = decodeMemoryCuration(input, answer([{ op: "move", entry: "p1", destination: { kind: "skill", id: "own-skill" }, reason: "r" }]))
    expect(decoded).toEqual({ kind: "refused", reason: "Operation 1 moves to a skill while skills are off." })
  })

  it("redacts credentials in the request and never repeats model text in a refusal", () => {
    const input = prepare({ extraEntry: `Token is ${SECRET}` })
    expect(input.instruction).not.toContain(SECRET)
    const decoded = decodeMemoryCuration(input, answer([{ op: `delete ${SECRET}`, entry: "p1", reason: "r" }]))
    expect(decoded.kind === "refused" && decoded.reason).not.toContain(SECRET)
  })

  it("refuses an answer that is not one operations object", () => {
    expect(decodeMemoryCuration(prepare(), "Sure! Here are my thoughts.")).toEqual({ kind: "refused", reason: "The curation answer was not JSON." })
    expect(decodeMemoryCuration(prepare(), JSON.stringify({ operations: [], note: "x" })).kind).toBe("refused")
  })
})

describe("curateMemory", () => {
  it("records one proposal bound to the input identities, and offers a choice per changing operation", async () => {
    const input = prepare()
    const recorded: MemoryCurationProposedFact[] = []
    const outcome = await curateMemory({
      input,
      request: async (systemPrompt, instruction) => {
        expect(systemPrompt).toContain("Return exactly one JSON object")
        expect(JSON.parse(instruction).stores[0].entries[1]).toEqual({ id: "p2", protected: true, content: "Never push on Fridays." })
        return { output: answer([{ op: "delete", entry: "p3", reason: "Duplicate." }, { op: "flag", entry: "p2", reason: "Stale?" }]), model: "test-model" }
      },
      record: async (fact) => { recorded.push(fact) },
      sessionId: "s1",
      trigger: { kind: "requested" },
    })

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.payload.inputs).toEqual(input.identities)
    expect(input.identities.project).toMatch(/^[0-9a-f]{64}$/)
    expect(outcome.kind === "recorded" && memoryCurationChoices(outcome.proposal)).toEqual([
      { label: "1. Delete project entry", description: "Delete a project memory entry: Duplicate." },
    ])
  })

  it("records nothing when the model gives no answer", async () => {
    const recorded: unknown[] = []
    const outcome = await curateMemory({ input: prepare(), request: async () => undefined, record: async (fact) => { recorded.push(fact) }, sessionId: null, trigger: { kind: "requested" } })
    expect(outcome.kind).toBe("unavailable")
    expect(recorded).toEqual([])
  })
})

describe("memory curation apply instructions", () => {
  it("only reports a proposal that has nothing to choose or no question to ask it with", async () => {
    const recordProposal = async (operations: readonly object[]) => {
      const outcome = await curateMemory({ input: prepare(), request: async () => ({ output: answer(operations), model: "m" }), record: async () => {}, sessionId: null, trigger: { kind: "requested" } })
      if (outcome.kind !== "recorded") throw new Error("expected a proposal")
      return outcome.proposal
    }
    const flagOnly = await recordProposal([{ op: "flag", entry: "p2", reason: "Stale?" }])
    const deleting = await recordProposal([{ op: "delete", entry: "p1", reason: "Duplicate." }])

    expect(memoryCurationApplyInstructions(flagOnly, { ask: true, skills: true })).toContain("Apply none of it")
    expect(memoryCurationApplyInstructions(deleting, { ask: false, skills: true })).toContain("Apply none of it")
    const asking = memoryCurationApplyInstructions(deleting, { ask: true, skills: false })
    expect(asking).toContain(`proposal_id "${deleting.proposalId}"`)
    expect(asking.match(/"apply_curation"/g)).toHaveLength(1)
    expect(asking).not.toContain("skill_manage")
  })
})

describe("automatic curation setting", () => {
  it("is on by default and turns off with memory.curation_proposals", () => {
    expect(memoryCurationProposalsEnabled({})).toBe(true)
    expect(memoryCurationProposalsEnabled({ memory: { review_interval_turns: 10, curation_proposals: false } })).toBe(false)
  })
})
