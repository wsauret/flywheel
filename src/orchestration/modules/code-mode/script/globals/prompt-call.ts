import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { isRecord } from "../../../../../infra/guards/record.js"
import { redactSecretsPrefix } from "../../../../../infra/redact-secrets.js"
import { truncateUtf8Prefix } from "../../../../../infra/substrate/output/text/truncate-output.js"
import { toJson } from "../tool-argument.js"

/** The most of a prompt's first line that names a call without a label. */
const LABEL_BYTES = 80

/** The part of a prompt that is redacted for its label. A mask is shorter than its credential, so more than the label
 *  itself is read. */
const LABEL_SOURCE_CHARS = 1024

/** Names a call by the start of its prompt. The cut follows the redaction, because no pattern matches the first part of
 *  a credential. */
const promptLabel = (prompt: string): string =>
  truncateUtf8Prefix(redactSecretsPrefix(prompt.trim(), LABEL_SOURCE_CHARS).text.split("\n", 1).join(""), LABEL_BYTES)

type Options = { readonly [key: string]: Json }

const isOptions = (value: Json): value is Options => isRecord(value)

/** The arguments of a call `name(prompt, options?)`. */
interface PromptCall {
  readonly prompt: string
  /** The label that the call states, or for a missing or blank one the redacted start of the prompt's first line. */
  readonly label: Json
  /** The other options. */
  readonly options: Options
}

// The strict options are adapted from opencode `packages/core/src/codemode/agents.ts` at
// 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md).
/** Reads the arguments of a global that takes a prompt and one object with only the named `options`. Throws the
 *  `HostFailure` that the script sees. */
export function promptCall(name: string, options: readonly string[], args: ReadonlyArray<unknown>): PromptCall {
  const invalid = (problem: string) => Host.fail("InvalidToolInput", `${name}(prompt, options?) ${problem}`)
  const [prompt, given = {}] = args.map((arg) => toJson(arg))
  if (args.length > 2 || typeof prompt !== "string" || prompt.trim() === "") throw invalid("needs a prompt string that is not empty, and takes one options object.")
  if (!isOptions(given)) throw invalid("takes its options as one object.")
  const unknown = Object.keys(given).filter((key) => !options.includes(key))
  if (unknown.length > 0) throw invalid(`has no option ${unknown.join(", ")}. Its options are ${options.join(", ")}.`)
  const { label = "", ...rest } = given
  return { prompt, label: typeof label === "string" && label.trim() === "" ? promptLabel(prompt) : label, options: rest }
}
