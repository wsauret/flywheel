import { Schema } from "effect"

/** The id of the module's `projectTasks` contribution. */
export const WRITE_CATCH_UP_TASK = "write"

const WriteRequestSchema = Schema.Struct({ sessionId: Schema.NonEmptyString, evidence: Schema.NonEmptyString })
export type WriteRequest = typeof WriteRequestSchema.Type
export const decodeWriteRequest = Schema.decodeUnknownSync(WriteRequestSchema)

const WriteAnswerSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("answered"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), reason: Schema.String }),
])
export type WriteAnswer = typeof WriteAnswerSchema.Type
export const decodeWriteAnswer = Schema.decodeUnknownSync(WriteAnswerSchema)
