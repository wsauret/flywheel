import { Schema } from "effect"
import { TOOL_OUTCOME_VALUES } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { ToolStateChangesSchema, ToolStateSnapshotSchema } from "../../../../infra/substrate/session-content-schema.js"
import { isJsonSchema } from "../descriptors.js"

// The messages between the executor (host) and one pooled invocation Worker
// (guest). A Worker runs one invocation at a time: `start` begins it,
// `result` ends it, and `reset` returns the Worker to the pool. Every value is
// structured-clone data: no function, port, or dispatch authority crosses.
// Both ends decode what they receive, because a malformed message is a defect
// in trusted code that must fail the invocation instead of reaching dispatch.

const Descriptor = Schema.Struct({
  name: Schema.String,
  path: Schema.Array(Schema.String),
  description: Schema.String,
  inputSchema: Schema.declare(isJsonSchema),
  direct: Schema.optionalKey(Schema.Literal(true)),
  refused: Schema.optionalKey(Schema.Literal(true)),
  compact: Schema.optionalKey(Schema.Literal(true)),
  returns: Schema.optionalKey(Schema.String),
})

/** The bounds the guest enforces itself. Time is the host's alone. */
const GuestLimits = Schema.Struct({
  maxToolCalls: Schema.Number,
  maxLogBytes: Schema.Number,
  maxTextBytes: Schema.Number,
  maxHeapDeltaBytes: Schema.Number,
  heapSampleMs: Schema.Number,
})

const CallReplySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ok"), outcome: Schema.Literals(TOOL_OUTCOME_VALUES), content: Schema.String }),
  /** The call rejects in the script with `message` as its error text. */
  Schema.Struct({ kind: Schema.Literal("refused"), message: Schema.String }),
  /** A direct tool's call resolves to its value itself, not to the `{ outcome, content }` envelope of a code-only
   *  tool: its text, or the JSON document in `content` when `json`. */
  Schema.Struct({ kind: Schema.Literal("value"), content: Schema.String, json: Schema.Boolean }),
  /** The dispatcher resolved the name to no tool of the callable map, so the
   *  guest answers with its interpreter's own UnknownTool diagnostic. */
  Schema.Struct({ kind: Schema.Literal("unresolved") }),
])
export type CallReply = typeof CallReplySchema.Type

export const HostMessageSchema = Schema.Union([
  /** `bash` is whether the calling agent may run shell commands, which the
   *  heap-limit result names as the place for heavy computation. The guest
   *  prepares the program's runtime from `descriptors` and holds it when the
   *  start names a `revision`. A start without `descriptors` names the
   *  revision whose runtime the guest already holds. */
  Schema.Struct({
    type: Schema.Literal("start"),
    source: Schema.String,
    /** An omitted snapshot starts empty, also on a reused Worker. */
    snapshot: Schema.optionalKey(ToolStateSnapshotSchema),
    revision: Schema.optionalKey(Schema.String),
    descriptors: Schema.optionalKey(Schema.Array(Descriptor)),
    limits: GuestLimits,
    bash: Schema.Boolean,
    /** Asks for `started`. */
    confirmStart: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ type: Schema.Literal("call-result"), id: Schema.Number, reply: CallReplySchema }),
  /** Drops the ended invocation's state, collects the Worker's heap, and
   *  takes the heap baseline the next invocation measures against. */
  Schema.Struct({ type: Schema.Literal("reset") }),
])
export type HostMessage = typeof HostMessageSchema.Type

/** How a program ended. Only `returned` leaves a Worker the host may reuse:
 *  the program ran to its own result or diagnostic. `heap-limit` means the
 *  heap watchdog stopped it, `call-limit` means it made one call too many,
 *  and `crashed` means the guest runtime failed. */
const Ending = Schema.Literals(["returned", "heap-limit", "call-limit", "crashed"])

/** What a script's save of its variables did, for the host's records: counts, sizes and times, never a name. */
const VariablesRecordSchema = Schema.Struct({
  restoreMs: Schema.Number,
  saveMs: Schema.Number,
  /** The variables kept, and the stored characters that they take. */
  names: Schema.Number,
  characters: Schema.Number,
  /** The variables of earlier scripts that this build could not read. */
  lost: Schema.Number,
  /** One entry for each decision to drop variables. */
  dropped: Schema.Array(Schema.Struct({ reason: Schema.Literals(["secret", "limit"]), names: Schema.Number, characters: Schema.Number })),
})
export type VariablesRecord = typeof VariablesRecordSchema.Type

const Sections = Schema.Struct({
  output: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
  warnings: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.String),
  logs: Schema.optionalKey(Schema.String),
})

const retained = { lines: Schema.Array(Schema.String), dropped: Schema.optionalKey(Schema.String) }

export const GuestMessageSchema = Schema.Union([
  /** Console lines (`log`) or `text()` items (`text`) the guest newly
   *  retained, in order, and the current drop marker once the retention
   *  budget has dropped one. The host keeps both for an ending it reports
   *  itself, such as a timeout. */
  Schema.Struct({ type: Schema.Literal("log"), ...retained, /** The end of the dropped lines. */ droppedTail: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("text"), ...retained }),
  /** The program passed every check that can refuse it, and starts now. */
  Schema.Struct({ type: Schema.Literal("started") }),
  /** The guest took the reply of this call, so the host no longer counts its bytes. */
  Schema.Struct({ type: Schema.Literal("taken"), id: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("call"), id: Schema.Number, name: Schema.String, input: Schema.Unknown }),
  /** The program's redacted result sections, which the host assembles into the model text within the output budget. */
  Schema.Struct({
    type: Schema.Literal("result"), outcome: Schema.Literals(["ok", "error"]), sections: Sections, ending: Ending,
    /** A tool call that rejected is what failed the program. */
    toolFailure: Schema.optionalKey(Schema.Literal(true)),
    /** The private changes of a program that returned or threw. */
    writes: Schema.optionalKey(ToolStateChangesSchema),
    variables: Schema.optionalKey(VariablesRecordSchema),
  }),
  /** The reset finished. `heapBytes` is the collected heap that is now the
   *  baseline of the Worker's next invocation. */
  Schema.Struct({ type: Schema.Literal("ready"), heapBytes: Schema.Number }),
])
export type GuestMessage = typeof GuestMessageSchema.Type
