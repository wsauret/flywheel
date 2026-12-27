/** Version 1 of the messages between the project's computer and a tool host (ARCH-TOOLS-094). Each side decodes every
 *  message with these schemas. */

import { Schema } from "effect"
import { MachineMemorySchema } from "../../../../protocol/modules/cloud-agents.js"
import { MalformedMessage, type Json } from "./envelope.js"
import { CallSchema, EventSchema, IdSchema, KillSourceSchema, PreparationSchema, ResultSchema, SessionIdSchema } from "./values.js"
import { WORK_ANSWERS, WORK_REQUESTS } from "./work-values.js"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Path = Schema.NonEmptyString
const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))

/** What the project's computer asks. Each request has one identity and one answer. */
const RequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("prepare"), ...CallSchema.fields }),
  Schema.Struct({ kind: Schema.Literal("policy"), ...CallSchema.fields }),
  /** Its bytes are what a script sent beside the input. */
  Schema.Struct({ kind: Schema.Literal("execute"), ...CallSchema.fields }),
  /** The next part of a reply that a script reads. */
  Schema.Struct({ kind: Schema.Literal("pull"), of: IdSchema }),
  Schema.Struct({ kind: Schema.Literal("stop"), processId: IdSchema, source: KillSourceSchema }),
  Schema.Struct({ kind: Schema.Literal("output"), processId: IdSchema, offset: Schema.optionalKey(Count), limit: Count, query: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("outputAt"), processId: IdSchema }),
  /** Its bytes are the file. */
  Schema.Struct({ kind: Schema.Literal("put"), path: Path, sha256: Sha256, executable: Schema.Boolean, createUnder: Schema.optionalKey(Path) }),
  Schema.Struct({ kind: Schema.Literal("read"), path: Path, maxBytes: Count, command: Schema.optionalKey(Schema.Struct({ root: Path, purpose: Schema.Literals(["input", "output"]) })) }),
  /** The canonical path of an existing directory, named from another one. */
  Schema.Struct({ kind: Schema.Literal("directory"), from: Path, requested: Schema.String, label: Schema.String }),
  /** `missingTail`: the part of the path that does not exist yet stays as named, instead of a failure. */
  Schema.Struct({ kind: Schema.Literal("canonicalPath"), path: Path, missingTail: Schema.optionalKey(Schema.Literal(true)) }),
  ...WORK_REQUESTS,
  /** Only the bytes hold credentials. Empty bytes mean delivery was interrupted. */
  Schema.Struct({ kind: Schema.Literal("access") }),
  /** The session ended, so its commands end. */
  Schema.Struct({ kind: Schema.Literal("endSession"), sessionId: SessionIdSchema }),
  /** Replaces the tool host by the bundle at an address, before the first call (ARCH-TOOLS-093). */
  Schema.Struct({ kind: Schema.Literal("replace"), address: Schema.String, sha256: Sha256, digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)) }),
])
export type Request = typeof RequestSchema.Type
export type RequestKind = Request["kind"]

const Nothing = Schema.Struct({})
/** The answer of each kind of request. */
const ANSWERS = {
  prepare: PreparationSchema,
  policy: Schema.Struct({ refusal: Schema.optionalKey(Schema.String) }),
  execute: ResultSchema,
  pull: ResultSchema,
  stop: Nothing,
  output: Schema.Struct({ text: Schema.String }),
  outputAt: Schema.Struct({ atMs: Schema.optionalKey(Schema.Finite) }),
  /** `kept`: the machine's own later version stays, because the agent changed the file there. */
  put: Schema.Struct({ kept: Schema.Boolean }),
  /** The bytes of the answer are the start of the file, at most `maxBytes`. */
  read: Schema.Struct({ found: Schema.Literals(["file", "directory", "other", "absent"]), size: Count }),
  directory: Schema.Struct({ path: Path }),
  canonicalPath: Schema.Struct({ path: Path }),
  ...WORK_ANSWERS,
  access: Schema.Struct({ installed: Schema.Boolean }),
  endSession: Nothing,
  replace: Nothing,
} as const satisfies { readonly [Kind in RequestKind]: Schema.Top }
export type Answer<Kind extends RequestKind> = (typeof ANSWERS)[Kind]["Type"]

const HomeMessageSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("request"), id: IdSchema, request: RequestSchema }),
  Schema.Struct({ kind: Schema.Literal("abort"), of: IdSchema }),
  /** A held command leaves its call. */
  Schema.Struct({ kind: Schema.Literal("release"), sessionId: SessionIdSchema, toolUseId: IdSchema, reason: Schema.Literals(["user_detach", "replacement"]) }),
  /** The script needs no more of a reply. */
  Schema.Struct({ kind: Schema.Literal("cancel"), of: IdSchema, reason: Schema.Literals(["unread", "aborted", "too-large"]) }),
  /** The script took the result of a call. */
  Schema.Struct({ kind: Schema.Literal("taken"), call: IdSchema }),
  Schema.Struct({ kind: Schema.Literal("confirm"), event: Count }),
  Schema.Struct({ kind: Schema.Literal("ranked"), id: IdSchema, scores: Schema.optionalKey(Schema.Array(Schema.Finite)) }),
])
export type HomeMessage = typeof HomeMessageSchema.Type

const HostMessageSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("memory"), memory: MachineMemorySchema }),
  Schema.Struct({ kind: Schema.Literal("answer"), id: IdSchema, value: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("failure"), id: IdSchema, error: Schema.String }),
  /** The start of a reply that its call goes on reading (ARCH-TOOLS-087). */
  Schema.Struct({ kind: Schema.Literal("head"), id: IdSchema, value: ResultSchema }),
  Schema.Struct({ kind: Schema.Literal("output"), id: IdSchema, text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("tail"), sessionId: SessionIdSchema, toolUseId: IdSchema, text: Schema.String, parentToolUseId: Schema.optionalKey(IdSchema), modelRequestId: Schema.optionalKey(IdSchema) }),
  Schema.Struct({ kind: Schema.Literal("event"), number: Count, event: EventSchema }),
  Schema.Struct({ kind: Schema.Literal("rank"), id: IdSchema, sessionId: SessionIdSchema, command: Schema.String, summary: Schema.optionalKey(Schema.String), lines: Schema.Array(Schema.String) }),
  /** Every event from before this runtime was sent. */
  Schema.Struct({ kind: Schema.Literal("synced") }),
])
export type HostMessage = typeof HostMessageSchema.Type

function strict<Expected extends Schema.Decoder<unknown>>(schema: Expected, what: string): (value: Json) => Expected["Type"] {
  const decode = Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })
  return (value) => {
    // The decoder's own text can quote the value, which can hold file content or a header.
    try { return decode(value) } catch { throw new MalformedMessage(`${what} does not have the shape of its kind.`) }
  }
}

/** @throws {MalformedMessage} When the document does not have the form of its kind. */
export const decodeHomeMessage = strict(HomeMessageSchema, "A message of the project's computer")

/** @throws {MalformedMessage} When the document does not have the form of its kind. */
export const decodeHostMessage = strict(HostMessageSchema, "A message of the tool host")

/** Reads the answer of one kind of request.
 *  @throws {MalformedMessage} When the value is no answer of that kind. */
export function decodeAnswer<Kind extends RequestKind>(kind: Kind, value: Json): Answer<Kind> {
  return strict(ANSWERS[kind], "An answer of the tool host")(value)
}
