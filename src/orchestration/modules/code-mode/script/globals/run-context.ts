import type { Effect } from "effect"
import { Host } from "psychoscript/effect"
import type { HostFailure, Json } from "psychoscript/effect"
import type { makeScriptStorage } from "../storage.js"
import { toJson } from "../tool-argument.js"
import type { ToolCatalog } from "../tool-catalog.js"
import type { ToolTree } from "./tools.js"

/** What the globals of one run share. */
export interface RunContext {
  readonly tools: ToolTree
  /** The search index over the same tools, prepared on first use. */
  readonly catalog: () => ToolCatalog
  /** Runs one call. It fails with what the script sees. */
  readonly call: (name: string, input: Json) => Effect.Effect<unknown, HostFailure>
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
