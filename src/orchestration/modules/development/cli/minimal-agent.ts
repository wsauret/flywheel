import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import type { ReasoningEffort } from "../../../../infra/providers/llm/models/models.js"
import { REASONING_EFFORTS } from "../../../../infra/providers/llm/models/reasoning-effort.js"
import type { CliVerb } from "../../../module-contract/cli-contribution.js"
import { isOneOf } from "../../../../infra/guards/is-one-of.js"

const SYNTAX = "minimal-agent --project <dir> (--message <text> | --message-file <file>) --model <id> --session-dir <dir> [--effort <level>] [--no-agents-md] [--max-cost-usd <n>]"
const USAGE = `Usage: flywheel dev ${SYNTAX}\n--effort is one of ${REASONING_EFFORTS.join(", ")} (default high).`

const isEffort = (value: string): value is ReasoningEffort => isOneOf(REASONING_EFFORTS, value)

/** `flywheel dev minimal-agent`: one headless run of the minimal agent, the lean baseline that benchmarks compare
 *  Flywheel against. The auth profile is the one `FLYWHEEL_AUTH_PROFILE` selects, else the project's own binding.
 *  Prints the final reply on stdout, or why the run stopped on stderr with exit code 1. */
export const minimalAgentVerb: CliVerb = {
  syntax: SYNTAX,
  description: "Run the minimal agent once, headless, and write transcript.json and result.json to the session directory",
  answersHelp: true,
  run: async (args, context) => {
    if (args.some((arg) => arg === "--help" || arg === "-h")) {
      console.log(USAGE)
      return
    }
    const { values } = parseArgs({ args: [...args], options: {
      project: { type: "string" }, message: { type: "string" }, "message-file": { type: "string" }, model: { type: "string" },
      effort: { type: "string" }, "session-dir": { type: "string" }, "no-agents-md": { type: "boolean" }, "max-cost-usd": { type: "string" },
    } })
    const effort = values.effort ?? "high"
    const maxCostUsd = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"])
    const messageSources = [values.message, values["message-file"]].filter((source) => source !== undefined)
    if (values.project === undefined || values.model === undefined || values["session-dir"] === undefined || messageSources.length !== 1 || !isEffort(effort) || (maxCostUsd !== undefined && !(maxCostUsd > 0))) {
      console.error(USAGE)
      process.exitCode = 2
      return
    }
    const message = values.message ?? readFileSync(values["message-file"] ?? "", "utf8")
    // The runtime composition reads the installed module catalog when it loads, and this file loads while the
    // catalog itself is being installed, so the run's code loads only when a run starts.
    const { runHeadless } = await import("../minimal-agent/headless.js")
    const { exitCode, text } = await runHeadless({
      project: values.project,
      message,
      model: values.model,
      effort,
      sessionDirectory: values["session-dir"],
      projectInstructions: values["no-agents-md"] !== true,
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    }, context.directories, context.launcher.scope)
    if (text !== "") (exitCode === 0 ? console.log : console.error)(text)
    process.exitCode = exitCode
  },
}
