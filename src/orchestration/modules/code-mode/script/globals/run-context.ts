import type { Effect } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import type { makeScriptStorage } from "../storage.js"
import { toJson } from "../tool-argument.js"
import type { ToolCatalog } from "../tool-catalog.js"
import type { ToolTree } from "./tools.js"

/** One call that the program made. */
export interface ScriptCall {
  /** Names the call for as long as the script runs, also after it was suspended. */
  readonly key: string
  readonly name: string
  readonly input: Json
  /** The console lines that the run kept before the program made the call. */
  readonly line: number
}

/** The two halves of a call. A script that is suspended between them waits again when it continues, so `start` runs
 *  once for each call. */
export interface ScriptCalls {
  readonly start: (call: ScriptCall) => void
  /** The answer of a started call. It fails with what the script sees. */
  readonly wait: (key: string, name: string) => Effect.Effect<unknown, unknown>
}

/** What the globals of one run share. */
export interface RunContext {
  readonly tools: ToolTree
  /** The search index over the same tools, prepared on first use. */
  readonly catalog: () => ToolCatalog
  readonly calls: ScriptCalls
  /** The console lines that the run kept so far. */
  readonly loggedLines: () => number
  readonly storage: ReturnType<typeof makeScriptStorage>
  readonly writeText: (item: string) => void
  readonly writeLog: (line: string) => void
}

/** Takes the arguments of one call as the input that `decode` returns. Throws the `HostFailure` that the script sees. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the arguments that model-written Code Mode code passes to a call
type CallArguments = <Input>(name: string, args: ReadonlyArray<unknown>, decode: (data: Json) => Input) => Input

/** Reads the arguments of one call, where no argument is an empty object. */
export const callArgument: CallArguments = (name, args, decode) => {
  if (args.length > 1) throw Host.fail("InvalidToolInput", `Tool '${name}' expects at most one input object.`)
  const data = toJson(args[0])
  return decode(data === undefined ? {} : data)
}
