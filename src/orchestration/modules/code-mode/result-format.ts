// Adapted from opencode `packages/core/src/codemode/tool.ts` (MIT); credited in THIRD-PARTY-NOTICES.md.
import type { Diagnostic } from "psychoscript/effect"
import type { ToolStateChanges } from "../../../infra/substrate/session-content-schema.js"
import { redactSecrets } from "../../../infra/redact-secrets.js"
import type { VariablesRecord } from "./invocation/invocation-protocol.js"

/** The end of one Code Mode program: its value or the diagnostic it failed
 *  with, the `text()` items it wrote, and the console lines that the
 *  retention budgets kept. */
export type CodeModeResult = {
  readonly texts?: ReadonlyArray<string>
  readonly logs?: ReadonlyArray<string>
  readonly truncated?: boolean
  /** Which variables a later script cannot use, and why. */
  readonly notes?: ReadonlyArray<string>
  /** Private changes, never a result section. */
  readonly writes?: ToolStateChanges
  readonly variables?: VariablesRecord
} & (
  | { readonly ok: true; readonly value: unknown; readonly warnings?: ReadonlyArray<Diagnostic> }
  | { readonly ok: false; readonly error: Diagnostic }
)

/** The redacted model text of one result, by section, each present only when
 *  it is not empty. `output` and `logs` are what the program selected, which
 *  its output budget bounds; `failure`, `warnings` and `notes` are diagnostics,
 *  which the host keeps whole beside the budgeted output. */
export interface CodeModeSections {
  /** The `text()` items and the returned value. */
  readonly output?: string
  /** The failure diagnostic, without its `Script error:` heading. */
  readonly failure?: string
  /** The `Warnings:` block. */
  readonly warnings?: string
  /** What happened to the saved variables. */
  readonly notes?: string
  /** The `Logs:` block. */
  readonly logs?: string
}

/** The text of one `text()` item: a string as is, any other value as compact JSON. */
export function valueText(value: unknown): string {
  if (typeof value === "string") return value
  return JSON.stringify(value) ?? String(value)
}

/** The output items of a result: the `text()` items, then the returned
 *  value. A returned string stays as is, and another value is indented JSON.
 *  The interpreter returns `null` for a program that returned nothing, so a
 *  program that wrote `text()` has no `null` value item; one that wrote
 *  nothing shows its value, also `null`. With more than one item, each starts
 *  with a `==> text N/M <==` line, so the model can tell them apart. */
function outputItems(result: CodeModeResult): string[] {
  const texts = result.texts ?? []
  const value = result.ok && ((result.value !== null && result.value !== undefined) || texts.length === 0)
    ? [typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2) ?? String(result.value)]
    : []
  const items = [...texts, ...value]
  return items.length > 1 ? items.map((text, index) => `==> text ${index + 1}/${items.length} <==\n${text}`) : items
}

/** The sections of every Code Mode result: the guest's interpreter results
 *  and the host's synthesized timeout and runtime failures. The type import
 *  keeps the interpreter out of the host's module graph. */
export function codeModeSections(result: CodeModeResult): CodeModeSections {
  const items = outputItems(result)
  const failure = result.ok
    ? undefined
    : [result.error.message, ...(result.error.suggestions ?? []).filter((hint) => !result.error.message.includes(hint))]
      .join("\n")
      .trim()
  const warnings = result.ok && result.warnings && result.warnings.length > 0
    ? `Warnings:\n${result.warnings.map((item) => `- [${item.kind}] ${item.message}`).join("\n")}`
    : undefined
  // A cut console line can end in part of a credential, so the retained lines redact as a prefix first.
  const logs = result.logs && result.logs.length > 0
    ? `Logs:\n${redactSecrets(result.logs.join("\n"), { completeness: result.truncated ? "prefix" : "complete" })}`
    : undefined
  const output = items.join("\n")
  return {
    ...output === "" ? {} : { output: redactSecrets(output) },
    ...failure === undefined || failure === "" ? {} : { failure: redactSecrets(failure) },
    ...warnings === undefined ? {} : { warnings: redactSecrets(warnings) },
    ...result.notes === undefined ? {} : { notes: redactSecrets(result.notes.join("\n")) },
    ...logs === undefined ? {} : { logs: redactSecrets(logs) },
  }
}

/** The diagnostic text of the sections: a failure after output is headed `Script error:`, then the warnings and notes. */
export function diagnosticText({ output, failure, warnings, notes }: CodeModeSections): string {
  const error = failure !== undefined && output !== undefined ? `Script error:\n${failure}` : failure
  return [error, warnings, notes].filter((part) => part !== undefined).join("\n\n")
}

/** The whole model text of the sections, in their reading order: output, error, warnings, notes, logs. */
export function sectionsText(sections: CodeModeSections): string {
  const diagnostics = diagnosticText(sections)
  return [sections.output, diagnostics === "" ? undefined : diagnostics, sections.logs].filter((part) => part !== undefined).join("\n\n")
}
