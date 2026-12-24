import { agent } from "./agent.js"
import { CONSOLE_LINE, consoleLine } from "./console-line.js"
import { llm } from "./llm.js"
import type { RunContext } from "./run-context.js"
import { searchCatalog } from "./search-catalog.js"
import { load, store } from "./storage.js"
import { text } from "./text.js"
import { tools } from "./tools.js"

/** Every global that Flywheel adds to the language, for one run. All agents' scripts get this same set. A script that
 *  declares one of the string names at its top level does not start. */
export const scriptGlobals = (run: RunContext) => ({
  tools: tools(run),
  agent: agent(run),
  llm: llm(run),
  searchCatalog: searchCatalog(run),
  store: store(run),
  load: load(run),
  text: text(run),
  [CONSOLE_LINE]: consoleLine(run),
})
