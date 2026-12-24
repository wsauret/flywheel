import { Schema } from "effect"
import { TOOL_OUTCOME_VALUES } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { ToolStateChangesSchema, ToolStateSnapshotSchema } from "../../../../infra/substrate/session-content-schema.js"
import { isJsonSchema } from "../descriptors.js"

// The messages between the executor (host) and one pooled invocation Worker
// (guest). A Worker runs one invocation at a time: `start` begins it, `result`
// or `suspended` ends it, and `reset` returns the Worker to the pool. A script
// that is suspended continues with a `start` on any Worker. Every value is
// structured-clone data: no function, port, or dispatch authority crosses.
// Both ends decode what they receive, because a malformed message is a defect
// in trusted code that must fail the invocation instead of reaching dispatch.

const Descriptor = Schema.Struct({
  name: Schema.String,
  path: Schema.Array(Schema.String),
  description: Schema.String,
  inputSchema: Schema.declare(isJsonSchema),
  namespace: Schema.optionalKey(Schema.String),
  direct: Schema.optionalKey(Schema.Literal(true)),
  refused: Schema.optionalKey(Schema.Literal(true)),
  compact: Schema.optionalKey(Schema.Literal(true)),
  returns: Schema.optionalKey(Schema.String),
})

const Namespace = Schema.Struct({ name: Schema.String, description: Schema.String, instructions: Schema.optionalKey(Schema.String) })

/** Bytes with a buffer of their own, which a message can transfer. */
export const OwnedBytes = Schema.declare((value): value is Uint8Array<ArrayBuffer> => value instanceof Uint8Array && value.buffer instanceof ArrayBuffer)

/** What crosses beside a call's input or its result (ARCH-TOOLS-085). */
const CallDataSchema = Schema.Struct({ bytes: OwnedBytes, headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))) })
export type WireCallData = typeof CallDataSchema.Type

/** The bounds the guest enforces itself. Time is the host's alone. */
const GuestLimits = Schema.Struct({
  maxToolCalls: Schema.Number,
  maxLogBytes: Schema.Number,
  maxTextBytes: Schema.Number,
  maxHeapDeltaBytes: Schema.Number,
  heapSampleMs: Schema.Number,
  suspendAfterMs: Schema.Number,
})

export const CallReplySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ok"), outcome: Schema.Literals(TOOL_OUTCOME_VALUES), content: Schema.String }),
  /** The call rejects in the script with `message` as its error text, and with `fields` as the error's own fields. */
  Schema.Struct({ kind: Schema.Literal("refused"), message: Schema.String, fields: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))) }),
  /** A direct tool's call resolves to its value itself, not to the `{ outcome, content }` envelope of a code-only
   *  tool: its text, or the JSON document in `content` when `json`. */
  Schema.Struct({ kind: Schema.Literal("value"), content: Schema.String, json: Schema.Boolean, data: Schema.optionalKey(CallDataSchema) }),
  /** The dispatcher resolved the name to no tool of the callable map, so the
   *  guest answers with its interpreter's own UnknownTool diagnostic. */
  Schema.Struct({ kind: Schema.Literal("unresolved") }),
])
export type CallReply = typeof CallReplySchema.Type

export const HostMessageSchema = Schema.Union([
  /** `bash` is whether the calling agent may run shell commands, which the
   *  heap-limit result names as the place for heavy computation. The guest
   *  prepares the program's runtime from `descriptors` and `namespaces`, which
   *  come together, and holds it when the start names a `revision`. A start without `descriptors` names the
   *  revision whose runtime the guest already holds. */
  Schema.Struct({
    type: Schema.Literal("start"),
    /** The script's source with the text of its input blocks, or the state of a `suspended` message, from which the
     *  script continues. */
    program: Schema.Union([
      Schema.Struct({
        source: Schema.String,
        inputs: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
        /** The lines of the source that a parse error names, when an input block may have ended early. */
        collision: Schema.optionalKey(Schema.Struct({ line: Schema.Number, opener: Schema.Number })),
      }),
      Schema.Struct({ state: OwnedBytes }),
    ]),
    /** The directory that the script's relative paths start from. */
    cwd: Schema.String,
    /** The calls that the script made before this start and that count toward the limit. */
    toolCalls: Schema.Number,
    /** The same at every start of one script. An omitted snapshot starts empty, also on a reused Worker. */
    snapshot: Schema.optionalKey(ToolStateSnapshotSchema),
    revision: Schema.optionalKey(Schema.String),
    descriptors: Schema.optionalKey(Schema.Array(Descriptor)),
    namespaces: Schema.optionalKey(Schema.Array(Namespace)),
    limits: GuestLimits,
    bash: Schema.Boolean,
    /** Asks for `started`. */
    confirmStart: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ type: Schema.Literal("call-result"), key: Schema.String, reply: CallReplySchema }),
  /** Asks for the state of a script that waits, when it takes at most `maxBytes`. The guest answers each request with
   *  `suspended` or `kept`, but ignores one that finds the script ended, so no answer can reach the next script on the
   *  Worker. With `force` the guest also stops a script that computes, and tries again at each step of a script that it
   *  cannot suspend yet. It then answers `kept` only for a state over `maxBytes`, so the host bounds the wait. */
  Schema.Struct({ type: Schema.Literal("suspend"), maxBytes: Schema.Number, force: Schema.optionalKey(Schema.Literal(true)) }),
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
  dropped: Schema.Array(Schema.Struct({ reason: Schema.Literals(["secret", "limit", "response"]), names: Schema.Number, characters: Schema.Number })),
})
export type VariablesRecord = typeof VariablesRecordSchema.Type

const Sections = Schema.Struct({
  value: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
  warnings: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.String),
})

const retained = { lines: Schema.Array(Schema.String), dropped: Schema.optionalKey(Schema.String) }

export const GuestMessageSchema = Schema.Union([
  /** Console lines (`log`) or `text()` items (`text`) the guest newly
   *  retained, in order, and the current drop marker once the retention
   *  budget has dropped one. Only the host keeps them, for every ending
   *  and across a suspension. */
  Schema.Struct({ type: Schema.Literal("log"), ...retained, /** The end of the dropped lines. */ droppedTail: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("text"), ...retained }),
  /** The program passed every check that can refuse it, and starts or continues now. */
  Schema.Struct({ type: Schema.Literal("started") }),
  /** The program made a call. The key names it for as long as the script runs, on every Worker. The buffer of `data` is
   *  transferred. */
  Schema.Struct({
    type: Schema.Literal("call"), key: Schema.String, name: Schema.String, input: Schema.Unknown, data: Schema.optionalKey(CallDataSchema),
    scriptFunction: Schema.optionalKey(Schema.Literal(true)), uncounted: Schema.optionalKey(Schema.Literal(true)),
    /** The script cannot be suspended until it has the reply. */
    blocking: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** The program took the reply of this call, so the host drops it. */
  Schema.Struct({ type: Schema.Literal("taken"), key: Schema.String }),
  /** The program reads the next part of the reply that the call `key` streams. A `call-result` under the key `part`
   *  answers it, as if it were a call. The parts of a `whole` read count in the byte budget together. */
  Schema.Struct({ type: Schema.Literal("pull"), key: Schema.String, part: Schema.String, whole: Schema.Boolean }),
  /** The program needs nothing more of this call, because it dropped the rest of a streamed reply or its signal `aborted`.
   *  The host sends no reply of the call after this. */
  Schema.Struct({ type: Schema.Literal("cancel"), key: Schema.String, aborted: Schema.Boolean }),
  /** The program has only waited on its calls for `suspendAfterMs`. */
  Schema.Struct({ type: Schema.Literal("waiting") }),
  /** The whole script, which no longer runs here. Its buffer is transferred, never copied. */
  Schema.Struct({ type: Schema.Literal("suspended"), state: OwnedBytes }),
  /** The script still runs here: it went on before the request came, or it could not be suspended. `bytes` is the size
   *  of a state over `maxBytes`. */
  Schema.Struct({ type: Schema.Literal("kept"), bytes: Schema.optionalKey(Schema.Number) }),
  /** What the program ended with, as its result sections. The host adds the output that it kept, and redacts all. */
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
