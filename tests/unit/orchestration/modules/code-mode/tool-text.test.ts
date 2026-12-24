import { describe, expect, test } from "bun:test"
import fixture from "../../../../../src/orchestration/modules/code-mode/script/upstream-text.json" with { type: "json" }
import { OPENAI_RESPONSES_TOOL_PRESENTATION } from "../../../../../src/orchestration/agent-runtime/llm/provider-description.js"
import { FUNCTION_TOOL_PRESENTATION } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { applyPatchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js"
import { editDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/edit.js"
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { TEXT_LEDGER, UPSTREAM, type DescriptionVariant } from "../../../../../src/orchestration/modules/code-mode/tool-text.js"
import { codeToolOver } from "../../../../helpers/code-mode-worker.js"

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
const occurrences = (text: string, part: string) => text.split(part).length - 1

/** The fixture text with the ledger's replacements for `variant`, applied here independently of the tool. */
function expectedText(text: "description" | "guideline" | "editGuidelines", variant: DescriptionVariant): string {
  return TEXT_LEDGER
    .filter((entry) => entry.text === text && (entry.when?.form ?? variant.form) === variant.form && (entry.when?.catalog ?? variant.catalog) === variant.catalog)
    .reduce<string>((result, entry) => result.split(entry.find).join(entry.replace), fixture.texts[text])
}

/** The catalog of the request with a code-only tool, which follows the description after a blank line. */
const CATALOG_SUFFIX = "\n\nThe Code Mode catalog below"

/** The upstream part of a description: the text before the catalog, which has no blank line. */
const upstreamPart = (description: string | undefined) => description?.split("\n\n")[0]

/** The `code` tool of a request with or without a catalog of code-only tools. */
function codeTool(catalog: boolean, native: RuntimeTool[] = []): RuntimeTool {
  const external: RuntimeTool = { name: "work.lookup", action: "shell_exec", description: "Look up", inputSchema: { type: "object" }, codeMode: "exclusive", codeModeOutput: { kind: "bounded-string", encode: (result) => ({ outcome: result.outcome, content: "" }) }, isConcurrencySafe: true, execute: async () => ({ outcome: "ok", content: "" }) }
  const tools = catalog ? [...native, external] : native
  return codeToolOver(new Map(tools.map(tool => [tool.name, tool])))
}

describe("code tool text drift", () => {
  test("the copied texts keep the hashes pinned at the upstream commit", () => {
    expect({
      description: sha256(fixture.texts.description),
      sourceGrammar: sha256(fixture.texts.sourceGrammar),
      guideline: sha256(fixture.texts.guideline),
      inputDescription: sha256(fixture.texts.inputDescription),
      editGuidelines: sha256(fixture.texts.editGuidelines),
    }).toEqual({
      description: "c496544bc8e455cc3d5e26704114f47c3e622e4cec28183af305d09a4b7b22cd",
      sourceGrammar: "c9c974d537396a68413b8e340792600fdb328282c13451dcadb64a472357e8ca",
      guideline: "24638ec8300690a28691f1a0aac17a5d12c4262ffa3e7bb69163fc5803cc13e4",
      inputDescription: "13e271c77a6f3d8bb9ac38e375e41e7cd436cf997b39f1d066c1f4675e84ac07",
      editGuidelines: "bf61af1fcdffc86b590f77260405a382cb7624ff0136ae1fa819d67e60a1c3c6",
    })
  })

  test("each ledgered replacement finds exactly one place in its upstream text", () => {
    for (const entry of TEXT_LEDGER) expect({ find: entry.find, count: occurrences(UPSTREAM[entry.text], entry.find) }).toEqual({ find: entry.find, count: 1 })
  })

  test("every description, the guideline, the grammar, and the input field are the upstream texts with exactly the ledgered replacements", () => {
    for (const catalog of [false, true]) {
      const tool = codeTool(catalog)
      const functionDescription = tool.wire?.kind === "custom" ? tool.wire.functionDescription : undefined
      expect(upstreamPart(tool.description)).toBe(expectedText("description", { form: "custom", catalog }))
      expect(upstreamPart(functionDescription)).toBe(expectedText("description", { form: "function", catalog }))
      expect([tool.description.includes(CATALOG_SUFFIX), functionDescription?.includes(CATALOG_SUFFIX)]).toEqual([catalog, catalog])
      expect(tool.wire).toMatchObject({ kind: "custom", grammar: { syntax: "lark", definition: fixture.texts.sourceGrammar } })
      expect(tool.promptGuidelines).toEqual([expectedText("guideline", { form: "custom", catalog })])
      expect(tool.inputSchema).toEqual({ type: "object", properties: { input: { type: "string", description: fixture.texts.inputDescription } }, required: ["input"], additionalProperties: false })
    }
  })

  test("a request without code-only tools reads the description of its own tools, and no advice to look up a file or shell tool", () => {
    const tool = codeTool(false)
    expect(tool.description).toBe([
      "Run JavaScript in a confined interpreter: the input is the raw body of an async function (not JSON, no code fence). Tools are `await tools.<name>(args)`: your permitted tools, except a few that refuse and say to call them directly. Calls resolve to JSON values, or text for tools without an output type, and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). A promise in an argument is awaited. Only what you `return` or `text()` comes back, so filter, join and count inside the script. Top-level variables, functions and classes persist across calls and can be declared again. Keep intermediate results in variables, reuse them instead of repeating work, and return only what the next decision needs.",
      'File and shell tools take the same input as a direct call, so call them without a lookup. For any other tool, `return searchCatalog({ includeNative: true, query: "name or keywords" })` shows its exact path, description and signature. Omit `query` to browse.',
      'Also: `console.log()`, `store(key, value)`/`load(key)` for small JSON that also survives a Flywheel update, an optional first line `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`. The most that `max_output_tokens` can ask for is 25000. A long script continues in the background, and `"background": true` in that line starts it there. Its result arrives when it ends. It saves no variables or `store()` values. Do not poll for it.',
    ].join("\n"))
    expect(tool.promptGuidelines).toEqual(["Use code to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls."])
  })
})

describe("code tool provider input", () => {
  const definition = (tool: RuntimeTool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema, ...tool.wire ? { wire: tool.wire } : {} })

  test("both wire forms teach repeated replacements only when the tree offers both script registrations", () => {
    for (const catalog of [false, true]) {
      const both = definition(codeTool(catalog, [applyPatchDefinition, editDefinition]))
      const neither = definition(codeTool(catalog))
      const editOnly = definition(codeTool(catalog, [editDefinition]))
      const patchOnly = definition(codeTool(catalog, [applyPatchDefinition]))
      for (const presentation of [OPENAI_RESPONSES_TOOL_PRESENTATION, FUNCTION_TOOL_PRESENTATION]) {
        const { kind: form, description } = presentation.present(both)
        const plain = presentation.present(neither).description
        expect(presentation.present(editOnly).description).toBe(plain)
        expect(presentation.present(patchOnly).description).toBe(plain)
        expect(plain).not.toContain("tools.edit")
        expect(plain).toContain("searchCatalog({ includeNative: true")
        expect(plain).toContain("`store(key, value)`/`load(key)` for small JSON")
        const guidance = expectedText("editGuidelines", { form, catalog })
        expect(description).toBe(catalog ? plain.replace(CATALOG_SUFFIX, `\n\n${guidance}${CATALOG_SUFFIX}`) : `${plain}\n\n${guidance}`)
        expect(description).toContain("`await tools.edit({path, edits: [{old_string, new_string}]})`")
        expect(description).toContain("For repeated file updates, compute the replacements from your reads and await tools.edit in the same script.")
      }
    }
  })

  test("a provider with grammar-constrained custom tools receives the raw-script form, and every other provider the JSON form", () => {
    const tool = codeTool(true)
    const catalog = tool.description.slice(tool.description.indexOf("\n\n"))
    expect(OPENAI_RESPONSES_TOOL_PRESENTATION.present(definition(tool))).toEqual({
      kind: "custom",
      description: expectedText("description", { form: "custom", catalog: true }) + catalog,
      inputFormat: { type: "grammar", syntax: "lark", definition: fixture.texts.sourceGrammar },
    })
    expect(FUNCTION_TOOL_PRESENTATION.present(definition(tool))).toEqual({
      kind: "function",
      description: expectedText("description", { form: "function", catalog: true }) + catalog,
      inputFormat: tool.inputSchema,
    })
  })
})
