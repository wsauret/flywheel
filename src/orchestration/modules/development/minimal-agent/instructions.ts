import { readFileSync } from "node:fs"
import { Schema } from "effect"
import type { ToolDef } from "../../../agent-runtime/llm/types.js"

/**
 * The model-visible text of the minimal agent: its system prompt and its one tool, `bash`.
 *
 * Both are vendored verbatim under `vendored/` from the published minimal harness at commit
 * 06343fe89fb088929df4e2b073fd218ffb30b747 (credited in THIRD-PARTY-NOTICES.md). `prompt.md` is the upstream file
 * byte for byte. `bash-tool.json` is the upstream bash tool specification, with its required `description` argument,
 * rendered as JSON from the upstream source; `{user}` is the placeholder that upstream fills with the account name.
 *
 * What the model reads is the vendored text with exactly the replacements of `TEXT_LEDGER`, then with the
 * placeholders that upstream itself fills at startup filled in. The drift test holds both to their pinned hashes.
 *
 * Behavior deviations from upstream, which change no vendored text:
 * - Transport: requests go through Flywheel's model client and its routes, so any model Flywheel serves works. On
 *   the Claude subscription route the engine adds its billing, identity, and environment text, and renames the tool
 *   on the wire. Flywheel's own runtime reminders are not sent; entries that a route adds to a request's history stay
 *   in the transcript.
 * - History: transcript.json holds Flywheel's conversation messages, not a provider's native items.
 * - Notes and the turn footer are user text: Flywheel's history has no mid-conversation system or developer role.
 * - Footer cost: Flywheel's own usage estimate, labeled as an estimate, because subscription use bills no dollars.
 * - An edited transcript is reverted on the HTTP 400 and 422 refusals that upstream reverts on, on a provider's refusal
 *   of the conversation's content, and when Flywheel cannot convert it to a request at all. A request that a provider
 *   accepted with an edit makes that edit the last good version at once; upstream waits for the end of the turn, so a
 *   second edit in that turn that the provider refuses also loses the first.
 * - The first message's context lists project skills only from `.agents/skills`; it holds no personal
 *   instructions, personal skills, or tool servers, because Flywheel has no equivalent of those upstream homes.
 * - The command environment is Flywheel's own, without the upstream session variable.
 * - Each command runs in an owned container, as every Flywheel launch does. A job that the command starts detached
 *   keeps running after its call, as the tool description says, but ends with the run; upstream leaves it running.
 *   A command whose shell a signal ends reports the shell's status, 128 plus the signal number, where upstream
 *   reports the negated signal number.
 */

const VENDORED = new URL("vendored/", import.meta.url)

/** SHA-256 of each vendored file at the pinned upstream commit. */
export const VENDORED_SHA256 = {
  "prompt.md": "aea7a9a804c2c1fa32fc42b90b36dd4cc49cc320afddf1f8ea624766e010802c",
  "bash-tool.json": "3f00526ee163916fdd68200e509e757f519acd2a78e3a4a786afa960d99ccafd",
} as const

interface TextReplacement {
  readonly file: keyof typeof VENDORED_SHA256
  readonly find: string
  readonly replace: string
  readonly reason: string
}

/** Every narrow edit of the vendored text. Each `find` occurs exactly once in its file. */
export const TEXT_LEDGER: readonly TextReplacement[] = [
  {
    file: "prompt.md",
    find: "{image_part}",
    replace: "an image block {\"type\": \"image\", \"mediaType\": \"image/png\", \"data\": \"<base64>\"} in a user item's content",
    reason: "transcript.json holds Flywheel's message shape, so the image block is named in that shape instead of a provider's",
  },
  {
    file: "bash-tool.json",
    find: "in the workdir from config.json.",
    replace: "in {workdir}.",
    reason: "the minimal agent has no config.json; commands run in the project directory",
  },
  {
    file: "bash-tool.json",
    find: "(default from config.json)",
    replace: "(default 120)",
    reason: "the minimal agent has no config.json; 120 seconds is the upstream default",
  },
]

/** The vendored text of `file`, exactly as upstream ships it. */
export function vendoredText(file: keyof typeof VENDORED_SHA256): string {
  return readFileSync(new URL(file, VENDORED), "utf8")
}

function ledgered(file: keyof typeof VENDORED_SHA256): string {
  return TEXT_LEDGER.filter((entry) => entry.file === file).reduce((text, entry) => text.replace(entry.find, entry.replace), vendoredText(file))
}

/** The system prompt, with the transcript path filled in as upstream fills it. */
export function systemPrompt(transcriptPath: string): string {
  return ledgered("prompt.md").replaceAll("{transcript_path}", transcriptPath)
}

const decodeToolSpec = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  parameters: Schema.Record(Schema.String, Schema.Unknown),
})))

/** The bash tool as Flywheel's model client takes it, naming the account that runs commands and their directory. */
export function bashTool(user: string, workdir: string): ToolDef {
  const spec = decodeToolSpec(ledgered("bash-tool.json"))
  return { name: spec.name, description: spec.description.replace("{user}", () => user).replace("{workdir}", () => workdir), input_schema: spec.parameters }
}
