/** The values that calls, commands, and records have in the messages. Every value is plain data: a function, a live
 *  object, or a credential of the project's computer has no form here. */

import { Redacted, Schema } from "effect"
import type { CallData } from "../../../agent-runtime/tools/types.js"
import { isProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { FileChangeFactSchemas } from "../../../session/file-mutations/file-mutation-facts.js"
import { MutationEvidenceSchema } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js"
import { LlmToolOutputPartSchema } from "../../../../infra/providers/llm/tool-output-part-schema.js"
import { SessionContentNodeRowSchema } from "../../../../infra/substrate/session-content.js"
import { TOOL_OUTCOME_VALUES } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const IdSchema = Schema.NonEmptyString.check(Schema.isMaxLength(200))
export const SessionIdSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,100}$/))
const JsonRecord = Schema.Record(Schema.String, Schema.Json)

/** What a tool of the machine knows of the agent that calls it. */
const CallContextSchema = Schema.Struct({
  sessionId: SessionIdSchema,
  /** The agent loop whose reads the call sees (ARCH-TOOLS-016). */
  loopId: IdSchema,
  executionCwd: Schema.NonEmptyString,
  projectRoot: Schema.NonEmptyString,
  stateDir: Schema.declare(isProjectStateDir),
  userDataRoot: Schema.NonEmptyString,
  /** Where the project had its folder first, for a call that can name its data folder there. Null while something else
   *  has that folder on the project's computer, so such a path means what it says. */
  firstRoot: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  scratchDir: Schema.optionalKey(Schema.NonEmptyString),
  toolUseId: Schema.optionalKey(IdSchema),
  modelRequestId: Schema.optionalKey(IdSchema),
  parentToolUseId: Schema.optionalKey(IdSchema),
  outputByteBudget: Schema.optionalKey(Count),
  /** The capability terms that hold for the agent, of those that a workspace tool asks about. */
  capabilities: Schema.Array(Schema.String),
  presentedNames: Schema.Struct({ edit: Schema.String, read: Schema.String }),
  unattended: Schema.Boolean,
  /** The agent's handoff cites its commands, so each settled command names its call. */
  citesCommands: Schema.Boolean,
  /** Set for a call that a script made. Header values cross only here and in the result of a request. */
  script: Schema.optionalKey(Schema.Struct({ sends: Schema.Boolean, headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))) })),
})
export type CallContext = typeof CallContextSchema.Type

type Headers = NonNullable<CallData["headers"]>
/** The values of request and response headers leave their redaction here and nowhere else (ARCH-BOUNDARIES-009). */
export const headerRows = (headers: Headers): readonly (readonly [string, string])[] => Redacted.value(headers).map(([name, value]) => [name, value] as const)

/** How the tools of one agent behave, which its own request decided. */
const AgentOptionsSchema = Schema.Struct({
  readOnly: Schema.Boolean,
  writeGuard: Schema.Boolean,
  wholeFileReads: Schema.Boolean,
  holdMs: Schema.Finite,
  backgroundRefusal: Schema.optionalKey(Schema.String),
  /** The project's computer scores the lines of long output for this agent (ARCH-TOOLS-072). */
  ranksLines: Schema.Boolean,
})
export type AgentOptions = typeof AgentOptionsSchema.Type

export const CallSchema = Schema.Struct({
  /** Joins the preparation, the policy, and the execution of one call. */
  call: IdSchema,
  /** The registration of the tool. */
  tool: IdSchema,
  input: JsonRecord,
  context: CallContextSchema,
  options: AgentOptionsSchema,
})
export type WireCall = typeof CallSchema.Type

export const PreparationSchema = Schema.Struct({
  reservedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  repair: Schema.optionalKey(Schema.Struct({ input: JsonRecord, notice: Schema.String })),
})

/** The evidence that a result's display metadata can hold must have its exact shape. The rest is display text. */
const DetailsSchema = Schema.StructWithRest(Schema.Struct({ mutationEvidence: Schema.optionalKey(MutationEvidenceSchema) }), [JsonRecord])

/** `value` as the other side reads it: an absent field has no place in JSON. */
export const asCrossed = <Value>(value: Value) => {
  const text = JSON.stringify(value)
  return JSON.parse(text)
}

/** A tool result. It has no field with which a tool steers the agent loop or the agent's directory, because no workspace
 *  tool sets one, and what a machine returns is not trusted (ARCH-BOUNDARIES-018). */
export const ResultSchema = Schema.Struct({
  content: Schema.Union([Schema.String, Schema.Array(LlmToolOutputPartSchema)]),
  outcome: Schema.Literals(TOOL_OUTCOME_VALUES),
  fullContent: Schema.optionalKey(Schema.String),
  retainedFullContent: Schema.optionalKey(Schema.Struct({ path: Schema.String, bytes: Count, sha256: Sha256 })),
  executionOutputTail: Schema.optionalKey(Schema.String),
  commandOutput: Schema.optionalKey(Schema.Struct({ output: Schema.String, landingReport: Schema.optionalKey(Schema.String) })),
  scriptValue: Schema.optionalKey(Schema.Json),
  errorFields: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite]))),
  details: Schema.optionalKey(DetailsSchema),
  /** Set when the bytes of the message are the data of the result, with the headers of a response. */
  data: Schema.optionalKey(Schema.Struct({ headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))) })),
  /** The tool records something once the script took the result. */
  recordsWhenTaken: Schema.optionalKey(Schema.Literal(true)),
})
export type WireResult = typeof ResultSchema.Type

export const KillSourceSchema = Schema.Literals(["agent", "user", "runtime", "pause"])

const CommandSchema = Schema.Struct({
  sessionId: SessionIdSchema,
  meta: Schema.Struct({
    id: IdSchema,
    type: Schema.Literal("background_command"),
    description: Schema.String,
    summary: Schema.optionalKey(Schema.String),
    toolUseId: Schema.optionalKey(IdSchema),
    parentToolUseId: Schema.optionalKey(IdSchema),
    modelRequestId: Schema.optionalKey(IdSchema),
    notificationKey: IdSchema,
    watch: Schema.optionalKey(Schema.Literal(true)),
  }),
  logPath: Schema.String,
  /** By the clock of the machine, as every time in these messages. */
  startedAtMs: Schema.Finite,
  deadlineAtMs: Schema.optionalKey(Schema.Finite),
  /** How long the machine was suspended while the command ran. */
  heldMs: Schema.Finite,
  stoppedBy: Schema.optionalKey(KillSourceSchema),
})
export type WireCommand = typeof CommandSchema.Type

const CommandResultSchema = Schema.Struct({
  status: Schema.Literals(["completed", "failed", "cancelled", "stopped"]),
  content: Schema.String,
  executionOutputTail: Schema.optionalKey(Schema.String),
  exit: Schema.optionalKey(Schema.Union([Schema.Struct({ code: Schema.Int }), Schema.Struct({ signal: Schema.NullOr(Schema.String) })])),
  mutationEvidence: Schema.optionalKey(MutationEvidenceSchema),
})
export type WireCommandResult = typeof CommandResultSchema.Type

/** What the tool host tells of its own accord. Each event stays there until the project's computer holds it durably. */
export const EventSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("tracked"), command: CommandSchema }),
  Schema.Struct({
    kind: Schema.Literal("settled"), command: CommandSchema, result: CommandResultSchema,
    /** What a script call that held the command gets, for a command that a script started. */
    callResult: Schema.optionalKey(ResultSchema),
    /** The command ended inside its call, and the runtime that waited for the call is gone. */
    unanswered: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    kind: Schema.Literal("watch"), command: CommandSchema,
    event: Schema.Struct({ text: Schema.String, position: Count, dropped: Count }),
  }),
  /** One step of an edit: what the session's store records of it (ARCH-TOOLS-101). */
  Schema.Struct({
    kind: Schema.Literal("facts"), sessionId: SessionIdSchema, toolUseId: Schema.optionalKey(IdSchema),
    nodes: Schema.Array(SessionContentNodeRowSchema),
    facts: Schema.Array(Schema.Union(FileChangeFactSchemas)),
  }),
])
export type WireEvent = typeof EventSchema.Type
