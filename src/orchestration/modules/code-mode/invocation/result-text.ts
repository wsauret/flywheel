import type { ToolResult } from "../../../agent-runtime/tools/types.js"
import { diagnosticText, sectionsText, type CodeModeSections } from "../result-format.js"
import { failedCall, ranCalls, type ExecuteCall } from "../script/script-calls.js"
import type { GuestMessage } from "./invocation-protocol.js"

export type Ended =
  | ({ readonly kind: "result" } & Omit<Extract<GuestMessage, { type: "result" }>, "type">)
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string }
  | { readonly kind: "interrupted"; readonly message: string }

/** How an invocation ended, with the names of the nested calls that still ran
 *  and the state of every call that the script made, at that moment. */
export interface Ending {
  readonly ended: Ended
  readonly running: ReadonlyArray<string>
  /** The work that goes on without the program and reports by itself, such as a subagent. */
  readonly outliving: ReadonlyArray<string>
  readonly calls: ReadonlyArray<ExecuteCall>
}

const CHARS_PER_TOKEN = 4

/** The start and the end of `text` within `maxChars`, around a mark that
 *  counts what it left out, or `text` itself when it fits. */
function cutMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  // A cut never splits a surrogate pair.
  let headEnd = Math.floor(maxChars / 2)
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1] ?? "")) headEnd--
  let tailStart = text.length - (maxChars - Math.floor(maxChars / 2))
  if (/[\uDC00-\uDFFF]/.test(text[tailStart] ?? "")) tailStart++
  return `${text.slice(0, headEnd)}…${Math.ceil((tailStart - headEnd) / CHARS_PER_TOKEN)} tokens truncated…${text.slice(tailStart)}`
}

/** The model text of one ending. A failed program keeps the effects of the
 *  calls it completed, so the text lists the latest of them, and the call that
 *  failed it, before the model decides what to run again. It names every call
 *  still running, whose request may already have reached its server
 *  (ARCH-TOOLS-050), and the work that outlives the program. The program's selected output, its output items and logs,
 *  stays within its output budget, and the diagnostics (the error, the
 *  warnings, the notes, and those calls) within their own bound, so a small
 *  budget never hides them. While both fit, the text reads output, error,
 *  warnings, logs, calls; otherwise the cut output comes first under the
 *  truncation header, and the whole text is the payload that the tool-output
 *  boundary saves and names. A script that did not start has no ending. */
export function resultText(sections: CodeModeSections, ending: Ending | undefined, outcome: ToolResult["outcome"], budget: { readonly outputTokens: number; readonly diagnosticTokens: number }): Pick<ToolResult, "fullContent"> & { readonly text: string } {
  const failed = ending?.ended.kind === "result" && ending.ended.toolFailure === true
  const cut = ending?.ended.kind === "interrupted" || ending?.ended.kind === "timeout"
  const calls = ending === undefined || outcome === "ok" ? [] : [...failed ? failedCall(ending.calls) : [], ...ranCalls(ending.calls, cut ? "cut" : "failed")]
  const outliving = ending?.outliving.length ? `Still running after the program ended: ${ending.outliving.join(", ")}. Each one reports by itself in a notice when it ends, so do not start it again.` : undefined
  const running = ending?.running.length ? `Calls still running when the program ended, whose effects may have completed: ${ending.running.join(", ")}. Check their effects before you run them again.` : undefined
  const withCalls = (text: string): string => {
    const reported = [text, calls.join("\n").trim()].filter((part) => part !== "").join("\n\n")
    return [reported, running, outliving].filter((part) => part !== undefined && part !== "").join("\n")
  }
  const whole = withCalls(sectionsText(sections))
  const selected = [sections.output, sections.logs].filter((part) => part !== undefined).join("\n\n")
  const diagnostics = withCalls(diagnosticText(sections))
  const outputChars = budget.outputTokens * CHARS_PER_TOKEN
  const diagnosticChars = budget.diagnosticTokens * CHARS_PER_TOKEN
  if (selected.length <= outputChars && diagnostics.length <= diagnosticChars) return { text: whole }
  const kept = [cutMiddle(selected, outputChars), cutMiddle(diagnostics, diagnosticChars)].filter((part) => part !== "").join("\n\n")
  return {
    text: `Warning: truncated output (original token count: ${Math.ceil(whole.length / CHARS_PER_TOKEN)})\nTotal output lines: ${whole.split("\n").length}\n\n${kept}`,
    fullContent: whole,
  }
}
