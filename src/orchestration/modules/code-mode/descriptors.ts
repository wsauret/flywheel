import { Schema } from "effect"
import type { RuntimeTool, ScriptFunction } from "../../agent-runtime/tools/types.js"
import type { CodeNamespace } from "../../module-contract/module-seams.js"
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
  /** The external namespace that the tool belongs to, absent for a native tool. */
  readonly namespace?: string
  /** A native registration, including a script variant of a direct tool. */
  readonly direct?: true
  /** Every call answers with a refusal, because the agent holds no grant or the tool works only directly. The path
   *  stays callable, so the script reads the reason, but discovery omits it. */
  readonly refused?: true
  /** A short-form tool shows its input fields without the full contract. */
  readonly compact?: true
  /** The TypeScript type that a call resolves to, absent for the envelope of a code-only tool. */
  readonly returns?: string
}

interface CodeModeOmission {
  readonly path: string
  readonly reason: string
}

/** One request's script surface: the descriptors the guest builds its
 *  `tools` from, the exact map the host dispatches against, and why each
 *  other tool of the map is absent. */
export interface CodeModeToolSet {
  /** Names the guest's prepared runtime. Source generations name the external
   *  tools. A digest adds the native tools and the agent's refusals. Without
   *  a generation for each source, nothing is held across requests. */
  readonly revision: string | undefined
  readonly descriptors: readonly CodeModeToolDescriptor[]
  /** The external namespaces of the code-only tools. */
  readonly namespaces: readonly CodeNamespace[]
  readonly callable: ReadonlyMap<string, RuntimeTool>
  /** The functions that only scripts call, by the name of the global that calls each one (ARCH-TOOLS-083). */
  readonly functions: ReadonlyMap<string, ScriptFunction>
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
  | { readonly kind: "described"; readonly descriptor: CodeModeToolDescriptor }

function candidate(name: string, tool: RuntimeTool): Candidate {
  const path = `tools.${name}`
  const inputSchema = tool.shortForm ? tool.inputValidationSchema ?? tool.inputSchema : tool.inputSchema
  if (!isJsonSchema(inputSchema)) return { kind: "omitted", omission: { path, reason: "unsupported input schema" } }
  const segments = name.split(".")
  if (segments.some((segment) => UNSAFE_SEGMENTS.has(segment))) return { kind: "omitted", omission: { path, reason: "unsupported executable path" } }
  const description = tool.wire?.functionDescription ?? tool.description
  const { scriptResult } = tool
  return {
    kind: "described",
    descriptor: {
      name, path: segments, inputSchema,
      description: scriptResult?.note ? `${description} ${scriptResult.note}` : description,
      ...tool.codeNamespace === undefined ? {} : { namespace: tool.codeNamespace },
      ...tool.codeMode === "exclusive" ? {} : { direct: true as const, returns: scriptResult?.type ?? "string" },
      ...typeof tool.directOnly === "string" ? { refused: true as const } : {},
      ...tool.shortForm ? { compact: true as const } : {},
    },
  }
}

/** Describes the script surface of one request-pinned eligible map without
 *  making a second exposure decision. A tool path may continue past another
 *  tool's path, such as an external server named like a direct tool: the
 *  script calls `tools.read(input)` and `tools.read.lookup(input)` alike.
 *  `denied` names the planner's refusal wrappers, not omitted tools.
 *  `functions` have no path under `tools`: a global calls each one. */
export function describeCodeModeTools(eligible: ReadonlyMap<string, RuntimeTool>, revision: string | undefined, denied?: ReadonlySet<string>, namespaces: readonly CodeNamespace[] = [], functions: ReadonlyMap<string, ScriptFunction> = new Map()): CodeModeToolSet {
  const descriptors: CodeModeToolDescriptor[] = []
  const callable = new Map<string, RuntimeTool>()
  const omissions: CodeModeOmission[] = []
  for (const [name, tool] of eligible) {
    const entry = candidate(name, tool)
    if (entry.kind === "omitted") {
      omissions.push(entry.omission)
      continue
    }
    descriptors.push(denied?.has(name) ? { ...entry.descriptor, refused: true } : entry.descriptor)
    callable.set(name, tool)
  }
  // Source generations name external definitions, not the agent's refusals
  // or native definitions. Only those differences need a guest cache key.
  const direct = descriptors.filter((descriptor) => descriptor.direct)
  const hidden = descriptors.filter((descriptor) => !descriptor.direct && descriptor.refused).map(({ name }) => name)
  const named = revision === undefined || (direct.length === 0 && hidden.length === 0)
    ? revision
    : `${revision} direct:${Bun.hash(JSON.stringify([direct, hidden])).toString(36)}`
  return { revision: named, descriptors, namespaces, callable, functions, omissions }
}
