import { Schema } from "effect"
import type { BoundedStringCodeModeOutput, RuntimeTool } from "../../agent-runtime/tools/types.js"
import type { JsonSchema } from "./script/tool-schema.js"

/** What a script sees from a call with the default transport. */
export const CodeToolResultSchema = Schema.Struct({
  outcome: Schema.Literals(["ok", "error", "interrupted"]),
  // A key annotation: Effect's JSON Schema of `Schema.Unknown` is `{}` and
  // drops the schema's own description.
  content: Schema.Unknown.annotateKey({
    description: "Parsed data when the tool's text output is a JSON object or array; otherwise the raw string.",
  }),
})
export type CodeToolResult = typeof CodeToolResultSchema.Type

/** Plain data that names one callable tool. It crosses to the guest and
 *  grants nothing: the host resolves every call against its own map. */
export interface CodeModeToolDescriptor {
  readonly name: string
  readonly path: readonly string[]
  readonly description: string
  readonly inputSchema: JsonSchema
  /** A native registration, including a script variant of a direct tool. */
  readonly direct?: true
  /** Keep the host refusal callable but omit this path from discovery. */
  readonly refused?: true
  /** A short-form tool shows its input fields without the full contract. */
  readonly compact?: true
  /** The encoder's TypeScript result type, absent for the default envelope. */
  readonly returns?: string
}

interface CodeModeOmission {
  readonly path: string
  readonly reason: string
}

/** A tool a script can call: one whose result has a script transport. */
type CallableCodeModeTool = RuntimeTool & { readonly codeModeOutput: BoundedStringCodeModeOutput }

/** One request's script surface: the descriptors the guest builds its
 *  `tools` from, the exact map the host dispatches against, and why each
 *  other script-eligible tool is absent. */
export interface CodeModeToolSet {
  /** Names the guest's prepared runtime. Source generations name the external
   *  tools. A digest adds the native tools and the agent's refusals. Without
   *  a generation for each source, nothing is held across requests. */
  readonly revision: string | undefined
  readonly descriptors: readonly CodeModeToolDescriptor[]
  readonly callable: ReadonlyMap<string, CallableCodeModeTool>
  readonly omissions: readonly CodeModeOmission[]
}

export function isJsonSchema(value: unknown): value is JsonSchema {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (!("type" in value) || value.type === undefined) return true
  return typeof value.type === "string" || (Array.isArray(value.type) && value.type.every((item) => typeof item === "string"))
}

const UNSAFE_SEGMENTS = new Set(["", "__proto__", "constructor", "prototype"])

type Candidate =
  | { readonly kind: "omitted"; readonly omission: CodeModeOmission }
  | { readonly kind: "described"; readonly descriptor: CodeModeToolDescriptor; readonly tool: CallableCodeModeTool }

function hasScriptTransport(tool: RuntimeTool): tool is CallableCodeModeTool {
  return tool.codeModeOutput !== undefined
}

function candidate(name: string, tool: RuntimeTool): Candidate | undefined {
  if (tool.codeMode === undefined) return undefined
  const path = `tools.${name}`
  if (!hasScriptTransport(tool)) return { kind: "omitted", omission: { path, reason: "incomplete code-mode transport contract" } }
  const inputSchema = tool.shortForm ? tool.inputValidationSchema ?? tool.inputSchema : tool.inputSchema
  if (!isJsonSchema(inputSchema)) return { kind: "omitted", omission: { path, reason: "unsupported input schema" } }
  const segments = name.split(".")
  if (segments.some((segment) => UNSAFE_SEGMENTS.has(segment))) return { kind: "omitted", omission: { path, reason: "unsupported executable path" } }
  const description = tool.codeModeDescription ?? tool.wire?.functionDescription ?? tool.description
  const { signature } = tool.codeModeOutput
  return {
    kind: "described",
    descriptor: {
      name, path: segments, inputSchema,
      description: signature ? `${description} ${signature.failure}` : description,
      ...signature ? { returns: signature.returns } : {},
      ...tool.codeMode === "shared" ? { direct: true as const } : {},
      ...tool.shortForm ? { compact: true as const } : {},
    },
    tool,
  }
}

/** Describes the script surface of one request-pinned eligible map without
 *  making a second exposure decision. A tool path may continue past another
 *  tool's path, such as an external server named like a direct tool: the
 *  script calls `tools.read(input)` and `tools.read.lookup(input)` alike.
 *  `denied` names the planner's refusal wrappers, not omitted tools. */
export function describeCodeModeTools(eligible: ReadonlyMap<string, RuntimeTool>, revision: string | undefined, denied?: ReadonlySet<string>): CodeModeToolSet {
  const descriptors: CodeModeToolDescriptor[] = []
  const callable = new Map<string, CallableCodeModeTool>()
  const omissions: CodeModeOmission[] = []
  for (const [name, tool] of eligible) {
    const entry = candidate(name, tool)
    if (entry === undefined) continue
    if (entry.kind === "omitted") {
      omissions.push(entry.omission)
      continue
    }
    descriptors.push(denied?.has(name) ? { ...entry.descriptor, refused: true } : entry.descriptor)
    callable.set(name, entry.tool)
  }
  // Source generations name external definitions, not the agent's refusals
  // or native definitions. Only those differences need a guest cache key.
  const direct = descriptors.filter((descriptor) => descriptor.direct)
  const hidden = descriptors.filter((descriptor) => !descriptor.direct && descriptor.refused).map(({ name }) => name)
  const named = revision === undefined || (direct.length === 0 && hidden.length === 0)
    ? revision
    : `${revision} direct:${Bun.hash(JSON.stringify([direct, hidden])).toString(36)}`
  return { revision: named, descriptors, callable, omissions }
}
