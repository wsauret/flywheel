import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { ModuleIdSchema } from "../../../protocol/runtime/module-ids.js"
import { TurnBudgetSchema } from "../../../infra/definitions/turn-budget.js"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))

const ChildRunCreatedV1Schema = defineFact({
  type: "child_run.created",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    kind: Schema.Literal("subagent"),
    toolUseId: Schema.optionalKey(Schema.String),
    modelRequestId: Schema.optionalKey(Schema.String),
    // Optional for historical rows: runs written before the stamp existed
    // resolve through the recovery caller's fallback conversation or are
    // skipped like any unmapped run.
    conversationId: Schema.optionalKey(Schema.String),
    agentType: Schema.String,
    description: Schema.String,
    model: Schema.String,
    // Decode-compatibility only: the retired pinning feature wrote this field.
    provider: Schema.optionalKey(Schema.String),
    effort: Schema.optionalKey(Schema.String),
    fork: Schema.optionalKey(Schema.Literal(true)),
    maxTurns: PositiveInt,
    tools: Schema.Array(Schema.String),
    /** Optional only for historical version-1 rows. Current writers require it. */
    executionCwd: Schema.optionalKey(Schema.String),
  }),
})

const CapabilityGrantSchema = Schema.Struct({
  operation: Schema.String,
  required: Schema.Array(ModuleIdSchema),
  capabilities: Schema.Array(ModuleIdSchema),
  moduleIds: Schema.Array(ModuleIdSchema),
  requireWorkflowConfirmation: Schema.Boolean,
  workflowsMode: Schema.Literals(["off", "ask", "on"]),
  identity: Schema.String,
})

export const ChildRunCreatedV4Schema = defineFact({
  type: "child_run.created",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childSessionId: Schema.String,
    childRunId: Schema.String,
    conversationId: Schema.String,
    parentSessionId: Schema.String,
    parentConversationId: Schema.String,
    parentToolCallId: Schema.String,
    modelRequestId: Schema.optionalKey(Schema.String),
    persona: Schema.Struct({
      name: Schema.String,
      kind: Schema.Union([Schema.Literal("general"), Schema.Literal("persona")]),
    }),
    capabilityGrant: CapabilityGrantSchema,
    admittedModuleIds: Schema.Array(ModuleIdSchema),
    skillsRevision: NonNegativeInt,
    model: Schema.optionalKey(Schema.String),
    effort: Schema.optionalKey(Schema.String),
    tools: Schema.Array(Schema.String),
    executionCwd: Schema.String,
    budget: Schema.Struct({
      maxTurns: TurnBudgetSchema,
      maxTokens: NonNegativeInt,
    }),
    parentDepth: NonNegativeInt,
    description: Schema.String,
    fork: Schema.optionalKey(Schema.Literal(true)),
  }),
})

// The launch inputs of one subagent dispatch. `task` is the
// composed persona/parent instruction text handed to the child runner, NOT the
// system prompt the provider received: the runtime assembles that per request
// (core prompt, project instructions, tool guidance, environment, provider
// notes) and records it in the `prompt.assembled` audit fact.
const SubagentPromptedSchema = defineFact({
  type: "subagent.prompted",
  version: 3,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    prompt: Schema.String,
    task: Schema.String,
    toolNames: Schema.Array(Schema.String),
  }),
})

const SubagentCompletedSchema = defineFact({
  type: "subagent.completed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    status: Schema.Union([Schema.Literal("completed"), Schema.Literal("failed"), Schema.Literal("cancelled")]),
    isError: Schema.Boolean,
    durationMs: NonNegativeNumber,
    totalTokens: Schema.optionalKey(NonNegativeInt),
    inputTokens: Schema.optionalKey(NonNegativeInt),
    outputTokens: Schema.optionalKey(NonNegativeInt),
    cacheReadInputTokens: Schema.optionalKey(NonNegativeInt),
    cacheCreationInputTokens: Schema.optionalKey(NonNegativeInt),
    reasoningTokens: Schema.optionalKey(NonNegativeInt),
    totalCostUsd: Schema.optionalKey(NonNegativeNumber),
    toolUses: Schema.optionalKey(NonNegativeInt),
    resultBytes: NonNegativeInt,
    resultSha256: Schema.String,
    resultPreview: Schema.String,
  }),
})

const SubagentCompletedV3Schema = defineFact({
  type: "subagent.completed",
  version: 3,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    status: Schema.Union([Schema.Literal("completed"), Schema.Literal("failed"), Schema.Literal("cancelled")]),
    isError: Schema.Boolean,
    modelFailure: Schema.optionalKey(Schema.Literal(true)),
    durationMs: NonNegativeNumber,
    totalTokens: Schema.optionalKey(NonNegativeInt),
    inputTokens: Schema.optionalKey(NonNegativeInt),
    outputTokens: Schema.optionalKey(NonNegativeInt),
    cacheReadInputTokens: Schema.optionalKey(NonNegativeInt),
    cacheCreationInputTokens: Schema.optionalKey(NonNegativeInt),
    reasoningTokens: Schema.optionalKey(NonNegativeInt),
    totalCostUsd: Schema.optionalKey(NonNegativeNumber),
    toolUses: Schema.optionalKey(NonNegativeInt),
    result: Schema.String,
    resultBytes: NonNegativeInt,
    resultSha256: Schema.String,
    resultPreview: Schema.String,
  }),
})

/** Version 4 adds `partial`: the child stopped at its turn budget with a
 *  handoff or text in hand. Earlier versions stay registered as readers; a
 *  v3 fact is a valid v4 payload, so no rewrite is needed. The v3 reader and
 *  its old-shape test may be retired after 2027-03-21. */
const SubagentCompletedV4Schema = defineFact({
  type: "subagent.completed",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    status: Schema.Union([Schema.Literal("completed"), Schema.Literal("partial"), Schema.Literal("failed"), Schema.Literal("cancelled")]),
    isError: Schema.Boolean,
    modelFailure: Schema.optionalKey(Schema.Literal(true)),
    durationMs: NonNegativeNumber,
    totalTokens: Schema.optionalKey(NonNegativeInt),
    inputTokens: Schema.optionalKey(NonNegativeInt),
    outputTokens: Schema.optionalKey(NonNegativeInt),
    cacheReadInputTokens: Schema.optionalKey(NonNegativeInt),
    cacheCreationInputTokens: Schema.optionalKey(NonNegativeInt),
    reasoningTokens: Schema.optionalKey(NonNegativeInt),
    totalCostUsd: Schema.optionalKey(NonNegativeNumber),
    toolUses: Schema.optionalKey(NonNegativeInt),
    result: Schema.String,
    resultBytes: NonNegativeInt,
    resultSha256: Schema.String,
    resultPreview: Schema.String,
  }),
})

export const PublicationReceipts = Schema.Array(Schema.Struct({
  repository: Schema.String,
  verified: Schema.Boolean,
  commit: Schema.optionalKey(Schema.String),
  tip: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  recovery: Schema.optionalKey(Schema.String),
}))
const SubagentCompletedV6Schema = defineFact({
  type: "subagent.completed",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    status: Schema.Union([Schema.Literal("completed"), Schema.Literal("partial"), Schema.Literal("failed"), Schema.Literal("cancelled"), Schema.Literal("stopped")]),
    isError: Schema.Boolean,
    modelFailure: Schema.optionalKey(Schema.Literal(true)),
    durationMs: NonNegativeNumber,
    totalTokens: Schema.optionalKey(NonNegativeInt),
    inputTokens: Schema.optionalKey(NonNegativeInt),
    outputTokens: Schema.optionalKey(NonNegativeInt),
    cacheReadInputTokens: Schema.optionalKey(NonNegativeInt),
    cacheCreationInputTokens: Schema.optionalKey(NonNegativeInt),
    reasoningTokens: Schema.optionalKey(NonNegativeInt),
    totalCostUsd: Schema.optionalKey(NonNegativeNumber),
    toolUses: Schema.optionalKey(NonNegativeInt),
    result: Schema.String,
    /** Empty when the run published nothing. */
    publications: PublicationReceipts,
    resultBytes: NonNegativeInt,
    resultSha256: Schema.String,
    resultPreview: Schema.String,
  }),
})

const SubagentInterruptedSchema = defineFact({
  type: "subagent.interrupted",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    reason: Schema.Literal("runtime_restarted"),
    recoveryId: Schema.String,
  }),
})

/** The run stopped at a save point on purpose and keeps its binding: a person
 *  paused it from its card, or the runtime paused it at a planned shutdown.
 *  `subagent.resumed` continues it; recovery never touches it. */
const SubagentPausedSchema = defineFact({
  type: "subagent.paused",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    pausedBy: Schema.Literals(["person", "runtime"]),
  }),
})

const SubagentResumedV2Schema = defineFact({
  type: "subagent.resumed",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    authorizationId: Schema.String,
    continuation: PositiveInt,
    maxTurns: Schema.optionalKey(TurnBudgetSchema),
  }),
})

/** A Cancel of a run that already ended failed or partial: a person's
 *  (`stopped`) or the parent agent's (`cancelled`). The ended attempt's
 *  result stays as recorded, because the parent's call already holds it; the
 *  Cancel only makes the child final (ARCH-SESSIONS-016). A build that does
 *  not know this type skips it and reads the run as it ended. */
const SubagentCanceledSchema = defineFact({
  type: "subagent.canceled",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childRunId: Schema.String,
    by: Schema.Literals(["person", "agent"]),
  }),
})

export const SubagentRunFactSchemas = [
  ChildRunCreatedV1Schema,
  ChildRunCreatedV4Schema,
  SubagentPromptedSchema,
  SubagentCompletedSchema,
  SubagentCompletedV3Schema,
  SubagentCompletedV4Schema,
  SubagentCompletedV6Schema,
  SubagentInterruptedSchema,
  SubagentPausedSchema,
  SubagentResumedV2Schema,
  SubagentCanceledSchema,
] as const

const SubagentRunFactSchema = Schema.Union(SubagentRunFactSchemas)

export type SubagentRunFact = typeof SubagentRunFactSchema.Type

export function parseSubagentRunFact(value: unknown): SubagentRunFact {
  return Schema.decodeUnknownSync(SubagentRunFactSchema, { onExcessProperty: "error" })(value)
}
