import { Schema } from "effect"

/** One answer holds the channel's send lock until it is sent, so a piece stays
 *  small enough that live messages pass between two of them. */
export const LINKED_FILE_PIECE_BYTES = 256 * 1024

/** A larger file is refused before any of it transfers. */
export const LINKED_FILE_LIMIT_BYTES = 25 * 1024 * 1024

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Reads one piece of a file that a reply links (ARCH-PROTOCOL-087). `path` is
 *  the link's own path, without its line suffix. A relative one is read in the
 *  directory in effect for the row `blockId`. `version` is that of the first piece,
 *  which every later piece must still have. */
export const LinkedFileQuerySchema = Schema.Struct({
  type: Schema.Literal("linkedFile"),
  sessionId: Schema.NonEmptyString,
  blockId: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  offset: Offset,
  version: Schema.optionalKey(Schema.NonEmptyString),
})
export type LinkedFileQuery = typeof LinkedFileQuerySchema.Type

/** Why the runtime sends no piece: nothing is at the path, it is no regular
 *  file, its real location is outside the folders that a session may show, it
 *  is over `LINKED_FILE_LIMIT_BYTES`, or it changed since the first piece. */
const LinkedFileRefusalSchema = Schema.Literals(["missing", "not-a-file", "outside", "too-large", "changed"])
export type LinkedFileRefusal = typeof LinkedFileRefusalSchema.Type

export const LinkedFileResultSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("piece"),
    name: Schema.String,
    /** The real location of the file, with every link resolved. */
    path: Schema.String,
    size: Offset,
    version: Schema.NonEmptyString,
    /** At most `LINKED_FILE_PIECE_BYTES` bytes from the offset, in base64. */
    data: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("refused"), reason: LinkedFileRefusalSchema }),
])
export type LinkedFileResult = typeof LinkedFileResultSchema.Type
