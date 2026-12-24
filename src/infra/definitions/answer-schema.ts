// Copied from opencode packages/core/src/codemode/agents.ts:126-133 and 426-486 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e
// (MIT, THIRD-PARTY-NOTICES.md). The exact slices are in the tests. Edits: the imports; the names `AnswerSchema`,
// `answerSchema` and `checkAnswer` in place of `Output`, `output` and `check`; `compile` is not exported; the comments
// that start with `oxlint`; `malformed`, which `answerSchema` calls first; and `onExcessProperty`, so that a closed
// object refuses a key that it does not declare.
import { JsonSchema, Result, Schema, SchemaIssue, SchemaRepresentation } from "effect"
import { isRecord } from "../guards/record.js"

const Count = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
const Bound = Schema.optionalKey(Schema.Finite)
const Type = Schema.Literals(["string", "number", "integer", "boolean", "array", "object", "null"])
const Subschema = Schema.suspend((): Schema.Codec<unknown> => Schema.Union([Schema.Boolean, Keywords]))
const Subschemas = Schema.optionalKey(Schema.NonEmptyArray(Subschema))
const SubschemasByName = Schema.optionalKey(Schema.Record(Schema.String, Subschema))
/** The shape of the keywords that constrain a value. */
const Keywords: Schema.Codec<unknown> = Schema.Struct({
  $ref: Schema.optionalKey(Schema.String), $defs: SubschemasByName, definitions: SubschemasByName,
  type: Schema.optionalKey(Schema.Union([Type, Schema.NonEmptyArray(Type)])), enum: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  anyOf: Subschemas, oneOf: Subschemas, allOf: Subschemas, not: Schema.optionalKey(Subschema),
  properties: SubschemasByName, patternProperties: SubschemasByName, required: Schema.optionalKey(Schema.Array(Schema.String)),
  additionalProperties: Schema.optionalKey(Subschema), propertyNames: Schema.optionalKey(Subschema), minProperties: Count, maxProperties: Count,
  items: Schema.optionalKey(Subschema), prefixItems: Subschemas, minItems: Count, maxItems: Count, uniqueItems: Schema.optionalKey(Schema.Boolean),
  pattern: Schema.optionalKey(Schema.String), minLength: Count, maxLength: Count,
  minimum: Bound, maximum: Bound, exclusiveMinimum: Bound, exclusiveMaximum: Bound, multipleOf: Bound,
})

/** The problems of a schema whose keywords have the wrong shape. The conversion in `compile` ignores such a keyword, so
 *  the schema would check nothing. */
function malformed(schema: JsonSchema.JsonSchema): string | undefined {
  const decoded = Schema.decodeUnknownResult(Keywords)(schema, { errors: "all" })
  if (Result.isSuccess(decoded)) return undefined
  const lines = formatter(decoded.failure.issue).issues.slice(0, 8).map(({ path: segments = [], message }) =>
    `- ${segments.map((segment) => String(typeof segment === "object" ? segment.key : segment)).join(".")}: ${message}`)
  return `schema is not a valid JSON Schema:\n${lines.join("\n")}`
}

/** A schema a script passed, ready to send to a model and to check its answer against. */
export interface AnswerSchema {
  /** Sent to the model. Its root is always an object; another root is wrapped as `{ value }`. */
  readonly json: JsonSchema.JsonSchema
  /** True when `json` wraps the script's schema in `{ value }`, so the answer is unwrapped before the script gets it. */
  readonly wrapped: boolean
  readonly codec: Schema.Codec<unknown>
}

/**
 * Normalizes a JSON Schema from a script: wraps a non-object root as `{ value }` and checks that it is a JSON Schema
 * this runtime can validate against. Fails with a message for the script otherwise.
 */
function compile(json: JsonSchema.JsonSchema, wrapped: boolean): Result.Result<AnswerSchema, string> {
  // Patterns guide the model but are not enforced: a regex written by one model and run on another's output could
  // block the server.
  const codec = Result.try(() =>
    Schema.make<Schema.Codec<unknown>>(
      SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(json), { patterns: "ignore" }).ast,
    ),
  )
  if (Result.isFailure(codec))
    return Result.fail(`schema is not a JSON Schema this runtime can validate against: ${String(codec.failure)}`)
  return Result.succeed({ json, wrapped, codec: codec.success })
}

export function answerSchema(schema: unknown): Result.Result<AnswerSchema, string> {
  if (!isRecord(schema)) return Result.fail("schema must be a JSON Schema object.")
  // A script's JSON Schema is a boundary value: the codec below is what checks that it is usable.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: SAFETY: `compile` refuses a record that is no JSON Schema
  const json = schema as JsonSchema.JsonSchema
  const problems = malformed(json)
  if (problems !== undefined) return Result.fail(problems)
  if (json.type === "object") return compile(json, false)
  // Refs such as `#/$defs/item` resolve against the root, so definitions and root-only keywords move up to the wrapper.
  const { $schema, $id, $defs, definitions, ...value } = json
  return compile(
    {
      ...($schema === undefined ? {} : { $schema }),
      ...($id === undefined ? {} : { $id }),
      type: "object",
      properties: { value },
      required: ["value"],
      additionalProperties: false,
      ...($defs === undefined ? {} : { $defs }),
      ...(definitions === undefined ? {} : { definitions }),
    },
    true,
  )
}

/** Checks a model's answer against `output`; the failure lists what to fix, for the model to try again. */
export function checkAnswer(output: AnswerSchema, value: unknown): Result.Result<unknown, string> {
  const decoded = Schema.decodeUnknownResult(output.codec)(value, { errors: "all", onExcessProperty: "error" })
  if (Result.isSuccess(decoded))
    return Result.succeed(output.wrapped && isRecord(decoded.success) ? decoded.success.value : decoded.success)
  const issues = formatter(decoded.failure.issue).issues
  const lines = issues.slice(0, 8).map((issue) => `- ${path(output, issue.path) || "root"}: ${issue.message}`)
  if (issues.length > 8) lines.push(`- ...and ${issues.length - 8} more`)
  return Result.fail(lines.join("\n"))
}

const formatter = SchemaIssue.makeFormatterStandardSchemaV1()

const path = (output: AnswerSchema, segments: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined) =>
  (segments ?? [])
    .map((segment) => (typeof segment === "object" ? segment.key : segment))
    .slice(output.wrapped ? 1 : 0)
    .reduce<string>(
      (text, key) =>
        typeof key === "number" ? `${text}[${key}]` : text === "" ? String(key) : `${text}.${String(key)}`,
      "",
    )
