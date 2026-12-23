import { Schema } from "effect"

const Id = Schema.NonEmptyString
/** Immutable conversation membership, shared by storage and the published session contract. */
export const WorkflowMembershipSchema = Schema.Struct({ kind: Schema.Literal("attempt"), workflowId: Id, attemptId: Id })
export type WorkflowMembership = typeof WorkflowMembershipSchema.Type
