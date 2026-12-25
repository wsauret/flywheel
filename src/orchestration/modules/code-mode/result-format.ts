// Adapted from opencode `packages/core/src/codemode/tool.ts` (MIT); credited in THIRD-PARTY-NOTICES.md.
import type { Diagnostic } from "psychoscript/effect"
import type { ToolStateChanges } from "../../../infra/substrate/session-content-schema.js"
import { redactSecrets } from "../../../infra/redact-secrets.js"
import { SCRIPT_ERROR_HEADING } from "../../../infra/substrate/output/tools/displays/code.js"
import type { VariablesRecord } from "./invocation/invocation-protocol.js"

/** What a program wrote: its `text()` items and its console lines, as far as
 *  the retention budgets kept them, each with its drop marker last. */
export interface RetainedOutput {
  readonly texts?: ReadonlyArray<string>
  readonly logs?: ReadonlyArray<string>
  /** Whether console lines were dropped. */
  readonly truncated?: boolean
}

/** The end of one Code Mode program: its value or the diagnostic it failed
 *  with. */
export type CodeModeResult = {
  /** Which variables a later script cannot use, and why. */
  readonly notes?: ReadonlyArray<string>
  /** Private changes, never a result section. */
  readonly writes?: ToolStateChanges
  readonly variables?: VariablesRecord
} & (
  | { readonly ok: true; readonly value: unknown; readonly warnings?: ReadonlyArray<Diagnostic> }
  | { readonly ok: false; readonly error: Diagnostic }
)

/** The parts of a result that the program's end decides, as unredacted text. */
export interface ProgramSections {
  /** The returned value, absent when the program failed or returned nothing. */
  readonly value?: string
  /** The failure diagnostic. Only a failed program has one, which can be empty. */
  readonly failure?: string
  readonly warnings?: string
  readonly notes?: string
}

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

/** What the end of a program gives to its result. A returned string stays as
 *  is, and another value is indented JSON. */
export function programSections(result: CodeModeResult): ProgramSections {
  const notes = result.notes === undefined ? {} : { notes: result.notes.join("\n") }
  if (!result.ok) {
    const { message, suggestions = [] } = result.error
    return { failure: [message, ...suggestions.filter((hint) => !message.includes(hint))].join("\n").trim(), ...notes }
  }
  const { value, warnings = [] } = result
  return {
    ...value === null || value === undefined ? {} : { value: typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value) },
    ...warnings.length === 0 ? {} : { warnings: `Warnings:\n${warnings.map((item) => `- [${item.kind}] ${item.message}`).join("\n")}` },
    ...notes,
  }
}

/** The output items of a result: the `text()` items, then the returned
 *  value. The interpreter returns `null` for a program that returned nothing,
 *  so a program that wrote `text()` has no `null` value item; one that wrote
 *  nothing shows its value, also `null`. With more than one item, each starts
 *  with a `==> text N/M <==` line, so the model can tell them apart. */
function outputItems({ value, failure }: ProgramSections, texts: ReadonlyArray<string>): ReadonlyArray<string> {
  const items = value !== undefined ? [...texts, value] : failure === undefined && texts.length === 0 ? ["null"] : texts
  return items.length > 1 ? items.map((text, index) => `==> text ${index + 1}/${items.length} <==\n${text}`) : items
}

/** The sections of every Code Mode result: how the program ended, also when
 *  the host ended it, and the output that the host kept. The type import keeps
 *  the interpreter out of the host's module graph. */
export function codeModeSections(program: ProgramSections, { texts = [], logs = [], truncated }: RetainedOutput): CodeModeSections {
  const { failure, warnings, notes } = program
  const output = outputItems(program, texts).join("\n")
  return {
    ...output === "" ? {} : { output: redactSecrets(output) },
    ...failure === undefined || failure === "" ? {} : { failure: redactSecrets(failure) },
    ...warnings === undefined ? {} : { warnings: redactSecrets(warnings) },
    ...notes === undefined ? {} : { notes: redactSecrets(notes) },
    // A cut console line can end in part of a credential, so the retained lines redact as a prefix first.
    ...logs.length === 0 ? {} : { logs: redactSecrets(`Logs:\n${redactSecrets(logs.join("\n"), { completeness: truncated ? "prefix" : "complete" })}`) },
  }
}

/** The diagnostic text of the sections: a failure after output is headed `Script error:`, then the warnings and notes. */
export function diagnosticText({ output, failure, warnings, notes }: CodeModeSections): string {
  const error = failure !== undefined && output !== undefined ? `${SCRIPT_ERROR_HEADING}${failure}` : failure
  return [error, warnings, notes].filter((part) => part !== undefined).join("\n\n")
}

/** The whole model text of the sections, in their reading order: output, error, warnings, notes, logs. */
export function sectionsText(sections: CodeModeSections): string {
  const diagnostics = diagnosticText(sections)
  return [sections.output, diagnostics === "" ? undefined : diagnostics, sections.logs].filter((part) => part !== undefined).join("\n\n")
}
