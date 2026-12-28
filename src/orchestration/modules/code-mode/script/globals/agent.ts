import { promptCall } from "./prompt-call.js"
import { nestedCall, type RunContext } from "./run-context.js"

const OPTIONS = ["persona", "label", "schema", "user_messages", "cwd", "max_llm_calls", "needs_this_computer"]

/** `await agent(prompt, options?)`: starts a subagent and waits for its result. The subagents module registers the
 *  function that runs the call. The input takes the field names of the subagent tool, which the call's records name,
 *  so its card reads as the card of a direct dispatch. */
export const agent = (run: RunContext) => nestedCall(run, { name: "agent", scriptFunction: true, uncounted: true }, (args) => {
  const { prompt, label, options: { persona = "general", ...rest } } = promptCall("agent", OPTIONS, args)
  return { ...rest, persona, description: label, prompt }
}, run.loggedLines)
