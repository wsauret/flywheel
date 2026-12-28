import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { createSqliteEventInserter } from "../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { createSqliteEventReadSurface } from "../../../../../src/infra/substrate/store/sqlite-event-read-surface.js"
import { asAsyncEventReadSurface, type GuardedEventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { commitWorkflowRecovery } from "../../../../../src/orchestration/workflow-host/recovery-commit.js"
import { buildContextInputSeededFact, type WorkflowContextFact } from "../../../../../src/workflows/context-bundle/context-facts.js"
import { compileWorkflowControl } from "../../../../../src/workflows/vm/compile/compile.js"
import { composeWorkflowProposal } from "../../../../../src/workflows/vm/control/proposal-composition.js"
import { replayWorkflowControl } from "../../../../../src/workflows/vm/recovery/fact-fold.js"
import { recoverWorkflowControl, workflowRecoveryBasis } from "../../../../../src/workflows/vm/recovery/recovery.js"
import { buildDefinitionIdentityMigratedFact, buildWorkflowControlInitializedFact, buildWorkflowControlRecoveredFact } from "../../../../../src/workflows/control-facts/family.js"
import { buildAttemptSucceededFact } from "../../../../../src/workflows/vm/transitions/fact-drafts.js"
import { parseWorkflowSessionFact, type WorkflowSessionFact } from "../../../../../src/workflows/vm/facts/session-facts.js"
import { initializeWorkflow, transitionDecodedWorkflow } from "../../../../../src/workflows/vm/control/transition.js"
import { testSkillRevision } from "../../../../helpers/skill-fixtures.js"
import { resolveWorkflowAgents } from "../../../../../src/workflows/definitions/agent-resolution.js"
import { createMemoryStore } from "../host-test-support.js"
import { recoveredWorkflowRoot, storedWorkflowFacts } from "../../../../helpers/workflow-root-fixtures.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"
import { planStoredAttachment } from "../../../../../src/infra/substrate/stored-images.js"
import type { SessionContentNodeRow } from "../../../../../src/infra/substrate/session-content.js"

const databases: Database[] = []
afterEach(() => { for (const db of databases.splice(0)) db.close() })

const findings = { type: "list", description: "The findings.", max: 3, unique: "id", of: { type: "object", fields: { id: { type: "string", description: "The id." } } } }

/** One phase of one agent with an inline brief. */
const phase = (id: string, extra: { readonly [key: string]: unknown } = {}) => ({ phase: id, brief: `Do the ${id} work.`, name: id, writes: [], ...extra })
const lister = (id: string) => phase(id, { output: { summary: "The findings.", fields: { findings } } })

const skills = testSkillRevision([])
const definitionOf = (phases: readonly unknown[]) => loadedWorkflow({ id: "recovery", name: "Recovery", phases })
/** The four phases of the stored history: A completed, B running, C and D
 *  pending. */
const HISTORY_PHASES = ["work", "review", "fix", "check"].map((id) => phase(id))

function initialized(phases: readonly unknown[]) {
  const definition = definitionOf(phases)
  const root = buildWorkflowControlInitializedFact(compileWorkflowControl(definition, resolveWorkflowAgents(definition), { skills }))
  if (root.type !== "workflow.control.initialized") throw new Error("Expected initialized root")
  return root
}

function history(seed = buildContextInputSeededFact("recovery", "Original task"), sessionContentNodes: readonly SessionContentNodeRow[] = []) {
  const db = new Database(":memory:")
  databases.push(db)
  const inserter = createSqliteEventInserter(db)
  if (sessionContentNodes.length > 0) inserter.stageSessionContentNodes("session", sessionContentNodes)
  const reader = createSqliteEventReadSurface(db)
  const append = (facts: readonly WorkflowSessionFact[]) => inserter.insertEventRows(facts.map((fact) => ({
    ...fact, id: crypto.randomUUID(), aggregateId: "workflow:session", sessionId: "session", timestamp: 1,
  })))
  const root = initialized(HISTORY_PHASES)
  append([root])
  const companions = [
    parseWorkflowSessionFact({ type: "queue.deleted", version: 1, actor: "flywheel", payload: {} }),
    seed,
  ]
  const commit = (result: ReturnType<typeof transitionDecodedWorkflow>) => {
    const composed = composeWorkflowProposal(result, companions)
    if (composed.command.kind !== "commit" || !composed.state.context.pending) throw new Error("Expected proposal")
    append(composed.command.proposal.facts)
    return transitionDecodedWorkflow(composed.state, {
      type: "COMMIT_SUCCEEDED", proposalId: composed.command.proposal.proposalId,
      aggregateSeq: composed.state.context.pending.proposedCommitted.aggregateSeq,
    })
  }
  const prepared = commit(transitionDecodedWorkflow(initializeWorkflow(root.payload.control).state, { type: "START" }))
  if (prepared.command.kind !== "prepare_attempt") throw new Error("Expected A")
  const a = prepared.command.attempt.attemptId
  const runningA = commit(transitionDecodedWorkflow(prepared.state, { type: "ATTEMPT_STARTED", attemptId: a, conversationId: "a" }))
  const finishedA = commit(transitionDecodedWorkflow(runningA.state, {
    type: "ATTEMPT_SUCCEEDED",
    outcome: { attemptId: a, conversationId: "a", handoff: { summary: "A is complete" }, reassessment: null },
  }))
  if (finishedA.command.kind !== "prepare_attempt") throw new Error("Expected B")
  const b = finishedA.command.attempt.attemptId
  const runningB = commit(transitionDecodedWorkflow(finishedA.state, { type: "ATTEMPT_STARTED", attemptId: b, conversationId: "b" }))
  return { db, reader, append, root, control: runningB.state.context.committed }
}

describe("semantic workflow recovery basis", () => {
  it("awaits async-only recovery evidence and keeps one captured sequence guard across preparation", async () => {
    const { db, reader, append, control } = history()
    db.run("UPDATE event SET payload = 'not-json' WHERE type = 'queue.deleted'")
    const surface = asAsyncEventReadSurface(reader)
    let sequenceReads = 0
    let guarded: readonly GuardedEventStoreAppend[] = []
    let batches = 0
    const result = await commitWorkflowRecovery({
      sessionId: "session", timestamp: new Date(1).toISOString(),
      reader: {
        ...surface,
        aggregateSeq: async (aggregateId) => {
          sequenceReads += 1
          return surface.aggregateSeq(aggregateId)
        },
      },
      writer: {
        ...createMemoryStore([]),
        appendBatchGuarded: async (events) => {
          batches += 1
          guarded = events
          return { kind: "conflict", conflict: {
            aggregateId: "workflow:session", expectedSeq: control.aggregateSeq, actualSeq: reader.aggregateSeq("workflow:session") + 1,
          } }
        },
      },
      runtimeIdentity: async () => ({ version: "test", buildId: "test" }),
      resolveAgents: async () => {
        append([parseWorkflowSessionFact({ type: "queue.deleted", version: 1, actor: "flywheel", payload: {} })])
        return resolveWorkflowAgents(definitionOf(HISTORY_PHASES))
      },
    })
    expect(result).toEqual({ kind: "conflict" })
    expect(sequenceReads).toBe(1)
    expect(batches).toBe(1)
    expect(guarded.map(({ expectedSeq }) => expectedSeq)).toEqual([control.aggregateSeq, ...guarded.slice(1).map(() => undefined)])
    expect(guarded[0]).toMatchObject({ type: "workflow.control.recovered", payload: {
      control: { attempts: control.attempts },
    } })
  })

  // The recovered run reads the launch request that its earlier epoch recorded, whatever the seed version.
  const storedImage = planStoredAttachment({ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" })
  it.each([
    ["2", buildContextInputSeededFact("recovery", "Original task", { ticket: 7 }), []],
    ["3", buildContextInputSeededFact("recovery", "Original task", { ticket: 7 }, "Keep the intent."), []],
    // A launch with images before they were stored as references recorded version 4.
    ["4", { type: "context.input.seeded", version: 4, actor: "flywheel", payload: { workflowDefinitionId: "recovery", userRequest: "Original task", input: { ticket: 7 }, attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }] } } satisfies WorkflowContextFact, []],
    ["5", buildContextInputSeededFact("recovery", "Original task", { ticket: 7 }, undefined, [storedImage.stored]), storedImage.nodes],
    ["6", buildContextInputSeededFact("recovery", "Original task", { ticket: 7 }, undefined, [storedImage.stored], "Fix login."), storedImage.nodes],
  ])("keeps the version %s seed of the launch in the recovery batch", async (version, seed, nodes: readonly SessionContentNodeRow[]) => {
    expect(String(seed.version)).toBe(version)
    const { reader } = history(seed, nodes)
    let batch: readonly GuardedEventStoreAppend[] = []
    await commitWorkflowRecovery({
      sessionId: "session", timestamp: new Date(1).toISOString(), reader: asAsyncEventReadSurface(reader),
      writer: { ...createMemoryStore([]), appendBatchGuarded: async (events) => {
        batch = events
        return { kind: "conflict", conflict: { aggregateId: "workflow:session", expectedSeq: 0, actualSeq: 1 } }
      } },
      runtimeIdentity: async () => ({ version: "test", buildId: "test" }),
      resolveAgents: async () => resolveWorkflowAgents(definitionOf(HISTORY_PHASES)),
    })
    expect(batch.filter(({ type }) => type === "context.input.seeded")).toMatchObject([seed])
  })

  it("retains executing control verbatim in a recovery root", () => {
    const { control: captured } = history()
    const control = { ...captured, aggregateSeq: captured.aggregateSeq + 1 }
    const template = recoveredWorkflowRoot(initialized([phase("work")]).payload.control, control.aggregateSeq)
    const root = buildWorkflowControlRecoveredFact({ ...template.payload, control })
    expect(root.version).toBe(16)
    expect(recoverWorkflowControl(storedWorkflowFacts([root], captured.aggregateSeq))).toMatchObject({
      executable: true,
      control,
    })
    expect(workflowRecoveryBasis(storedWorkflowFacts([root], captured.aggregateSeq))).toEqual(control)
    expect(control.attempts.map(({ state }) => state._tag)).toEqual(["completed", "running", "pending", "pending"])
  })

  it("preserves the frontier and graph of a pending workflow with both repeat kinds and named agents", () => {
    const control = initialized([
      lister("work"),
      { repeat: { each: "work.findings" }, phases: [phase("draft"), phase("build")] },
      { repeat: { while: "review.findings", max: 3, stuck: true }, phases: [phase("inspect"), lister("review"), phase("fix")] },
      { phase: "check", agents: [{ agent: "lint", ...phase("lint") }, { agent: "test", ...phase("test") }] },
    ]).payload.control
    const template = recoveredWorkflowRoot(control, 2)
    const root = buildWorkflowControlRecoveredFact({ ...template.payload, control })
    expect(root.version).toBe(16)
    expect(recoverWorkflowControl(storedWorkflowFacts([root]))).toMatchObject({ executable: true, control })
    expect(recoverWorkflowControl(storedWorkflowFacts([{ ...root, version: 15 }]))).toMatchObject({ executable: true, control })
    expect(recoverWorkflowControl(storedWorkflowFacts([{ ...root, version: 14 }]))).toMatchObject({ executable: true, control })
    expect(workflowRecoveryBasis(storedWorkflowFacts([root]))).toEqual(control)
  })

  it("preserves settled, running and pending attempts across unreadable and malformed companions", () => {
    const { db, reader, control } = history()
    db.run("UPDATE event SET payload = 'not-json' WHERE type = 'queue.deleted'")
    db.run("UPDATE event SET payload = ? WHERE type = 'context.input.seeded'", ['{"damaged":true}'])
    const facts = reader.readTolerant()
    const basis = workflowRecoveryBasis(facts)
    expect(basis).toEqual(control)
    expect(basis?.attempts.map(({ state }) => state._tag)).toEqual(["completed", "running", "pending", "pending"])
    // A companion body never decides control, so the run stays executable.
    expect(recoverWorkflowControl(facts)).toMatchObject({ executable: true, control })
  })

  it("preserves sparse stored semantic coordinates and does not renumber a gap inside semantics", () => {
    const { db, reader, control } = history()
    db.run("DELETE FROM event WHERE type = 'queue.deleted'")
    db.run("UPDATE event SET payload = 'not-json' WHERE type = 'context.input.seeded'")
    const facts = reader.readTolerant()
    expect(workflowRecoveryBasis(facts)).toEqual(control)
    expect(facts.map((fact) => "row" in fact ? fact.row.seq : fact.seq)).not.toEqual(facts.map((_, index) => index))
    db.run("DELETE FROM event WHERE type = 'attempt.succeeded'")
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
  })

  it.each(["workflow.control.committed", "attempt.succeeded"])("refuses corrupt %s instead of rewinding to running A", (type) => {
    const { db, reader } = history()
    db.run("UPDATE event SET payload = 'not-json' WHERE type = ?", [type])
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
  })

  it("refuses an unknown workflow fact even when its stored payload is unreadable", () => {
    const { db, reader, append } = history()
    append([parseWorkflowSessionFact({ type: "queue.deleted", version: 1, actor: "flywheel", payload: {} })])
    db.run("UPDATE event SET type = 'workflow.definition_identity.adoptedd', payload = 'not-json' WHERE seq = (SELECT MAX(seq) FROM event)")
    const facts = reader.readTolerant()
    expect(() => replayWorkflowControl(facts)).toThrow()
    expect(workflowRecoveryBasis(facts)).toBeNull()
    expect(recoverWorkflowControl(facts)).toMatchObject({ executable: false })
  })

  it("refuses an unprovable terminal and a trailing semantic suffix, and positions a fact of another family", () => {
    const { reader, append, control } = history()
    const facts = reader.read()
    const terminal = facts.findLast(({ type }) => type === "workflow.control.committed")
    if (!terminal) throw new Error("Expected terminal")
    expect(workflowRecoveryBasis(facts.map((fact) => fact === terminal
      ? { ...fact, payload: { ...fact.payload, proposalId: "unprovable" } } : fact))).toBeNull()
    // A workflow-owned request records facts the workflow layer does not decode.
    expect(workflowRecoveryBasis([...facts, { ...terminal, seq: control.aggregateSeq, type: "prompt.assembled" }]))
      .toEqual({ ...control, aggregateSeq: control.aggregateSeq + 1 })
    append([parseWorkflowSessionFact(buildAttemptSucceededFact("b"))])
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
  })

  it("retains identity migrations and rejects repeated migration order after companion damage", () => {
    const { db, reader, append, control } = history()
    const adopted = { ...control.definitionIdentity, vmVersion: "adopted" }
    append([buildDefinitionIdentityMigratedFact("workflow-definition-identity-persona-budget-v1", control.definitionIdentity, adopted)])
    db.run("UPDATE event SET payload = 'not-json' WHERE type = 'queue.deleted'")
    expect(workflowRecoveryBasis(reader.readTolerant())).toEqual({ ...control, definitionIdentity: adopted, aggregateSeq: control.aggregateSeq + 1 })
    append([buildDefinitionIdentityMigratedFact("workflow-definition-identity-persona-budget-v1", adopted, adopted)])
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
  })

  it("fences unsupported and corrupt newest roots before decoding their bodies", () => {
    const { db, reader, append, root } = history()
    append([root])
    db.run("UPDATE event SET version = 99 WHERE seq = (SELECT MAX(seq) FROM event)")
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
    expect(recoverWorkflowControl(reader.readTolerant())).toMatchObject({ reasons: [{ kind: "recognized_newer_version", version: 99 }] })
    db.run("UPDATE event SET version = 2, payload = 'not-json' WHERE seq = (SELECT MAX(seq) FROM event)")
    expect(workflowRecoveryBasis(reader.readTolerant())).toBeNull()
  })

  it("preserves valid raw fixtures but refuses unpositioned companion damage", () => {
    const { reader } = history()
    const raw = reader.read().map(({ type, version, actor, payload }) => ({ type, version, actor, payload }))
    expect(workflowRecoveryBasis(raw)).toEqual(replayWorkflowControl(raw))
    expect(workflowRecoveryBasis(raw.map((fact) => fact.type === "queue.deleted" ? { ...fact, payload: {}, version: 99 } : fact))).toBeNull()
  })
})
