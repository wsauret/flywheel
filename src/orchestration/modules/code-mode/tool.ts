import { Schema } from "effect"
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js"
import type { RuntimeTool, ToolResult } from "../../agent-runtime/tools/types.js"
import { namespaceCatalog, SEARCH_RULES } from "./catalog.js"
import type { CodeModeToolSet } from "./descriptors.js"
import type { CodeModeService } from "./service.js"
import { codeEditGuidance, CODE_TOOL_GUIDELINE, codeToolDescription, inputBlockGuide, UPSTREAM, type DescriptionVariant } from "./tool-text.js"

/** `input` is the script. `source` is the field that calls recorded before the script moved to `input`, which a
 *  conversation's history still holds. */
const CodeInput = Schema.Struct({ input: Schema.optionalKey(Schema.String), source: Schema.optionalKey(Schema.String) })

export interface CodeToolOptions {
  readonly tools: CodeModeToolSet
  readonly service: CodeModeService
  /** How long a script may hold its call. */
  readonly holdMs: number
  /** The tree check that the description reads (ARCH-CONTEXT-033). */
  readonly has: CapabilityCheck
  /** Settles once the sources of the code-only tools have started, for a script that continues as the runtime starts. */
  readonly ready: () => Promise<void>
}

/** The `code` tool of one request: a script transport over that request's
 *  exact callable map, executed by the process's Code Mode service. A
 *  provider with grammar-constrained custom tools receives the raw script;
 *  every other provider receives it as the `input` string of a JSON call. */
export function createCodeTool(options: CodeToolOptions): RuntimeTool {
  const guides = [...options.tools.functions.values()].map(({ tool: { description } }) => description)
  const extras = [inputBlockGuide(options.has), codeEditGuidance(options.tools.callable), ...guides, SEARCH_RULES].filter(text => text !== undefined)
  const promptCatalog = namespaceCatalog(options.tools.namespaces)
  const described = (form: DescriptionVariant["form"]) => [codeToolDescription({ form }, options.has), ...extras].join("\n\n")
  const tool: RuntimeTool = {
    name: "code",
    action: "shell_exec",
    description: described("custom"),
    wire: { kind: "custom", grammar: { syntax: "lark", definition: UPSTREAM.sourceGrammar }, functionDescription: described("function") },
    promptGuidelines: [CODE_TOOL_GUIDELINE],
    ...(promptCatalog === undefined ? {} : { promptCatalog }),
    inputSchema: {
      type: "object",
      properties: { input: { type: "string", description: UPSTREAM.inputDescription } },
      required: ["input"],
      additionalProperties: false,
    },
    inputValidationSchema: {
      type: "object",
      properties: { input: { type: "string" }, source: { type: "string" } },
      additionalProperties: false,
    },
    directOnly: "A script cannot start another script.",
    gateAdmission: "none",
    isConcurrencySafe: true,
    // The script's output budget (10,000 estimated tokens, or its `max_output_tokens` within the host ceiling) bounds
    // the result, and the cut text's whole output is saved through the ordinary output boundary.
    boundsOwnOutput: true,
    // The Code Mode host's clock and the foreground hold bound the call, and each nested call
    // keeps the dispatcher watchdog; a second timer on the program would end
    // it while nested progress shows it busy (ARCH-TOOLS-006, ARCH-TOOLS-042).
    unboundedDuration: true,
    savedWork: {
      module: "code-mode",
      ready: options.ready,
      continue: (work, context) => options.service.continue(work, context, tools),
    },
    async execute(input, context): Promise<ToolResult> {
      const decoded = Schema.decodeUnknownSync(CodeInput)(input)
      const source = decoded.input ?? decoded.source
      if (source === undefined) throw new Error("The code tool needs the script in `input`.")
      return await options.service.run({ source, tools, parentToolUseId: context.toolUseId, createBatch: context.createNestedToolDispatchBatch, holdMs: options.holdMs }, context)
    },
  }
  // The tool joins the map that its scripts dispatch against, so a script that calls it reads why it cannot.
  const tools: CodeModeToolSet = { ...options.tools, callable: new Map([...options.tools.callable, [tool.name, tool]]) }
  return tool
}
