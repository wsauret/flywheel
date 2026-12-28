import { Schema } from "effect";
import type { WorkflowTree, WorkflowTreeNode } from "../../protocol/session/workflow-view-protocol-types.js";
import { AttemptRowSchema } from "../schema/attempt-row.js";

export const WorkflowStateSchema = Schema.Union([
  Schema.Literal("idle"),
  Schema.Literal("running"),
  Schema.Literal("completed"),
  Schema.Literal("failed"),
  Schema.Literal("paused"),
]);

export const MutationLogEntrySchema = Schema.Struct({
  timestamp: Schema.Number,
  action: Schema.String,
  actor: Schema.String,
  reason: Schema.String,
  attemptIds: Schema.Array(Schema.String),
});

/** The rows of a workflow view: one per attempt, with the run's state. */
export const WorkflowRowsSchema = Schema.Struct({
  attempts: Schema.Array(AttemptRowSchema),
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: WorkflowStateSchema,
  mutationLog: Schema.Array(MutationLogEntrySchema),
  maxAttempts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});

const TreeCountSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const TreeRoundSchema = Schema.Struct({ number: TreeCountSchema, outcome: Schema.optionalKey(Schema.Literals(["next", "dry", "bound"])) });
const TreeJoinSchema = Schema.Struct({
  reducer: Schema.NonEmptyString,
  state: Schema.Literals(["pending", "settled"]),
  slots: TreeCountSchema,
  completed: TreeCountSchema,
  failed: TreeCountSchema,
  pending: TreeCountSchema,
  missing: TreeCountSchema,
  coverage: Schema.optionalKey(Schema.Struct({
    status: Schema.Literals(["full", "partial", "empty"]),
    required: Schema.Struct({ surveyed: TreeCountSchema, total: TreeCountSchema }),
    unsurveyed: Schema.Array(Schema.String),
  })),
  selection: Schema.optionalKey(Schema.Struct({
    verb: Schema.Literals(["kept", "passed"]),
    kept: TreeCountSchema,
    dropped: TreeCountSchema,
  })),
});
const WorkflowTreeLoopSchema = Schema.Struct({
  iteration: TreeCountSchema,
  maxIterations: TreeCountSchema,
  outcome: Schema.optionalKey(Schema.Literals(["dry", "bound", "stuck"])),
});

const TreeNodeFields = {
  id: Schema.NonEmptyString,
  label: Schema.String,
  parentId: Schema.NullOr(Schema.NonEmptyString),
  disposition: Schema.Literals(["pending", "conditional", "running", "completed", "failed", "skipped"]),
  reason: Schema.optionalKey(Schema.String),
};

/** One node of the operational tree. */
export const WorkflowTreeNodeSchema: Schema.Codec<WorkflowTreeNode> = Schema.Union([
    Schema.Struct({
      ...TreeNodeFields,
      kind: Schema.Literal("phase"),
      form: Schema.Literals(["single", "parallel", "list"]),
      phaseId: Schema.NonEmptyString,
      section: Schema.optionalKey(Schema.NonEmptyString),
      round: Schema.optionalKey(TreeRoundSchema),
      list: Schema.optionalKey(Schema.Struct({ id: Schema.NonEmptyString, expanded: Schema.Boolean })),
      join: Schema.optionalKey(TreeJoinSchema),
    }),
    Schema.Struct({
      ...TreeNodeFields,
      kind: Schema.Literal("agent"),
      definitionId: Schema.NonEmptyString,
      attempts: TreeCountSchema,
      currentAttemptId: Schema.optionalKey(Schema.NonEmptyString),
      providerDetail: Schema.optionalKey(Schema.String),
      evidence: Schema.optionalKey(Schema.Struct({
        summary: Schema.optionalKey(Schema.String),
        contractIssues: Schema.optionalKey(Schema.Struct({ count: TreeCountSchema, lines: Schema.Array(Schema.String) })),
      })),
      item: Schema.optionalKey(Schema.Struct({ nodeId: Schema.NonEmptyString, key: Schema.NonEmptyString, label: Schema.String, ordinal: TreeCountSchema, text: Schema.String })),
    }),
    Schema.Struct({ ...TreeNodeFields, kind: Schema.Literal("repeat"), loop: WorkflowTreeLoopSchema }),
  ]);

export const WorkflowTreeSchema: Schema.Codec<WorkflowTree> = Schema.Struct({
  nodes: Schema.Array(WorkflowTreeNodeSchema),
  currentAgentNodeId: Schema.optionalKey(Schema.NonEmptyString),
});

/** A normalized current view. */
export const WorkflowViewSchema = Schema.Struct({
  ...WorkflowRowsSchema.fields,
  tree: WorkflowTreeSchema,
});
