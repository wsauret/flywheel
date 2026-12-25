import { Cause, Effect, Schema } from "effect"
import { Host, HostFailure, Runtime, toBytes } from "psychoscript/effect"
import type { SnapshotError } from "psychoscript/effect"
import type { CodeNamespace } from "../../../module-contract/module-seams.js"
import type { CodeModeToolDescriptor } from "../descriptors.js"
import { ToolStateChangesSchema, type ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import type { CodeModeResult } from "../result-format.js"
import { CallError, type ScriptCalls } from "./globals/run-context.js"
import { globalNames, MODULES, scriptGlobals } from "./globals/script-globals.js"
import { toolTree } from "./globals/tools.js"
import { explain, type Parsed } from "./input-blocks.js"
import { GLOBAL_OBJECT } from "./session-records.js"
import { makeScriptStorage, MAX_STORE_TOTAL_CHARS, VARIABLES_PREFIX } from "./storage.js"
import { toJson } from "./tool-argument.js"
import { prepareToolCatalog, type ToolCatalog } from "./tool-catalog.js"
import { makeScriptVariables, VariablesStart } from "./variables.js"

// The Flywheel layer over psychoscript: the globals of `globals/`, the
// failure kinds a script sees, and console and `text()` retention. The
// interpreter owns the language, its values, TypeScript input, console
// formatting, and error text.

/** What one run keeps of its console lines or `text()` items, as the stream sees it after each one. The run counts them
 *  only: whoever takes the stream holds the entries. */
export interface RetainedView {
  /** Entries kept so far, not counting the drop marker. */
  readonly retainedLineCount: number
  /** Whether the run dropped an entry. It then drops every later one. */
  readonly truncated: boolean
  /** The line that stands for the dropped entries. */
  readonly marker: () => string
  /** The end of the dropped entries. */
  readonly droppedTail: () => string
}

/** Takes the state of the whole script and stops it here: `execute` then gives that state. It fails, and the script
 *  goes on, when the state takes more than `maxBytes` or cannot be saved, such as while a call runs that the interpreter
 *  cannot suspend. */
export type SuspendScript = (maxBytes: number) => Effect.Effect<unknown, Runtime.SuspendError>

/** A time in which the program can only wait on its calls. */
export interface ScriptWait {
  /** Settles when the program goes on, or stops. A callback of it runs before the program's next step, when the call
   *  that ended the wait is over and the next one has not started. */
  readonly settled: Promise<void>
}

export interface ScriptRuntimeOptions {
  readonly descriptors: readonly CodeModeToolDescriptor[]
  readonly namespaces?: readonly CodeNamespace[] | undefined
  /** Runs the calls. A `HostFailure` of a wait reaches the script with its
   *  own kind and message, and a `CallError` with its message and fields;
   *  any other failure or defect reaches it as a ToolFailure with no detail, so no host text leaks into the program. */
  readonly calls: ScriptCalls
  readonly onWait?: (wait: ScriptWait) => void
  /** Hears of each program before its first step, with what suspends it at any time, also while it computes. */
  readonly onRun?: (suspend: SuspendScript) => void
  /** UTF-8 bytes of whole console lines that a run keeps, one byte per line included. */
  readonly maxLogBytes: number
  /** UTF-8 bytes of whole `text()` items that a run keeps, one byte per item included. */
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
   *  failure is a result. A suspended program continues from its state, against the snapshot that it started with.
   *  The Effect fails on an interruption, and when the engine cannot load or save its state. */
  readonly execute: (program: ScriptProgram, options: ScriptRunOptions) => Effect.Effect<CodeModeResult | SuspendedScript, SnapshotError | Runtime.SuspendError>
}

interface ScriptRunOptions {
  /** The directory that relative paths start from. */
  readonly cwd: string
  readonly snapshot?: ToolStateSnapshot | undefined
  /** Hears that the program passed every check that can refuse it, or continues. */
  readonly onStart?: (() => void) | undefined
}

type InputBlocks = Extract<Parsed, { ok: true }>

/** A script as `execute` takes it: its source with its input blocks, or the state that `SuspendScript` took of it. */
export type ScriptProgram = { readonly source: string } & Partial<Pick<InputBlocks, "inputs" | "collision">> | { readonly state: Uint8Array }

interface SuspendedScript {
  readonly suspended: Uint8Array
}

/** The diagnostic for a name that resolves to no tool. It names no other
 *  tool, so a mistyped path never lists the catalog into the program. The
 *  advice for a tool that exists only as a direct call is in the message,
 *  because a script that catches the error reads nothing else. */
export const unknownTool = (name: string): HostFailure =>
  Host.fail("UnknownTool", `Unknown tool '${name}'. A script cannot call it. If it is in your own tool list, call it directly, outside the script.`, ["Use searchCatalog to find the tools that a script can call."])

/** A tool call that the host refused, with the message the script sees. */
export const toolFailure = (message: string): HostFailure => Host.fail("ToolFailure", message)

const RetainedState = Schema.Struct({ kept: Schema.Number, bytes: Schema.Number, dropped: Schema.Number, droppedTail: Schema.String })

/** The state of a script that the interpreter does not hold. It goes into the metadata of the suspended run, so one
 *  sequence of bytes is the whole script. */
const BesideEngine = Schema.Struct({ logs: RetainedState, texts: RetainedState, writes: Schema.optionalKey(ToolStateChangesSchema), variables: VariablesStart })
const decodeBeside = Schema.decodeUnknownSync(BesideEngine)

/** Holds a whole private key, so that the host still recognizes one that the script logs line by line. */
const DROPPED_TAIL_CHARS = 8 * 1024

/** The key of the host global that the patched interpreter hands each wait to (`scripts/patch-deps.ts`), a symbol for
 *  the same reason as `CONSOLE_LINE`. */
const WAITING = Symbol.for("flywheel.waiting")

/** Decides which entries a run keeps: a whole-entry prefix of what it writes, within a byte budget. */
class RetainedPrefix {
  readonly #maxBytes: number
  /** What a dropped entry is, such as "console lines", for the drop marker. */
  readonly #noun: string
  #kept = 0
  #retainedBytes = 0
  #droppedLines = 0
  #tail: string[] = []
  #tailChars = 0
  readonly view: RetainedView

  constructor(maxBytes: number, noun: string) {
    this.#maxBytes = maxBytes
    this.#noun = noun
    const count = () => this.#kept
    const truncated = () => this.truncated
    this.view = Object.freeze({
      get retainedLineCount() { return count() },
      get truncated() { return truncated() },
      marker: () => `[${this.#droppedLines} more ${this.#noun} dropped after the ${this.#maxBytes}-byte retention budget]`,
      droppedTail: () => this.#droppedTail(),
    })
  }

  append(line: string): void {
    if (this.#droppedLines > 0) return this.#drop(line)
    // One byte per line bounds empty lines. The first overflow closes the prefix.
    const bytes = Buffer.byteLength(line, "utf8") + 1
    if (this.#retainedBytes + bytes > this.#maxBytes) return this.#drop(line)
    this.#retainedBytes += bytes
    this.#kept += 1
  }

  /** Compacts the tail at twice its bound, so a line costs its own length however many came before it. */
  #drop(line: string): void {
    this.#droppedLines += 1
    const end = line.slice(-DROPPED_TAIL_CHARS)
    this.#tail.push(end)
    this.#tailChars += end.length + 1
    if (this.#tailChars <= 2 * DROPPED_TAIL_CHARS) return
    this.#tail = [this.#droppedTail()]
    this.#tailChars = DROPPED_TAIL_CHARS
  }

  #droppedTail(): string {
    return this.#tail.join("\n").slice(-DROPPED_TAIL_CHARS)
  }

  state(): typeof RetainedState.Type {
    return { kept: this.#kept, bytes: this.#retainedBytes, dropped: this.#droppedLines, droppedTail: this.#droppedTail() }
  }

  restore({ kept, bytes, dropped, droppedTail }: typeof RetainedState.Type): void {
    this.#kept = kept
    this.#retainedBytes = bytes
    this.#droppedLines = dropped
    if (dropped > 0) this.#tail = [droppedTail]
    this.#tailChars = droppedTail.length
  }

  get truncated(): boolean {
    return this.#droppedLines > 0
  }
}

const hostFailure = (cause: Cause.Cause<unknown>): HostFailure | CallError => {
  const error = Cause.squash(cause)
  return error instanceof HostFailure || error instanceof CallError ? error : toolFailure("Tool execution failed")
}

export function makeScriptRuntime(options: ScriptRuntimeOptions): ScriptRuntime {
  const tools = toolTree(options.descriptors)
  let prepared: ToolCatalog | undefined
  const catalog = () => {
    prepared ??= prepareToolCatalog(options.descriptors, options.namespaces)
    return prepared
  }

  return {
    execute: (script, { cwd, snapshot = [], onStart }) => Effect.gen(function* () {
      const logs = new RetainedPrefix(options.maxLogBytes, "console lines")
      const texts = new RetainedPrefix(options.maxTextBytes, "text() items")
      const isVariable = ([key]: ToolStateSnapshot[number]) => key.startsWith(VARIABLES_PREFIX)
      const storage = makeScriptStorage(snapshot.filter((entry) => !isVariable(entry)))
      const writeLog = (line: string): void => {
        logs.append(line)
        options.onLog?.(line, logs.view)
      }
      const globals = scriptGlobals({
        cwd, tools, catalog, storage,
        calls: {
          ...options.calls,
          wait: (key, name) => options.calls.wait(key, name).pipe(Effect.catchCause((cause) => Effect.fail(hostFailure(cause)))),
          pull: (key, part, whole) => options.calls.pull(key, part, whole).pipe(Effect.catchCause((cause) => Effect.fail(hostFailure(cause)))),
        },
        loggedLines: () => logs.view.retainedLineCount,
        writeText: (item) => {
          texts.append(item)
          options.onText?.(item, texts.view)
        },
        writeLog,
      })
      const variables = makeScriptVariables(new Map(snapshot.filter(isVariable)), globalNames(globals))
      let announce = (): void => {}
      const runtime = Runtime.make({
        typescript: true,
        modules: MODULES,
        // Scripts of agents put values on it to keep them, and read them by their bare names (PI-CAP-028).
        globalObject: { name: GLOBAL_OBJECT },
        // Each global decides what a function in its arguments means, so a function crosses as a marker.
        translate: { functions: "mark", promises: "await", arrayBuffers: "preserve" },
        globals: (run) => {
          // The engine saves the metadata with the session, so it is set only while the state is taken: the saved
          // variables would keep it.
          const suspend: SuspendScript = (maxBytes) => Effect.suspend(() => {
            const writes = storage.writes()
            const beside: typeof BesideEngine.Type = { logs: logs.state(), texts: texts.state(), ...(writes.length ? { writes } : {}), variables: variables.started() }
            run.metadata = beside
            return program.suspend({ maxBytes })
          }).pipe(Effect.ensuring(Effect.sync(() => { run.metadata = null })))
          if (run.metadata !== null) {
            const beside = decodeBeside(run.metadata)
            run.metadata = null
            logs.restore(beside.logs)
            texts.restore(beside.texts)
            storage.restore(beside.writes ?? [])
            variables.restore(beside.variables)
          }
          announce = () => options.onRun?.(suspend)
          return { ...globals, [WAITING]: Host.fn(([settled]) => options.onWait?.({ settled })) }
        },
      })
      const opened = "state" in script
        ? yield* variables.resume(runtime, script.state)
        : yield* variables.start(runtime, script, onStart)
      if ("refused" in opened) return opened.refused
      if ("state" in script) onStart?.()
      else if (variables.discarded !== undefined) writeLog(variables.discarded)
      const { session, program } = opened
      announce()
      const outcome = yield* program.run()
      if (outcome.ok === "suspended") return { suspended: toBytes(outcome.state) }
      const { result, saved } = yield* variables.save(session, outcome, MAX_STORE_TOTAL_CHARS - storage.size())
      const writes = [...storage.writes(), ...saved?.changes ?? []]
      const output = {
        ...(saved?.notes.length ? { notes: saved.notes } : {}),
        ...(writes.length ? { writes } : {}),
        ...(saved ? { variables: saved.record } : {}),
      }
      if (!result.ok) return { ok: false, error: "source" in script ? explain({ collision: script.collision }, result.error) : result.error, ...output }
      return { ok: true, value: toJson(result.value) ?? null, ...output, ...(result.warnings === undefined ? {} : { warnings: result.warnings }) }
    }),
  }
}
