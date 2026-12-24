import { Effect } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import type { WireCallData } from "../../invocation/invocation-protocol.js"
import type { makeScriptStorage } from "../storage.js"
import { toJson } from "../tool-argument.js"
import type { ToolCatalog } from "../tool-catalog.js"
import type { ToolTree } from "./tools.js"

/** What a call asks of the nested tool dispatch. */
export interface CallRequest {
  readonly name: string
  readonly input: Json
  /** What crosses beside the recorded input (ARCH-TOOLS-085). Its buffer moves to the host, so it is never the memory of
   *  an argument, which a suspension saves. */
  readonly data?: WireCallData
  /** Set when `name` is a function that only scripts call, not a tool. */
  readonly scriptFunction?: true
  /** Set for a call that the limit on nested calls leaves out, because its own owner bounds it (ARCH-TOOLS-082). */
  readonly uncounted?: true
  /** Set for a call inside another host function, during which the interpreter cannot suspend the script. */
  readonly blocking?: true
}

/** One call that the program made. */
export interface ScriptCall extends CallRequest {
  /** Names the call for as long as the script runs, also after it was suspended. */
  readonly key: string
  /** The console lines that the run kept before the program made the call. */
  readonly line: number
}

/** What a call gives the program: its value, and what crosses beside the recorded result. */
export interface CallAnswer {
  readonly value: unknown
  readonly data?: WireCallData
}

/** A failed call whose error has fields of its own, such as the `code` of a file error. The program can read them,
 *  which the interpreter does not allow for a `HostFailure`. */
export class CallError extends Error {
  constructor(message: string, fields: { readonly [field: string]: string | number }) {
    super(message)
    Object.assign(this, fields)
  }
}

/** The two halves of a call. A script that is suspended between them waits again when it continues, so `start` runs
 *  once for each call. */
export interface ScriptCalls {
  readonly start: (call: ScriptCall) => void
  /** The answer of a started call. It fails with what the script sees. */
  readonly wait: (key: string, name: string) => Effect.Effect<CallAnswer, unknown>
  /** Reads the next part of the reply that the call `key` streams, under a key of its own. No data means the end. */
  readonly pull: (key: string, part: string, whole: boolean) => Effect.Effect<CallAnswer, unknown>
  /** Ends a call whose reply, or whose rest of a streamed reply, the program does not need. */
  readonly cancel: (key: string, aborted: boolean) => void
}

/** What the globals of one run share. */
export interface RunContext {
  /** The directory that relative paths start from. */
  readonly cwd: string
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
export const nestedCall = (run: RunContext, call: Pick<CallRequest, "name" | "scriptFunction" | "uncounted">, input: (args: ReadonlyArray<unknown>) => Json, line: () => number) =>
  Host.durableFn({
    start: (args, { key }) => Effect.try({
      try: () => {
        run.calls.start({ ...call, key, input: input(args), line: line() })
        return null
      },
      catch: (error) => error,
    }),
    wait: (_data, { key }) => Effect.map(run.calls.wait(key, call.name), ({ value }) => value),
    // The host's nested batch owns the call and ends it with the script.
    cancel: () => Effect.void,
  })

/** Makes one call and waits for its answer inside another host function. The script keeps its Worker during it, because
 *  the interpreter cannot suspend a script around such a function. */
export const ask = (run: RunContext, key: string, request: CallRequest): Effect.Effect<CallAnswer, unknown> => Effect.suspend(() => {
  run.calls.start({ ...request, blocking: true, key, line: run.loggedLines() })
  return run.calls.wait(key, request.name)
})

/** Reads the arguments of one call, where no argument is an empty object. */
export const callArgument: CallArguments = (name, args, decode) => {
  if (args.length > 1) throw Host.fail("InvalidToolInput", `Tool '${name}' expects at most one input object.`)
  const data = toJson(args[0])
  return decode(data === undefined ? {} : data)
}
