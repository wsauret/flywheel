import { Schema } from "effect"
import { createFactParser, defineFact } from "../../infra/substrate/facts/event-registry.js"
import { AttemptRowSchema, AttemptStatusSchema } from "../schema/attempt-row.js"
import {
  MutationLogEntrySchema,
  WorkflowRowsSchema,
  WorkflowStateSchema,
  WorkflowTreeNodeSchema,
  WorkflowTreeSchema,
} from "./schemas.js"

const QueueCreatedFactSchema = defineFact({
  type: "queue.created",
  version: 10,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ rows: WorkflowRowsSchema }),
})

const QueueDeletedFactSchema = defineFact({
  type: "queue.deleted",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({}),
})

// queue.mutated versions with queue.created because its inserted rows embed
// the row schema.
//
// v10 placed all inserted rows in one run at `insertIndex`, so it could not
// store a mutation that inserts rows in more than one place, such as a
// Resume that reruns an item and a later phase. v0.1.0 and v0.1.1 wrote it.
const QueueMutatedV10FactSchema = defineFact({
  type: "queue.mutated",
  version: 10,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    mutation: MutationLogEntrySchema,
    insertedAttempts: Schema.optionalKey(Schema.Array(AttemptRowSchema)),
    insertIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    removedAttemptIds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
})

// Each insertion names the index of its row in the rows after the mutation.
// The reader removes rows first, then inserts in stored order, which is
// ascending by index.
const QueueMutatedFactSchema = defineFact({
  type: "queue.mutated",
  version: 11,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    mutation: MutationLogEntrySchema,
    insertions: Schema.optionalKey(Schema.Array(Schema.Struct({
      index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      attempt: AttemptRowSchema,
    }))),
    removedAttemptIds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
})

const QueueStateChangedFactSchema = defineFact({
  type: "queue.state.changed",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    status: WorkflowStateSchema,
    cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    maxAttempts: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
})

// Every loaded workflow publishes its tree of phases, agents, and repeats.
const QueueTreeChangedFactSchema = defineFact({
  type: "queue.tree.changed",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ tree: WorkflowTreeSchema }),
})

// A change of one node of the tree whose nodes, their ids, and their order
// stay. It replaces the node with its id in the tree that the newest
// `queue.tree.changed` stored, and states the tree's current agent, null for
// none. A tree whose structure changes is stored whole, so one node's change
// stores one node, whatever the size of the tree.
const QueueTreeNodeChangedFactSchema = defineFact({
  type: "queue.tree.node.changed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ node: WorkflowTreeNodeSchema, currentAgentNodeId: Schema.NullOr(Schema.NonEmptyString) }),
})

const StepStatusChangedFactSchema = defineFact({
  type: "step.status.changed",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    attemptId: Schema.String,
    status: AttemptStatusSchema,
    previousStatus: Schema.optionalKey(AttemptStatusSchema),
    reason: Schema.optionalKey(Schema.String),
  }),
})

const StepResumeStateRecordedFactSchema = defineFact({
  type: "step.resume_state.recorded",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    attemptId: Schema.String,
    conversationId: Schema.NullOr(Schema.String),
  }),
})

// Persists the poison-cap counter so resume recovery's re-drive count survives
// restart; without a durable fact the in-memory count resets to 0 each restart
// and the cap is bypassed. Retention keeps the latest row of each attempt.
const StepResumeRevertRecordedFactSchema = defineFact({
  type: "step.resume_revert.recorded",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    attemptId: Schema.String,
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
})

export const WorkflowQueueFactSchemas = [
  QueueCreatedFactSchema,
  QueueDeletedFactSchema,
  QueueMutatedV10FactSchema,
  QueueMutatedFactSchema,
  QueueStateChangedFactSchema,
  QueueTreeChangedFactSchema,
  QueueTreeNodeChangedFactSchema,
  StepStatusChangedFactSchema,
  StepResumeStateRecordedFactSchema,
  StepResumeRevertRecordedFactSchema,
] as const

const WorkflowQueueFactSchema = Schema.Union(WorkflowQueueFactSchemas)
const parseWorkflowQueueFactFromRegistry = createFactParser(WorkflowQueueFactSchemas)

export type WorkflowQueueFact = typeof WorkflowQueueFactSchema.Type

export function parseWorkflowQueueFact(value: unknown): WorkflowQueueFact {
  return parseWorkflowQueueFactFromRegistry<WorkflowQueueFact>(value)
}

/** Builds the queue companion that the session owner commits atomically with deletion. */
export function buildQueueDeletedFact(): typeof QueueDeletedFactSchema.Type {
  return Schema.decodeUnknownSync(QueueDeletedFactSchema, { onExcessProperty: "error" })({
    type: "queue.deleted", version: 1, actor: "flywheel", payload: {},
  })
}
