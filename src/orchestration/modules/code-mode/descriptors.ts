import { Schema } from "effect"
import type { BoundedStringCodeModeOutput, RuntimeTool } from "../../agent-runtime/tools/types.js"
import type { JsonSchema } from "./script/tool-schema.js"

/** What a script sees from every bridged call. */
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
  /** The model is also offered the tool directly, so it knows the tool and
   *  the Code Mode catalog does not list it. Absent for a code-only tool. */
  readonly direct?: true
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
  /** Names the descriptors: two surfaces of one composition with the same
   *  revision have equal descriptors, so the catalog and the guest's prepared
   *  runtime of that revision serve both. The code-only tools' sources name
   *  theirs with their generations, and a digest names the direct tools'.
   *  Absent while a code-only tool source states no generation, so nothing is
   *  held across requests. */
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
  if (!isJsonSchema(tool.inputSchema)) return { kind: "omitted", omission: { path, reason: "unsupported input schema" } }
  const segments = name.split(".")
  if (segments.some((segment) => UNSAFE_SEGMENTS.has(segment))) return { kind: "omitted", omission: { path, reason: "unsupported executable path" } }
  return {
    kind: "described",
    descriptor: { name, path: segments, description: tool.description, inputSchema: tool.inputSchema, ...tool.codeMode === "exclusive" ? {} : { direct: true as const } },
    tool,
  }
}

/** Describes the script surface of one request-pinned eligible map without
 *  making a second exposure decision. A tool path may continue past another
 *  tool's path, such as an external server named like a direct tool: the
 *  script calls `tools.read(input)` and `tools.read.lookup(input)` alike. */
export function describeCodeModeTools(eligible: ReadonlyMap<string, RuntimeTool>, revision: string | undefined): CodeModeToolSet {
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
    descriptors.push(entry.descriptor)
    callable.set(name, entry.tool)
  }
  const direct = descriptors.filter((descriptor) => descriptor.direct)
  // A direct tool's descriptor comes from its definition, which no code-only source generation names.
  const named = revision === undefined || direct.length === 0 ? revision : `${revision} direct:${Bun.hash(JSON.stringify(direct)).toString(36)}`
  return { revision: named, descriptors, callable, omissions }
}
