import { Schema } from "effect";
import { UsageEntrySchema } from "../../infra/providers/llm/usage/usage-entry.js";
import { AccessProviderCandidateSchema } from "../auth/auth-status-protocol-schemas.js";

const RequestEvidenceSchema = Schema.Struct({
  requestId: Schema.NonEmptyString,
  identity: Schema.Struct({
    providerSessionKey: Schema.NonEmptyString,
    conversationId: Schema.optionalKey(Schema.NonEmptyString),
  }),
  turn: Schema.Number,
  attemptId: Schema.optional(Schema.String),
  /** The workflow attempt whose agent sent the request, when its usage
   *  recorded one. `attemptId` names the provider attempt. */
  workflowAttemptId: Schema.optional(Schema.String),
  preparedAt: Schema.optional(Schema.Number),
  dispatchedAt: Schema.optional(Schema.Number),
  respondedAt: Schema.optional(Schema.Number),
  durationMs: Schema.optional(Schema.Number),
  dispatchState: Schema.Literals(["prepared", "dispatched", "unknown"]),
  completionState: Schema.Literals(["unknown", "terminal"]),
  /** `image` is a request to an image model, which an agent's tool sent. */
  purpose: Schema.Literals(["normal", "compaction", "image"]),
  model: Schema.optional(Schema.String),
  accessProvider: Schema.optional(Schema.String),
  accessProviderCandidate: Schema.optional(AccessProviderCandidateSchema),
  reasoningEffort: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.Literals(["ok", "aborted", "context_overflow", "output_overflow", "stream_error", "fatal_error"])),
  errorTag: Schema.optional(Schema.String),
  measurement: Schema.Literals(["available", "unavailable"]),
});

/** Public JSON v2 contains canonical usage and safe request identities, not request bodies or provider invoices.
 * Version 2 entries state their coverage, and a served request without a usage report is an unmeasured entry.
 * Usage with no measured entry is unavailable. Metadata gaps can hide descendants. Unknown versions are refused. */
export const ExecutionEvidenceSchema = Schema.Struct({
  version: Schema.Literal(2),
  projectRoot: Schema.String,
  rootSessionId: Schema.NonEmptyString,
  descendantDiscovery: Schema.Literals(["current-metadata", "incomplete"]),
  metadataGaps: Schema.Array(Schema.Struct({
    sessionId: Schema.NonEmptyString,
    kind: Schema.Literals(["corrupt", "missing"]),
    scope: Schema.Literals(["workspace", "descendant"]),
  })),
  accounting: Schema.Struct({
    usage: Schema.Literals(["available", "unavailable"]),
    price: Schema.Literal("estimate"),
    providerInvoicedCost: Schema.Literal("unavailable"),
  }),
  sessions: Schema.Array(Schema.Struct({
    sessionId: Schema.NonEmptyString,
    kind: Schema.Literals(["chat", "workflow", "workflow-agent", "subagent"]),
    parentSessionId: Schema.optional(Schema.NonEmptyString),
    requests: Schema.Array(RequestEvidenceSchema),
    usageEntries: Schema.Array(UsageEntrySchema),
  })),
});

export type ExecutionEvidence = typeof ExecutionEvidenceSchema.Type;

/** Decodes stored or emitted evidence JSON. Throws on any other shape or version. */
export const decodeExecutionEvidence: (value: unknown) => ExecutionEvidence = Schema.decodeUnknownSync(ExecutionEvidenceSchema, { onExcessProperty: "error" });
