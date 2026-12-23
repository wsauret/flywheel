import { Schema } from "effect"
import { contentEvidence } from "../../infra/substrate/runtime-facts/content-evidence.js"
import { defineFact } from "../../infra/substrate/facts/event-registry.js"

/** The durable record of each agent output: `handoff.written` holds the
 *  payload an attempt submitted, and `handoff.validated` holds the verdict
 *  of the handoff boundary on it. */

const HandoffIssueSchema = Schema.Struct({
  path: Schema.String,
  message: Schema.String,
  hint: Schema.optionalKey(Schema.String),
})

/** The attempt and definitions one output fact belongs to. */
const HandoffBaseSchema = Schema.Struct({
  attemptId: Schema.String,
  agentName: Schema.String,
  definitionId: Schema.String,
  workflowDefinitionId: Schema.String,
})

const WrittenFields = {
  content: Schema.Record(Schema.String, Schema.Unknown),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String,
  preview: Schema.String,
}

const ValidatedFields = {
  status: Schema.Union([Schema.Literal("passed"), Schema.Literal("failed")]),
  issues: Schema.mutable(Schema.Array(HandoffIssueSchema)),
}

const HandoffWrittenFactSchema = defineFact({
  type: "handoff.written",
  version: 2,
  actor: Schema.Literal("worker"),
  payload: HandoffBaseSchema.pipe(Schema.fieldsAssign(WrittenFields)),
})

const HandoffValidatedFactSchema = defineFact({
  type: "handoff.validated",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: HandoffBaseSchema.pipe(Schema.fieldsAssign(ValidatedFields)),
})

export const HandoffFactSchemas = [
  HandoffWrittenFactSchema,
  HandoffValidatedFactSchema,
] as const

const HandoffFactSchema = Schema.Union(HandoffFactSchemas)
export type HandoffFact = typeof HandoffFactSchema.Type
export type HandoffIssue = typeof HandoffIssueSchema.Type

/** Strictly decode a stored handoff fact. */
export function parseHandoffFact(value: unknown): HandoffFact {
  return Schema.decodeUnknownSync(HandoffFactSchema, { onExcessProperty: "error" })(value)
}

type HandoffIdentity = typeof HandoffBaseSchema.Type

export interface HandoffWrittenInput extends HandoffIdentity {
  readonly content: { readonly [key: string]: unknown }
}

export interface HandoffValidationInput extends HandoffIdentity {
  readonly status: "passed" | "failed"
  readonly issues: readonly HandoffIssue[]
}

export function buildHandoffWrittenFact(input: HandoffWrittenInput): HandoffFact {
  return parseHandoffFact({
    type: "handoff.written",
    version: 2,
    actor: "worker",
    payload: {
      ...identityPayload(input),
      content: input.content,
      ...contentEvidence(JSON.stringify(input.content)),
    },
  })
}

export function buildHandoffValidatedFact(input: HandoffValidationInput): HandoffFact {
  return parseHandoffFact({
    type: "handoff.validated",
    version: 2,
    actor: "flywheel",
    payload: {
      ...identityPayload(input),
      status: input.status,
      issues: [...input.issues],
    },
  })
}

function identityPayload(input: HandoffIdentity): HandoffIdentity {
  return {
    attemptId: input.attemptId,
    agentName: input.agentName,
    definitionId: input.definitionId,
    workflowDefinitionId: input.workflowDefinitionId,
  }
}
