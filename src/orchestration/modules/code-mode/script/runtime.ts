import { Cause, Effect } from "effect"
import { Host, HostFailure, Runtime } from "psychoscript/effect"
import type { SnapshotError } from "psychoscript/effect"
import type { CodeModeToolDescriptor } from "../descriptors.js"
import type { ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import type { CodeModeResult } from "../result-format.js"
import { scriptGlobals } from "./globals/script-globals.js"
import { toolTree } from "./globals/tools.js"
import { makeScriptStorage, MAX_STORE_TOTAL_CHARS, VARIABLES_PREFIX } from "./storage.js"
import { toJson } from "./tool-argument.js"
import { prepareToolCatalog, type ToolCatalog } from "./tool-catalog.js"
import { runWithVariables } from "./variables.js"

// The Flywheel layer over psychoscript: the globals of `globals/`, the
// failure kinds a script sees, and console and `text()` retention. The
// interpreter owns the language, its values, TypeScript input, console
// formatting, and error text.

/** The console lines that a run keeps, with the drop marker last once a line was dropped. */
interface RetainedConsole {
  readonly logs?: ReadonlyArray<string>
  readonly truncated?: true
}

/** The retained console lines or `text()` items of one run, as the stream sees them after each one. */
export interface RetainedView {
  /** Entries kept so far, not counting the drop marker. */
  readonly retainedLineCount: number
  /** What the run kept, with the drop marker last once an entry was dropped. */
  readonly entries: () => ReadonlyArray<string>
}

export interface ScriptRuntimeOptions {
  readonly descriptors: readonly CodeModeToolDescriptor[]
  /** Runs one call. A `HostFailure` reaches the script with its
   *  own kind and message; any other failure or defect reaches it as a
   *  ToolFailure with no detail, so no host text leaks into the program. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes to a tool, which the nested tool dispatch decodes
  readonly call: (name: string, input: unknown) => Effect.Effect<unknown, unknown>
  /** UTF-8 bytes of whole console lines kept for the result, one byte per line included. */
  readonly maxLogBytes: number
  /** UTF-8 bytes of whole `text()` items kept for the result, one byte per item included. */
  readonly maxTextBytes: number
  /** Sees every console line as the program writes it, also a dropped one, after the view counts it. */
  readonly onLog?: (line: string, view: RetainedView) => void
  /** Sees every `text()` item as the program writes it, also a dropped one, after the view counts it. */
  readonly onText?: (text: string, view: RetainedView) => void
}

/** Runs programs over one prepared tool surface. Each run starts from fresh
 *  globals, budgets, and console, and sees the state of another run only
 *  through its snapshot. */
export interface ScriptRuntime {
  /** Runs one program against the supplied snapshot, which holds the store() values and the saved variables. A
   *  program that returned or threw returns its private changes; one that did not start changes nothing. A program
   *  failure is a result. `onStart` hears that the program passed every check that can refuse it. The Effect fails on
   *  an interruption, and when the engine cannot load or save the variables. */
  readonly execute: (source: string, snapshot?: ToolStateSnapshot, onStart?: () => void) => Effect.Effect<CodeModeResult, SnapshotError | Runtime.SuspendError>
}

/** The diagnostic for a name that resolves to no tool. It names no other
 *  tool, so a mistyped path never lists the catalog into the program. The
 *  advice for a tool that exists only as a direct call is in the message,
 *  because a script that catches the error reads nothing else. */
export const unknownTool = (name: string): HostFailure =>
  Host.fail("UnknownTool", `Unknown tool '${name}'. A script cannot call it. If it is in your own tool list, call it directly, outside the script.`, ["Use searchCatalog to find the tools that a script can call."])

/** A tool call that the host refused, with the message the script sees. */
export const toolFailure = (message: string): HostFailure => Host.fail("ToolFailure", message)

/** A whole-entry prefix of what a run writes, within a byte budget. */
class RetainedPrefix {
  readonly #maxBytes: number
  /** What a dropped entry is, such as "console lines", for the drop marker. */
  readonly #noun: string
  readonly #lines: string[] = []
  #retainedBytes = 0
  #droppedLines = 0
  readonly view: RetainedView

  constructor(maxBytes: number, noun: string) {
    this.#maxBytes = maxBytes
    this.#noun = noun
    const lines = this.#lines
    this.view = Object.freeze({
      get retainedLineCount() { return lines.length },
      entries: () => this.entries(),
    })
  }

  append(line: string): void {
    if (this.#droppedLines > 0) {
      this.#droppedLines += 1
      return
    }
    // One byte per line bounds empty lines. The first overflow closes the prefix.
    const bytes = Buffer.byteLength(line, "utf8") + 1
    if (this.#retainedBytes + bytes > this.#maxBytes) {
      this.#droppedLines += 1
      return
    }
    this.#retainedBytes += bytes
    this.#lines.push(line)
  }

  get truncated(): boolean {
    return this.#droppedLines > 0
  }

  entries(): string[] {
    return this.#droppedLines > 0
      ? [...this.#lines, `[${this.#droppedLines} more ${this.#noun} dropped after the ${this.#maxBytes}-byte retention budget]`]
      : [...this.#lines]
  }
}

function retainedConsole(logs: RetainedPrefix): RetainedConsole {
  if (logs.truncated) return { logs: logs.entries(), truncated: true }
  const lines = logs.entries()
  return lines.length > 0 ? { logs: lines } : {}
}

const hostFailure = (cause: Cause.Cause<unknown>): HostFailure => {
  const error = Cause.squash(cause)
  return error instanceof HostFailure ? error : toolFailure("Tool execution failed")
}

export function makeScriptRuntime(options: ScriptRuntimeOptions): ScriptRuntime {
  const tools = toolTree(options.descriptors)
  let prepared: ToolCatalog | undefined
  const catalog = () => {
    prepared ??= prepareToolCatalog(options.descriptors)
    return prepared
  }

  return {
    execute: (source, given, onStart) => Effect.gen(function* () {
      const snapshot = given ?? []
      const logs = new RetainedPrefix(options.maxLogBytes, "console lines")
      const texts = new RetainedPrefix(options.maxTextBytes, "text() items")
      const isVariable = ([key]: ToolStateSnapshot[number]) => key.startsWith(VARIABLES_PREFIX)
      const storage = makeScriptStorage(snapshot.filter((entry) => !isVariable(entry)))
      const globals = scriptGlobals({
        tools, catalog, storage,
        call: (name, input) => options.call(name, input).pipe(Effect.catchCause((cause) => Effect.fail(hostFailure(cause)))),
        writeText: (item) => {
          texts.append(item)
          options.onText?.(item, texts.view)
        },
        writeLog: (line) => {
          logs.append(line)
          options.onLog?.(line, logs.view)
        },
      })
      const runtime = Runtime.make({
        typescript: true,
        // Each global decides what a function in its arguments means, so a function crosses as a marker.
        translate: { functions: "mark", promises: "await", arrayBuffers: "preserve" },
        globals: () => globals,
      })
      const { result, saved } = yield* runWithVariables(runtime, source, new Map(snapshot.filter(isVariable)), () => MAX_STORE_TOTAL_CHARS - storage.size(), onStart && { hostNames: Object.keys(globals), onStart })
      const writes = [...storage.writes(), ...saved?.changes ?? []]
      // The patched console holds no line, so the engine result carries no logs; the retention view supplies them.
      const output = {
        ...(texts.view.retainedLineCount > 0 || texts.truncated ? { texts: texts.entries() } : {}),
        ...retainedConsole(logs),
        ...(saved?.notes.length ? { notes: saved.notes } : {}),
        ...(writes.length ? { writes } : {}),
        ...(saved ? { variables: saved.record } : {}),
      }
      if (!result.ok) return { ok: false, error: result.error, ...output }
      return { ok: true, value: toJson(result.value) ?? null, ...output, ...(result.warnings === undefined ? {} : { warnings: result.warnings }) }
    }),
  }
}
