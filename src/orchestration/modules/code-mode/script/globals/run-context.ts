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
  readonly admit: CallAdmission
  /** Runs one admitted call. It fails with what the script sees. */
  readonly call: (name: string, input: Json) => Effect.Effect<unknown, HostFailure>
  readonly storage: ReturnType<typeof makeScriptStorage>
  readonly writeText: (item: string) => void
  readonly writeLog: (line: string) => void
}

/** Takes the arguments of one call as the input that `decode` returns, and spends one call of the run's budget.
 *  A call with no argument has an empty object. Throws the `HostFailure` that the script sees. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the arguments that model-written Code Mode code passes to a call
type CallAdmission = <Input>(name: string, args: ReadonlyArray<unknown>, decode: (data: Json) => Input) => Input

/** The call budget of one run, which every tool call and catalog search shares. */
export function callAdmission(maxToolCalls: number): CallAdmission {
  let calls = 0
  return (name, args, decode) => {
    if (args.length > 1) throw Host.fail("InvalidToolInput", `Tool '${name}' expects at most one input object.`)
    const data = toJson(args[0])
    const input = decode(data === undefined ? {} : data)
    if (calls >= maxToolCalls) throw Host.fail("ToolCallLimitExceeded", `Execution exceeded its tool-call limit of ${maxToolCalls}.`)
    calls += 1
    return input
  }
}
