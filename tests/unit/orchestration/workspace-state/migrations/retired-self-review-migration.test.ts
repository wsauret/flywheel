import { describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import type { EventPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { migrateRetiredSelfReview } from "../../../../../src/orchestration/modules/workflows/migrations/retired-self-review.js"
import { parseDefinitionProvenanceFact } from "../../../../../src/workflows/provenance/definition-provenance-facts.js"
import { parseWorkflowQueueFact } from "../../../../../src/workflows/view/view-facts.js"
import { workflowAggregateId } from "../../../../../src/workflows/run/run-facts.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const SESSION = "paused-session"

/** One queue step as the build before the removal recorded it. */
const STEP = {
  id: "flow:node:1:attempt:1",
  definitionId: "work",
  skillId: "work",
  workflowDefinitionId: "flow",
  name: "Work",
  status: "completed",
  writes: [],
  resumeRevertCount: 0,
}

/** The same step at the current queue version, which names the seat by
 *  `contentId`. */
const { skillId: recordedSeat, ...STEP_FIELDS } = STEP
const CURRENT_STEP = { ...STEP_FIELDS, contentId: recordedSeat }

interface SeededRow {
  /** The workflow aggregate of the seeded session unless named. */
  readonly aggregateId?: string
  readonly type: string
  readonly version: number
  readonly payload: EventPayload
}

describe("migrateRetiredSelfReview", () => {
  it("leaves an unreadable queue intact and drops the retired key once from every readable family", () => {
    // The strict queue reader rejects this tool scope even after selfReview is removed.
    const refused = { queue: { steps: [{ ...STEP, selfReview: true, toolScoping: { read: true, replace: false } }], cursor: 0, status: "paused", mutationLog: [] } }
    const dbFile = seed([
      { type: "queue.created", version: 5, payload: refused },
      { type: "queue.created", version: 5, payload: { queue: { steps: [{ ...STEP, selfReview: false }], cursor: 0, status: "paused", mutationLog: [] } } },
      { type: "queue.mutated", version: 5, payload: { mutation: { timestamp: 1, action: "insert", actor: "authored", reason: "insert", stepIds: [STEP.id] }, insertedSteps: [{ ...STEP, selfReview: true }], insertIndex: 0 } },
      { type: "workflow.compiled", version: 3, payload: compiledPayload([{ ...STEP, selfReview: true }]) },
      { type: "definition.loaded", version: 4, payload: { kind: "workflow", id: "flow", definition: workflowRecord({ skill: "work", writes: [], selfReview: true }) } },
      { type: "definition.loaded", version: 4, payload: { kind: "binding", id: "work", definition: { bindingId: "work", skill: "work", writes: [], selfReview: false } } },
    ])

    expect(migrateRetiredSelfReview(dbFile)).toEqual({ repaired: 5 })

    const rows = readRows(dbFile)
    expect(rows.map(({ type, version }) => `${type}@${version}`)).toEqual([
      "queue.created@5", "queue.created@9", "queue.mutated@9", "workflow.compiled@5", "definition.loaded@6", "definition.loaded@6",
    ])
    const [kept, created, mutated, compiled, workflow, binding] = rows
    expect(JSON.parse(kept?.payload ?? "null")).toEqual(refused)
    expect(rows.slice(1).some(({ payload }) => payload.includes("selfReview"))).toBe(false)
    expect(parseWorkflowQueueFact(fact(created)).payload).toEqual({ queue: { steps: [CURRENT_STEP], cursor: 0, status: "paused", mutationLog: [] } })
    expect(parseWorkflowQueueFact(fact(mutated)).payload).toMatchObject({ insertedSteps: [CURRENT_STEP] })
    expect(parseDefinitionProvenanceFact(fact(compiled)).payload).toMatchObject({ steps: [STEP] })
    expect(parseDefinitionProvenanceFact(fact(workflow)).payload).toMatchObject({ definition: { bindings: { work: { skill: "work", writes: [] } } } })
    expect(parseDefinitionProvenanceFact(fact(binding)).payload).toEqual({ kind: "binding", id: "work", definition: { bindingId: "work", skill: "work", writes: [] } })

    expect(migrateRetiredSelfReview(dbFile)).toEqual({ repaired: 0 })
    expect(readRows(dbFile)).toEqual(rows)
  })

  it("converts a binding snapshot that an earlier run of the pass refused and left below its watermark", () => {
    // Builds of 2026-10-03 refused binding snapshots like this one, kept them
    // at version 4, and recorded the first pass id's watermark above them.
    const binding = {
      bindingId: "work",
      skill: "work",
      handoff: "work-handoff",
      writes: [],
      selfReview: true,
      toolScoping: { read: true, bash: false, search: true, list: true, write: false, edit: false, replace: false, subagent: true, ask_user: true },
    }
    const dbFile = seed([
      { type: "definition.loaded", version: 4, payload: { kind: "binding", id: "work", definition: binding } },
      { aggregateId: "workspace", type: "workspace.facts.checked", version: 1, payload: { migrationId: "retired-self-review-v1" } },
    ])

    expect(migrateRetiredSelfReview(dbFile)).toEqual({ repaired: 1 })

    const [converted] = readRows(dbFile)
    expect(converted?.version).toBe(6)
    expect(converted?.payload.includes("selfReview")).toBe(false)
    expect(parseDefinitionProvenanceFact(fact(converted)).type).toBe("definition.loaded")
  })
})

function compiledPayload(steps: readonly unknown[]) {
  return {
    workflowDefinitionId: "flow",
    workflowName: "Flow",
    userRequestArtifactId: "user-request",
    userRequestSha256: "a".repeat(64),
    bindingIds: ["work"],
    skillIds: ["work"],
    steps,
  }
}

function workflowRecord(binding: { readonly [key: string]: unknown }) {
  return { id: "flow", name: "Flow", bindings: { work: binding }, steps: [{ step: "work" }] }
}

function seed(rows: readonly SeededRow[]): string {
  const dbFile = join(temporary("flywheel-retired-self-review-"), "flywheel.sqlite")
  const store = createSqliteEventStore(dbFile)
  try {
    for (const [index, row] of rows.entries()) {
      store.append({
        aggregateId: row.aggregateId ?? workflowAggregateId(SESSION),
        sessionId: row.aggregateId ?? SESSION,
        type: row.type,
        version: row.version,
        timestamp: index + 1,
        actor: "flywheel",
        payload: row.payload,
      })
    }
  } finally {
    store.close()
  }
  return dbFile
}

interface Row {
  readonly type: string
  readonly version: number
  readonly payload: string
}

function readRows(dbFile: string): readonly Row[] {
  const db = new Database(dbFile)
  try {
    return db.query<Row, []>(
      "select type, version, payload from event where aggregate_id != 'workspace' order by position",
    ).all()
  } finally {
    db.close()
  }
}

function fact(row: Row | undefined) {
  if (!row) throw new Error("Test expected a migrated row")
  return { type: row.type, version: row.version, actor: "flywheel", payload: JSON.parse(row.payload) }
}
