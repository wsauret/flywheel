/** The first words of each socket, before any numbered piece. Both sides read them in every version, so a side of another
 *  build learns why it cannot continue instead of meeting frames that it does not know (ARCH-RUNTIME-034). */

import { Schema } from "effect"
import { MalformedMessage, type Json } from "./envelope.js"

/** The versions of the messages that this build speaks, newest first. */
export const SPOKEN_VERSIONS: readonly number[] = [1]

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Name = Schema.NonEmptyString.check(Schema.isMaxLength(200))

/** What any build reads of an opening, so that it can answer one that it does not speak. */
const AnyOpeningSchema = Schema.Struct({ kind: Schema.Literal("open"), versions: Schema.Array(Count).check(Schema.isMaxLength(100)) })

const OpeningSchema = Schema.Struct({
  ...AnyOpeningSchema.fields,
  /** The runtime of the project's computer that opens the connection. */
  runtime: Name,
  /** The provider's identity of the machine that the caller means to reach. */
  machine: Name,
  /** What a new tool host makes its identities from (ARCH-BOUNDARIES-021). */
  entropy: Name,
  received: Count,
})
export type Opening = typeof OpeningSchema.Type

const OpeningAnswerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("opened"),
    version: Count,
    /** `new`: the tool host holds nothing of an earlier connection. */
    state: Schema.Literals(["new", "kept"]),
    build: Name,
    /** Older tool hosts reject unknown fields on file requests. */
    commandFiles: Schema.optionalKey(Schema.Literal(true)),
    access: Schema.optionalKey(Schema.Literal(true)),
    received: Count,
    /** The clock of the machine, in epoch milliseconds. */
    nowMs: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    /** `version`: no common version. `machine`: this is another machine. `replaced`: a later runtime took over. */
    reason: Schema.Literals(["version", "machine", "replaced", "malformed"]),
    speaks: Schema.Array(Count).check(Schema.isMaxLength(100)),
  }),
])
export type OpeningAnswer = typeof OpeningAnswerSchema.Type
export type Refusal = Extract<OpeningAnswer, { kind: "refused" }>

function parsed(text: string): Json {
  try { return JSON.parse(text) } catch { throw new MalformedMessage("The first word of a connection is not JSON.") }
}

/** Reads an opening, or answers its refusal. */
export function readOpening(text: string): Opening | Refusal {
  const refuse = (reason: Refusal["reason"]): Refusal => ({ kind: "refused", reason, speaks: SPOKEN_VERSIONS })
  try {
    const document = parsed(text)
    const { versions } = Schema.decodeUnknownSync(AnyOpeningSchema)(document)
    if (!versions.some((version) => SPOKEN_VERSIONS.includes(version))) return refuse("version")
    return Schema.decodeUnknownSync(OpeningSchema)(document)
  } catch {
    return refuse("malformed")
  }
}

/** @throws {MalformedMessage} When the text is no answer to an opening. */
export function readOpeningAnswer(text: string): OpeningAnswer {
  const document = parsed(text)
  try { return Schema.decodeUnknownSync(OpeningAnswerSchema)(document) } catch { throw new MalformedMessage("The tool host answered the opening with an unknown word.") }
}
