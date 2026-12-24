import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { isRecord } from "../../../../../infra/guards/record.js"
import { truncateUtf8Prefix } from "../../../../../infra/substrate/output/text/truncate-output.js"
import { toJson } from "../tool-argument.js"
import { nestedCall, type RunContext } from "./run-context.js"

// The strict options are adapted from opencode `packages/core/src/codemode/agents.ts` at
// 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md).
const OPTIONS = ["persona", "label", "schema", "cwd", "max_llm_calls"]
/** The most of a prompt's first line that names a subagent without a label. */
const LABEL_BYTES = 80

const isOptions = (value: Json): value is { readonly [key: string]: Json } => isRecord(value)

const invalid = (problem: string) => Host.fail("InvalidToolInput", `agent(prompt, options?) ${problem}`)

/** `await agent(prompt, options?)`: starts a subagent and waits for its result. The subagents module registers the
 *  function that runs the call. The input takes the field names of the subagent tool, which the call's records name,
 *  so its card reads as the card of a direct dispatch. */
export const agent = (run: RunContext) => nestedCall(run, { name: "agent", scriptFunction: true, uncounted: true }, (args) => {
  const [prompt, options = {}] = args.map((arg) => toJson(arg))
  if (args.length > 2 || typeof prompt !== "string" || prompt.trim() === "") throw invalid("needs a prompt string that is not empty, and takes one options object.")
  if (!isOptions(options)) throw invalid("takes its options as one object.")
  const unknown = Object.keys(options).filter((key) => !OPTIONS.includes(key))
  if (unknown.length > 0) throw invalid(`has no option ${unknown.join(", ")}. Its options are ${OPTIONS.join(", ")}.`)
  const { label = truncateUtf8Prefix(prompt.trim().split("\n", 1).join(""), LABEL_BYTES), persona = "general", ...rest } = options
  return { ...rest, persona, description: label, prompt }
}, run.loggedLines)
