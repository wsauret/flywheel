import { Option, Schema } from "effect"
import { ProjectHolderSchema } from "./project-holder.js"

/** Only these fields may leave the account service for a browser or device. */
export const WebProjectOfferSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  kind: Schema.Literals(["used", "new", "listed"]),
  lastActiveAt: Schema.optionalKey(Schema.Number),
  heldBy: Schema.optionalKey(ProjectHolderSchema),
})

/** Project the public fields explicitly. A terminal can also receive a path. */
export function webProjectOffer({ id, name, kind, lastActiveAt, heldBy }: typeof WebProjectOfferSchema.Type): typeof WebProjectOfferSchema.Type {
  return { id, name, kind, ...(lastActiveAt === undefined ? {} : { lastActiveAt }), ...(heldBy === undefined ? {} : { heldBy }) }
}

export const AddProjectResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("added"), project: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("refused"), reason: Schema.String }),
])

export const ProjectOfferSchema = Schema.Struct({
  ...WebProjectOfferSchema.fields,
  folder: Schema.optionalKey(Schema.String),
  means: Schema.optionalKey(Schema.String),
  completion: Schema.optionalKey(Schema.Boolean),
})
export const TypedFoldersSchema = Schema.Struct({
  heading: Schema.String,
  folders: Schema.Array(ProjectOfferSchema),
  problem: Schema.optionalKey(Schema.String),
})

/** Only the local account socket accepts a path, and only to resolve it into offers. */
const ProjectOfferRequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("read") }),
  Schema.Struct({ kind: Schema.Literal("folders"), path: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("offer"), id: Schema.NonEmptyString }),
])
export type ProjectOfferRequest = typeof ProjectOfferRequestSchema.Type
const parse = Schema.decodeUnknownOption(ProjectOfferRequestSchema, { onExcessProperty: "error" })
export const decodeProjectOfferRequest = (value: unknown): ProjectOfferRequest | undefined => Option.getOrUndefined(parse(value))
