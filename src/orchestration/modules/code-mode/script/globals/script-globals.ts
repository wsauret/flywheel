import { agent } from "./agent.js"
import { bunFile, bunWrite } from "./bun-file.js"
import { bunGlob } from "./bun-glob.js"
import { CONSOLE_LINE, consoleLine } from "./console-line.js"
import { fetch } from "./fetch.js"
import { llm } from "./llm.js"
import { pathModule } from "./path.js"
import type { RunContext } from "./run-context.js"
import { searchCatalog } from "./search-catalog.js"
import { load, store } from "./storage.js"
import { text } from "./text.js"
import { tools } from "./tools.js"

/** The key of the path module among the globals. It is no identifier, so a script reaches the module only through an
 *  import, and can declare a variable named `path`. */
const PATH_KEY = "node:path"

/** The global that each module name stands for. */
export const MODULES = { bun: "Bun", path: PATH_KEY }

/** Every global that Flywheel adds to the language, for one run. All agents' scripts get this same set. A script that
 *  declares one of the string names at its top level does not start. */
export const scriptGlobals = (run: RunContext) => ({
  tools: tools(run),
  agent: agent(run),
  llm: llm(run),
  Bun: { file: bunFile(run), write: bunWrite(run), Glob: bunGlob(run) },
  fetch: fetch(run),
  searchCatalog: searchCatalog(run),
  store: store(run),
  load: load(run),
  text: text(run),
  [PATH_KEY]: pathModule(run),
  [CONSOLE_LINE]: consoleLine(run),
})

/** The names among the globals that a script can write in its source. */
export const globalNames = (globals: ReturnType<typeof scriptGlobals>): string[] => Object.keys(globals).filter((name) => name !== PATH_KEY)
