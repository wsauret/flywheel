import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { MutationEvidenceSchema, MutationFileEvidenceSchema } from "../../../infra/substrate/file-mutations/mutation-evidence-schema.js"
import { FileAccessProofSchema } from "./file-mutation-access.js"

const Sha256Schema = Schema.String.check(Schema.isBetweenLength(64, 64))
const ContentPolicySchema = Schema.Struct({
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Sha256Schema,
  preview: Schema.String,
})

const NonNegativeIntegerSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const LineStatsSchema = Schema.Struct({
  added: NonNegativeIntegerSchema,
  modified: NonNegativeIntegerSchema,
  removed: NonNegativeIntegerSchema,
})

const MutationIdSchema = Schema.NonEmptyString
const FileChangeKindSchema = Schema.Union([Schema.Literal("created"), Schema.Literal("modified"), Schema.Literal("deleted")])
const FileMutationOriginSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tool_call"),
    toolUseId: Schema.NonEmptyString,
    modelRequestId: Schema.optionalKey(Schema.String),
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("user_undo"),
    reviewRevision: NonNegativeIntegerSchema,
    // Historical: Undo once carried a session/last-turn scope. Current writers omit it.
    scope: Schema.optionalKey(Schema.Literals(["session", "lastTurn"])),
    fileId: Schema.NonEmptyString,
    sourceMutationIds: Schema.Array(MutationIdSchema),
  }),
])
export type FileMutationOrigin = typeof FileMutationOriginSchema.Type
const FileMutationContentSchema = Schema.Struct({
  mutationId: MutationIdSchema,
  path: Schema.String,
  displayPath: Schema.String,
  changeKind: FileChangeKindSchema,
  before: Schema.NullOr(ContentPolicySchema),
  after: Schema.NullOr(ContentPolicySchema),
  diff: Schema.optionalKey(ContentPolicySchema),
  lineStats: Schema.optionalKey(LineStatsSchema),
})
const FileMutationEvidenceSchema = Schema.Struct({
  ...FileMutationContentSchema.fields,
  toolUseId: Schema.String,
  modelRequestId: Schema.optionalKey(Schema.String),
  parentToolUseId: Schema.optionalKey(Schema.String),
})

const FileMutationOriginEvidenceSchema = Schema.Struct({
  ...FileMutationContentSchema.fields,
  operationId: Schema.NonEmptyString,
  origin: FileMutationOriginSchema,
})

const FileChangedFactSchema = defineFact({
  type: "file.changed",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    ...FileMutationOriginEvidenceSchema.fields,
    beforeAccess: Schema.NullOr(FileAccessProofSchema),
    afterAccess: Schema.NullOr(FileAccessProofSchema),
  }).check(Schema.makeFilter(value =>
    ((value.before === null) === (value.beforeAccess === null) && (value.after === null) === (value.afterAccess === null))
    || "File access evidence must match endpoint presence",
  )),
})

const FileMutationPreparedFactSchema = defineFact({
  type: "file.mutation.prepared",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: FileMutationEvidenceSchema,
})

const FileMutationPreparedOriginFactSchema = defineFact({
  type: "file.mutation.prepared",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: FileMutationOriginEvidenceSchema,
})

const FileMutationReferenceArtifactFactSchema = defineFact({
  type: "file.artifact.recorded",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    mutationId: MutationIdSchema,
    artifactId: Schema.NonEmptyString,
    ownerKind: Schema.Literals(["runtime", "tool_call"]),
    ownerId: Schema.NonEmptyString,
    artifactKind: Schema.Literal("mutation_diff"),
    path: Schema.String,
    evidence: MutationFileEvidenceSchema,
  }).check(Schema.makeFilter(value =>
    (value.mutationId === value.evidence.mutationId && value.path === value.evidence.path) || "File artifact evidence identity mismatch",
  )),
})

const FileMutationSettledFactSchema = defineFact({
  type: "file.mutation.settled",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    mutationId: MutationIdSchema,
    outcome: Schema.Union([
      Schema.Literal("applied"),
      Schema.Literal("not_applied"),
      Schema.Literal("indeterminate"),
    ]),
  }),
})

/** One landing of a cloud machine's files into the project (ARCH-TOOLS-096), recorded in the session of the agent whose
 *  machine it was. The evidence lists as applied each file of the work that the project then holds, and as not applied
 *  each file that stayed out. An applied entry is the change that the landing made to the project. For a file that
 *  already differed from the agent's base there, it is the agent's own net change since that base instead, because an
 *  earlier landing without a record, or someone else, can have brought a part of it or all of it. The agent's single edits have their own `file.changed` facts from the time it made them
 *  (ARCH-TOOLS-101). So a reader that asks when a file changed for the agent, such as the check of a test's evidence,
 *  reads those, and a reader that asks what the project received reads this one, which alone holds the writes of plain
 *  shell commands. */
const FileLandingRecordedFactSchema = defineFact({
  type: "file.landing.recorded",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    landingId: Schema.NonEmptyString,
    /** The id of the state that the work started from. A landing covers all work since its base, so of two landings of one
     *  agent from the same base, the later one states each file that both name again, and does not add to it. */
    base: Schema.NonEmptyString,
    /** The conversation of the agent that owns the machine. */
    conversationId: Schema.NonEmptyString,
    /** The sessions whose edits on that machine this landing brought: the agent's own first, then of each child that
     *  shared the machine. */
    sessionIds: Schema.NonEmptyArray(Schema.NonEmptyString),
    /** A conflict or a failure is recorded only when the project already holds a part of the work. */
    outcome: Schema.Literals(["landed", "conflict", "failed"]),
    mutationEvidence: MutationEvidenceSchema,
  }),
})

/** The facts of one change of a file, which its `mutationId` joins. */
export const FileChangeFactSchemas = [
  FileChangedFactSchema,
  FileMutationReferenceArtifactFactSchema,
  FileMutationPreparedFactSchema,
  FileMutationPreparedOriginFactSchema,
  FileMutationSettledFactSchema,
] as const

export const FileMutationFactSchemas = [...FileChangeFactSchemas, FileLandingRecordedFactSchema] as const

const FileMutationFactSchema = Schema.Union(FileMutationFactSchemas)

export type FileMutationFact = typeof FileMutationFactSchema.Type
const FileChangeFactSchema = Schema.Union(FileChangeFactSchemas)
export type FileChangeFact = typeof FileChangeFactSchema.Type

export function parseFileMutationFact(value: unknown): FileMutationFact {
  return Schema.decodeUnknownSync(FileMutationFactSchema, { onExcessProperty: "error" })(value)
}

export function parseFileChangeFact(value: unknown): FileChangeFact {
  return Schema.decodeUnknownSync(FileChangeFactSchema, { onExcessProperty: "error" })(value)
}
