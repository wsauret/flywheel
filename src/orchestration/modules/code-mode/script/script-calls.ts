// Copied from opencode packages/core/src/codemode/tool.ts:1541-1572 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e
// (MIT, THIRD-PARTY-NOTICES.md). The exact slice is in the tests. Edits: the import, the `ExecuteCall` type, and the two
// exports; the failed call is destructured, because the compiler cannot prove an index; a command that a planned
// replacement moved is listed with that state; a script that was cut and did not fail has a heading of its own; each
// input arrives as the bounded, redacted JSON of `callInput`; and `head` of the same repository's packages/util/src/text-boundary.ts is a local function.
import { redactDeep } from "../../../../infra/redact-secrets.js"

/** One call of a script, by what the script got for it. A command that ran and exited nonzero is `completed`, and a
 *  call that failed or was refused is an `error`. */
export interface ExecuteCall {
  /** The name that the script used, until the dispatcher resolves it to a tool. */
  tool: string
  /** The start of the call's input as JSON (`callInput`). */
  readonly input: string
  status: "running" | "completed" | "moved" | "error" | "interrupted"
}

/** The first `limit` code units of `text`, without a high surrogate whose pair the limit cut off. */
function head(text: string, limit: number) {
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)
}

const FAILED_INPUT_CHARS = 300

/** What the lines below need of a call's input, so a script that runs long never keeps whole inputs. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes to a tool, which the nested tool dispatch decodes
export function callInput(input: unknown): string {
  const json = JSON.stringify(redactDeep(input ?? {}))
  // The cut stays longer than each limit, so its line still ends with an ellipsis. A slice shares the memory of the
  // whole text, and the copy releases it.
  return json.length > FAILED_INPUT_CHARS + 2 ? Buffer.from(head(json, FAILED_INPUT_CHARS + 2)).toString() : json
}

// Which call failed, only when one of several calls failed: the row is then the one that stopped the script, and a
// single call needs no pointing out.
export function failedCall(calls: ReadonlyArray<ExecuteCall>) {
  const [failed, ...others] = calls.filter((call) => call.status === "error")
  if (failed === undefined || others.length > 0 || calls.length < 2) return []
  return ["", `Failed call: ${callLine(failed, FAILED_INPUT_CHARS)}`]
}

const RAN_CALLS_SHOWN = 10

// What already ran, whatever stopped the script, since a failed script's earlier calls aren't undone and rerunning it
// would repeat them. The latest calls are closest to the failure, so those are the ones listed.
export function ranCalls(calls: ReadonlyArray<ExecuteCall>, ended: "failed" | "cut") {
  const ran = calls.filter((call) => call.status === "completed" || call.status === "moved" || call.status === "interrupted")
  if (ran.length === 0) return []
  return [
    "",
    ended === "cut" ? "Tool calls that already ran; they are not undone:" : "Tool calls that already ran; a failed script doesn't undo them:",
    ...(ran.length > RAN_CALLS_SHOWN ? [`- … ${ran.length - RAN_CALLS_SHOWN} earlier calls`] : []),
    ...ran
      .slice(-RAN_CALLS_SHOWN)
      .map(
        (call) =>
          `- ${callLine(call, 150)}${call.status === "interrupted" ? " (interrupted; it may have partly run)" : ""}${call.status === "moved" ? " (moved to the background)" : ""}`,
      ),
  ]
}

function callLine(call: ExecuteCall, limit: number) {
  const { input } = call
  return `${call.tool}(${input.length > limit ? `${head(input, limit)}…` : input})`
}
