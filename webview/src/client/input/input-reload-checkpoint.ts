import { Schema } from "effect"
import { ReadingStateSchema } from "../reading/reading-state.js"
import { attachmentKind } from "../../../../src/protocol/client/chat/attachments.js"

const Attachment = Schema.Struct({
  marker: Schema.String, mediaType: Schema.String, data: Schema.String,
  name: Schema.optional(Schema.String),
}).check(Schema.makeFilter((attachment) => attachmentKind(attachment.mediaType, attachment.name ?? "") !== undefined || "Unsupported prepared attachment"))
const Draft = Schema.Struct({ text: Schema.String, attachments: Schema.Array(Attachment) })
const Question = Schema.Struct({
  chosen: Schema.Record(Schema.String, Schema.Struct({ ids: Schema.Array(Schema.String), text: Schema.Record(Schema.String, Schema.String) })),
  freeform: Schema.Record(Schema.String, Schema.String),
  otherOpen: Schema.Record(Schema.String, Schema.Boolean),
  collapsed: Schema.Boolean,
})
export const ComposerCheckpointSchema = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  active: Draft,
  newChat: Schema.optional(Draft),
  drafts: Schema.Record(Schema.String, Draft),
  questions: Schema.Record(Schema.String, Question),
})
export type ComposerCheckpoint = typeof ComposerCheckpointSchema.Type

/** A host waits for pending input work before capturing a replacement page's draft. */
export interface ComposerCheckpointSource {
  settled(): Promise<void>
  capture(): ComposerCheckpoint
}

const Focus = Schema.Struct({
  key: Schema.String,
  start: Schema.optional(Schema.Number), end: Schema.optional(Schema.Number),
  direction: Schema.optional(Schema.Literals(["forward", "backward", "none"])),
  scrollTop: Schema.Number, scrollLeft: Schema.Number,
})
/** One message the page sent that the runtime had not answered, with the
 *  submission identity the next page sends it again under. */
const Unsent = Schema.Struct({
  sessionId: Schema.String,
  id: Schema.String,
  input: Schema.Struct({
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(Attachment)),
    invocation: Schema.optional(Schema.Struct({ label: Schema.String, args: Schema.optional(Schema.String) })),
    submissionIds: Schema.Array(Schema.String),
  }),
  timestamp: Schema.Number,
})
/** Transfer artifact only. Live input remains in the surface owners until
 *  replacement. Between replacements the store holds only the outbox, which
 *  the mount keeps current, so any end of the page hands it on. */
const InputReloadCheckpointSchema = Schema.Struct({
  version: Schema.Literal(1),
  scope: Schema.String,
  /** Before 2026-12-13 only the selected place was saved. Restore it through
   *  the normal selection path when absent.
   *  Compatibility: last written by v0.1.6. */
  places: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  composer: Schema.optional(ComposerCheckpointSchema),
  /** The views that the composer's session was opened from, nearest first, for
   *  a page that starts with no history. A page omits it when it knows none. */
  openedFrom: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  reading: Schema.optional(ReadingStateSchema),
  focus: Schema.optional(Focus),
  /** The messages on their way or waiting for the connection, which the
   *  next page shows queued and sends again on its first lane. A page omits
   *  the field when nothing waits, so an older page still reads it. */
  outbox: Schema.optional(Schema.Array(Unsent)),
})
export type InputReloadCheckpoint = typeof InputReloadCheckpointSchema.Type

/** Storage retains unknown bytes until a successor has adopted a validated checkpoint. */
export interface InputReloadStorage {
  load(): Promise<InputReloadCheckpoint | undefined>
  save(checkpoint: InputReloadCheckpoint): Promise<void>
  consume(): Promise<void>
}

export function decodeInputReloadCheckpoint(bytes: unknown, scope: string): InputReloadCheckpoint | undefined {
  if (bytes === undefined) return undefined
  const checkpoint = Schema.decodeUnknownSync(InputReloadCheckpointSchema)(bytes)
  return checkpoint.scope === scope ? checkpoint : undefined
}
