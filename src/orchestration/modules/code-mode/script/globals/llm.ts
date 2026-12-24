import { promptCall } from "./prompt-call.js"
import { nestedCall, type RunContext } from "./run-context.js"

const OPTIONS = ["system", "schema", "label"]

/** `await llm(prompt, options?)`: makes one model call that runs no tools, and waits for its answer. */
export const llm = (run: RunContext) => nestedCall(run, { name: "llm", scriptFunction: true }, (args) => {
  const { prompt, label, options } = promptCall("llm", OPTIONS, args)
  return { ...options, label, prompt }
}, run.loggedLines)
