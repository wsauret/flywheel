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

import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js"
import type { CodeModeToolSet } from "./descriptors.js"
import { CODE_MODE_LIMITS } from "./limits.js"
import upstream from "./script/upstream-text.json" with { type: "json" }

export const UPSTREAM = upstream.texts

/** Which description a request sends. `custom`: the grammar-constrained form, whose call is the raw script.
 *  `function`: the JSON function form, whose `input` string holds the script. */
export interface DescriptionVariant {
  readonly form: "custom" | "function"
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

const DIRECT_CALL_LINE = "File and shell tools take the same input as a direct call, so call them without a lookup.\n"

const PATCH_TOOL = "apply_patch"
const STRUCTURED_TOOL = "edit"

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
    replace: "your permitted tools, except a few that refuse and say to call them directly",
    reason: "a tool that holds, ends or moves the turn works only directly, and its refusal in a script says so (ARCH-TOOLS-064); no name depends on one agent's grant (ARCH-CONTEXT-018)",
  },
  {
    text: "description",
    find: "and the tools and namespaces in the `codemode` section",
    replace: "and the tools of any Code Mode namespaces that your system prompt lists",
    reason: "the system prompt lists the namespaces, so the description is the same with and without external servers (ARCH-CONTEXT-050)",
  },
  {
    text: "description",
    find: "so filter, join and count inside the script.",
    replace: "so filter, join and count inside the script. Top-level variables, functions and classes persist across calls and can be declared again. Keep intermediate results in variables, reuse them instead of repeating work, and return only what the next decision needs.",
    reason: "the variables of a script stay available to later scripts of the branch (PI-CAP-028); adapted from the description of opencode `packages/core/src/codemode/tool.ts`",
  },
  {
    text: "description",
    find: "`store(key, value)`/`load(key)` across calls",
    replace: "`store(key, value)`/`load(key)` for small JSON that also survives a Flywheel update",
    reason: "variables also persist across calls, but an update can reset them (PI-CAP-033)",
  },
  {
    text: "description",
    find: DISCOVERY_LINE,
    replace: DIRECT_CALL_LINE,
    reason: "a lookup before first use asked almost always for a tool that the model already had; the search paragraph after this text states all of searchCatalog",
  },
  {
    text: "description",
    find: "`image(dataUrlOrImageBlock)`, `exit()`, ",
    replace: "",
    reason: "scripts have no image or exit helper",
  },
  {
    text: "description",
    find: '{"max_output_tokens": 10000, "timeout_ms": 60000}`.',
    replace: `{"max_output_tokens": 20000}\` (default ${CODE_MODE_LIMITS.defaultOutputTokens}, at most ${CODE_MODE_LIMITS.maxOutputTokens}; \`"timeout_ms"\` sets a hard deadline, none by default). A long script continues in the background, and \`"background": true\` in that line starts it there. Its result arrives by itself, so do not poll for it. It saves no variables or \`store()\` values, so return what you need.`,
    reason: "the upstream example shows the default budget and a deadline without saying what either is, and recorded scripts copied the pair; a deadline ends a script that would otherwise continue in the background (PI-CAP-034); a background script saves nothing (PI-CAP-032), so it must return what later scripts need",
  },
  {
    text: "editGuidelines",
    find: "Use edit",
    replace: `When you may use ${PATCH_TOOL}, scripts can also call \`await tools.${STRUCTURED_TOOL}({path, edits: [{old_string, new_string}]})\`. Use edit`,
    reason: "on patch profiles, only scripts can use the structured registration and the same grant covers both",
  },
  {
    text: "editGuidelines",
    find: "edits[].oldText",
    replace: "edits[].old_string",
    reason: "the structured edit schema uses old_string",
  },
  {
    text: "editGuidelines",
    find: "unchanged regions.",
    replace: "unchanged regions. Returns diff text or rejects. For repeated file updates, compute the replacements from your reads and await tools.edit in the same script.",
    reason: "state the script result and teach the read-to-edit loop for repeated changes",
  },
  {
    text: "guideline",
    find: "Use codemode",
    replace: "Use code",
    reason: "the tool is named `code`",
  },
]

function applies(entry: TextReplacement, variant: DescriptionVariant): boolean {
  return (entry.when?.form ?? variant.form) === variant.form
}

function ledgered(text: TextReplacement["text"], variant: DescriptionVariant): string {
  return TEXT_LEDGER.filter((entry) => entry.text === text && applies(entry, variant)).reduce<string>((result, entry) => result.replace(entry.find, () => entry.replace), UPSTREAM[text])
}

/** The description of one variant, whose line about direct calls names the tools that the tree check `has` holds
 *  (ARCH-CONTEXT-033). */
export function codeToolDescription(variant: DescriptionVariant, has: CapabilityCheck): string {
  const named = [...(["read", "edit", "write"].some((term) => has(term)) ? ["file"] : []), ...(has("bash") ? ["shell"] : [])].join(" and ")
  const line = named === "" ? "" : DIRECT_CALL_LINE.replace("File and shell", `${named.charAt(0).toUpperCase()}${named.slice(1)}`)
  return ledgered("description", variant).replace(DIRECT_CALL_LINE, line)
}

/** The prompt guideline, which the system prompt states with the other tool guidelines. */
export const CODE_TOOL_GUIDELINE = ledgered("guideline", { form: "custom" })

const CODE_EDIT_GUIDANCE = ledgered("editGuidelines", { form: "custom" })

/** Teaches input blocks. Adapted from the description in opencode `packages/core/src/codemode/tool.ts`. The example calls
 *  no tool. */
export const inputBlockGuide = (has: CapabilityCheck): string => `Put multi-line text, such as file content${has("bash") ? ", a shell command" : ""} or a prompt, in an input block before the program and read it as \`inputs.<name>\`; nothing in it needs escaping. Pick a tag absent from the text and close with a line of just that tag, not a comment. For a trailing newline, leave an empty line before it.
// @input: readme <<'END'
Run \`npm run \${task}\` from C:\\work\\app
END
return inputs.readme`

/** The tree shares this paragraph, so check the planned names, including refusal wrappers (ARCH-CONTEXT-018). */
export function codeEditGuidance(callable: CodeModeToolSet["callable"]): string | undefined {
  return callable.has(PATCH_TOOL) && callable.has(STRUCTURED_TOOL) ? CODE_EDIT_GUIDANCE : undefined
}
