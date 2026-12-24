import { Effect } from "effect"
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
  /** Set when `name` is a function that only scripts call, not a tool. */
  readonly scriptFunction?: true
  /** Set for a call that the limit on nested calls leaves out, because its own owner bounds it (ARCH-TOOLS-082). */
  readonly uncounted?: true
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

/** A host function whose call the nested tool dispatch runs. The interpreter can suspend a script around it.
 *  The interpreter starts a call when the program next stops, at most one slice after the program made it. `line` gives
 *  the console line of the call then, so a function that is built where the program calls it gives the line of that
 *  moment, and one that is built before the program starts gives the newest line. */
export const nestedCall = (run: RunContext, call: Pick<ScriptCall, "name" | "scriptFunction" | "uncounted">, input: (args: ReadonlyArray<unknown>) => Json, line: () => number) =>
  Host.durableFn({
    start: (args, { key }) => Effect.try({
      try: () => {
        run.calls.start({ ...call, key, input: input(args), line: line() })
        return null
      },
      catch: (error) => error,
    }),
    wait: (_data, { key }) => run.calls.wait(key, call.name),
    // The host's nested batch owns the call and ends it with the script.
    cancel: () => Effect.void,
  })

/** Reads the arguments of one call, where no argument is an empty object. */
export const callArgument: CallArguments = (name, args, decode) => {
  if (args.length > 1) throw Host.fail("InvalidToolInput", `Tool '${name}' expects at most one input object.`)
  const data = toJson(args[0])
  return decode(data === undefined ? {} : data)
}
