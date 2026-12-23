import { describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import type { EventPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { migrateRetiredChildAskUser } from "../../../../../src/orchestration/modules/workflows/migrations/retired-child-ask-user.js"
import { migrateRetiredSelfReview } from "../../../../../src/orchestration/modules/workflows/migrations/retired-self-review.js"
import { parseDefinitionProvenanceFact } from "../../../../../src/workflows/provenance/definition-provenance-facts.js"
import { parseWorkflowQueueFact } from "../../../../../src/workflows/view/view-facts.js"
import { workflowAggregateId } from "../../../../../src/workflows/run/run-facts.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const SESSION = "paused-session"

/** A step's tool scope as the build before the retirement recorded it. */
const SCOPE = { read: true, bash: false, search: false, list: false, write: false, edit: false, subagent: false }
const RECORDED_SCOPE = { ...SCOPE, ask_user: true }

/** One queue step as the build before the retirement recorded it. */
const STEP = {
  id: "flow:node:1:attempt:1",
  definitionId: "work",
  skillId: "work",
  workflowDefinitionId: "flow",
  name: "Work",
  status: "completed",
  writes: [],
  resumeRevertCount: 0,
  toolScoping: SCOPE,
}
const RECORDED_STEP = { ...STEP, toolScoping: RECORDED_SCOPE }

/** The same step at the current queue version, which names the seat by
 *  `contentId`. */
const { skillId: recordedSeat, ...STEP_FIELDS } = STEP
const CURRENT_STEP = { ...STEP_FIELDS, contentId: recordedSeat }

interface SeededRow {
  readonly type: string
  readonly version: number
  readonly payload: EventPayload
}

describe("migrateRetiredChildAskUser", () => {
  it("drops the retired scope from every family that recorded it and advances each to its current version once", () => {
    const dbFile = seed([
      { type: "queue.created", version: 6, payload: { queue: { steps: [RECORDED_STEP], cursor: 0, status: "paused", mutationLog: [] } } },
      { type: "queue.mutated", version: 6, payload: { mutation: { timestamp: 1, action: "insert", actor: "authored", reason: "insert", stepIds: [STEP.id] }, insertedSteps: [RECORDED_STEP], insertIndex: 0 } },
      { type: "workflow.compiled", version: 4, payload: compiledPayload([RECORDED_STEP]) },
      { type: "definition.loaded", version: 5, payload: { kind: "workflow", id: "flow", definition: workflowRecord({ skill: "work", writes: [], toolScoping: RECORDED_SCOPE }) } },
      { type: "definition.loaded", version: 5, payload: { kind: "binding", id: "work", definition: { bindingId: "work", skill: "work", writes: [], toolScoping: RECORDED_SCOPE } } },
    ])

    expect(migrateRetiredChildAskUser(dbFile)).toEqual({ repaired: 5 })

    const rows = readRows(dbFile)
    expect(rows.map(({ type, version }) => `${type}@${version}`)).toEqual([
      "queue.created@9", "queue.mutated@9", "workflow.compiled@5", "definition.loaded@6", "definition.loaded@6",
    ])
    expect(rows.some(({ payload }) => payload.includes("ask_user"))).toBe(false)
    const [created, mutated, compiled, workflow, binding] = rows
    expect(parseWorkflowQueueFact(fact(created)).payload).toEqual({ queue: { steps: [CURRENT_STEP], cursor: 0, status: "paused", mutationLog: [] } })
    expect(parseWorkflowQueueFact(fact(mutated)).payload).toMatchObject({ insertedSteps: [CURRENT_STEP] })
    expect(parseDefinitionProvenanceFact(fact(compiled)).payload).toMatchObject({ steps: [STEP] })
    expect(parseDefinitionProvenanceFact(fact(workflow)).payload).toMatchObject({ definition: { bindings: { work: { toolScoping: SCOPE } } } })
    expect(parseDefinitionProvenanceFact(fact(binding)).payload).toEqual({ kind: "binding", id: "work", definition: { bindingId: "work", skill: "work", writes: [], toolScoping: SCOPE } })

    expect(migrateRetiredChildAskUser(dbFile)).toEqual({ repaired: 0 })
    expect(readRows(dbFile)).toEqual(rows)
  })

  it("brings a row that also states the earlier retired key to the current version through the earlier pass", () => {
    const dbFile = seed([{ type: "queue.created", version: 5, payload: { queue: { steps: [{ ...RECORDED_STEP, selfReview: true }], cursor: 0, status: "paused", mutationLog: [] } } }])

    migrateRetiredSelfReview(dbFile)
    migrateRetiredChildAskUser(dbFile)

    const [created] = readRows(dbFile)
    expect(created?.version).toBe(9)
    expect(parseWorkflowQueueFact(fact(created)).payload).toEqual({ queue: { steps: [CURRENT_STEP], cursor: 0, status: "paused", mutationLog: [] } })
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
  const dbFile = join(temporary("flywheel-retired-child-ask-user-"), "flywheel.sqlite")
  const store = createSqliteEventStore(dbFile)
  try {
    for (const [index, row] of rows.entries()) {
      store.append({
        aggregateId: workflowAggregateId(SESSION),
        sessionId: SESSION,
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
