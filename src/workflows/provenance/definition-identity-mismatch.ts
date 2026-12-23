import { Schema } from "effect"

const IdSchema = Schema.NonEmptyString

/** One difference between a recorded and a current definition identity. */
export const DefinitionIdentityMismatchSchema = Schema.Union([
  Schema.Struct({
    component: Schema.Literal("graph"),
    definitionId: IdSchema,
    recorded: Schema.String,
    current: Schema.String,
  }),
  // A changed agent record: its policy, its brief content, or its output.
  Schema.Struct({
    component: Schema.Literal("agent"),
    definitionId: IdSchema,
    aspect: Schema.Literals(["policy", "content", "output"]),
    recorded: Schema.String,
    current: Schema.String,
  }),
  Schema.Struct({
    component: Schema.Literal("version"),
    recorded: Schema.String,
    current: Schema.String,
  }),
  Schema.Struct({
    component: Schema.Literal("skill"),
    skillId: IdSchema,
    recorded: Schema.String,
    current: Schema.String,
  }),
  Schema.Struct({
    component: Schema.Literal("persona"),
    personaName: IdSchema,
    recorded: Schema.String,
    current: Schema.String,
  }),
])
export type DefinitionIdentityMismatch = typeof DefinitionIdentityMismatchSchema.Type
