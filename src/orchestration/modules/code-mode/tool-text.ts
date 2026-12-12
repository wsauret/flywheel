/**
 * The model-visible text of the `code` tool: its description, its one prompt guideline, its input field, and the
 * grammar that constrains a raw script on a provider with grammar-constrained custom tools.
 *
 * The `UPSTREAM` texts are copied verbatim from the upstream Code Mode extension at the commit that
 * `script/upstream-text.json` pins (credited in THIRD-PARTY-NOTICES.md). What the model
 * reads is that text with exactly the replacements of `TEXT_LEDGER` for its variant. The drift test
 * `tests/unit/orchestration/modules/code-mode/tool-text.test.ts` pins their digests and checks both wire forms.
 *
 * Shape deviation, which changes no copied text: the upstream input field is named `code`. Flywheel names it `input`,
 * because a custom tool call enters Flywheel as `{ input: <raw text> }` and both wire forms then read one field.
 */

import upstream from "./script/upstream-text.json" with { type: "json" }

export const UPSTREAM = upstream.texts

/** Which description a request sends. `custom`: the grammar-constrained form, whose call is the raw script.
 *  `function`: the JSON function form, whose `input` string holds the script. `catalog`: whether the request has a
 *  Code Mode catalog of code-only tools. */
export interface DescriptionVariant {
  readonly form: "custom" | "function"
  readonly catalog: boolean
}

interface TextReplacement {
  readonly text: Exclude<keyof typeof UPSTREAM, "sourceGrammar" | "inputDescription">
  readonly find: string
  readonly replace: string
  /** The variants the replacement applies to; absent for every variant. */
  readonly when?: Partial<DescriptionVariant>
  readonly reason: string
}

const DISCOVERY_LINE = `Before first use, \`return await api(...)\` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or \`{ query: "what you want to do", namespace? }\` to search. Ask for everything you need in one call; "…" marks text cut short.\n`

/** Every narrow edit of the copied text. Each `find` occurs exactly once in its upstream text. */
export const TEXT_LEDGER: readonly TextReplacement[] = [
  {
    text: "description",
    find: "Run JavaScript in a sandbox:",
    replace: "Run JavaScript in a confined interpreter:",
    reason: "the interpreter runs in a Worker that confines the program but is not a security sandbox (ARCH-TOOLS-042)",
  },
  {
    text: "description",
    find: "the input is the raw body of an async function (not JSON, no code fence)",
    replace: "the `input` string is the raw body of an async function (no code fence)",
    when: { form: "function" },
    reason: "a provider without grammar-constrained custom tools sends the script as the `input` string of a JSON call",
  },
  {
    text: "description",
    find: "the tools you are offered",
    replace: "the file and shell tools you are offered",
    reason: "scripts call only the offered file and shell tools, not every offered tool",
  },
  {
    text: "description",
    find: "the `codemode` section",
    replace: "the Code Mode catalog",
    when: { catalog: true },
    reason: "the catalog of code-only tools is the Code Mode catalog",
  },
  {
    text: "description",
    find: ", and the tools and namespaces in the `codemode` section",
    replace: "",
    when: { catalog: false },
    reason: "a request without code-only tools has no catalog",
  },
  {
    text: "description",
    find: DISCOVERY_LINE,
    replace: "Before first use, `return searchCatalog({ namespace, query })` shows the catalog's tools with exact paths and signatures, by namespace or by query; they resolve to `{ outcome, content }`. Ask for everything you need in one call.\n",
    when: { catalog: true },
    reason: "the global `searchCatalog` discovers code-only tools in place of `api()`, and their calls resolve to the result envelope",
  },
  {
    text: "description",
    find: DISCOVERY_LINE,
    replace: "",
    when: { catalog: false },
    reason: "a request without code-only tools has nothing to discover",
  },
  {
    text: "description",
    find: "`image(dataUrlOrImageBlock)`, `exit()`, `store(key, value)`/`load(key)` across calls, ",
    replace: "",
    reason: "scripts have no image, exit, or cross-call storage helpers",
  },
  {
    text: "guideline",
    find: "Use codemode",
    replace: "Use code",
    reason: "the tool is named `code`",
  },
]

function applies(entry: TextReplacement, variant: DescriptionVariant): boolean {
  return (entry.when?.form ?? variant.form) === variant.form && (entry.when?.catalog ?? variant.catalog) === variant.catalog
}

function ledgered(text: TextReplacement["text"], variant: DescriptionVariant): string {
  return TEXT_LEDGER.filter((entry) => entry.text === text && applies(entry, variant)).reduce<string>((result, entry) => result.replace(entry.find, () => entry.replace), UPSTREAM[text])
}

/** The description of one variant. */
export function codeToolDescription(variant: DescriptionVariant): string {
  return ledgered("description", variant)
}

/** The prompt guideline, which the system prompt states with the other tool guidelines. */
export const CODE_TOOL_GUIDELINE = ledgered("guideline", { form: "custom", catalog: false })
