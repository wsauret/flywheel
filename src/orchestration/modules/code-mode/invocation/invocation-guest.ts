import { Effect, Schema } from "effect"
import type { HostFailure } from "psychoscript/effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { redactDeep, redactSecrets } from "../../../../infra/redact-secrets.js"
import { CodeToolResultSchema, type CodeToolResult } from "../descriptors.js"
import { HostMessageSchema, type CallReply, type GuestMessage, type HostMessage } from "./invocation-protocol.js"
import { codeModeSections, type CodeModeResult } from "../result-format.js"
import { makeScriptRuntime, toolFailure, unknownTool, type RetainedView, type ScriptRuntime } from "../script/runtime.js"

/** The guest's side of its Worker's channel: the Worker global scope, or a
 *  message port when a test hosts the guest on its own thread. */
export interface GuestPort {
  postMessage(message: GuestMessage): void
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
type JsonDocument = JsonValue[] | { [key: string]: JsonValue }

/** MCP servers and structured tools serialize JSON documents into text.
 *  Hand scripts the parsed object or array so projection is plain property
 *  access; anything else (plain text, scalar JSON, malformed JSON) stays a
 *  string. */
function parseJsonDocument(content: string): string | JsonDocument {
  const first = content.trimStart()[0]
  if (first !== "{" && first !== "[") return content
  try {
    return JSON.parse(content)
  } catch {
    return content
  }
}

function replyEffect(name: string, reply: CallReply): Effect.Effect<CodeToolResult | JsonValue, HostFailure> {
  // A failed tool's text can quote a credential, and the script can transform it past the final redaction.
  if (reply.kind === "refused") return Effect.fail(toolFailure(redactSecrets(reply.message)))
  if (reply.kind === "unresolved") return Effect.fail(unknownTool(name))
  // The host encoded a JSON value with JSON.stringify. Parse before redacting, as below.
  if (reply.kind === "value") {
    return Effect.sync((): JsonValue => {
      if (!reply.json) return redactSecrets(reply.content)
      const value: JsonValue = JSON.parse(reply.content)
      return redactDeep(value)
    })
  }
  // Parse before redacting: JSON escapes can hide a credential from the text
  // redactor and re-materialize it after JSON.parse.
  return Effect.sync(() => Schema.decodeUnknownSync(CodeToolResultSchema)({ outcome: reply.outcome, content: redactDeep(parseJsonDocument(reply.content)) }))
}

/** Holds a whole private key, so that the host still recognizes one that the script logs line by line. */
const DROPPED_TAIL_CHARS = 8 * 1024

/** Streams newly retained console lines or `text()` items to the host.
 *  They leave in a microtask and before every call or result, so a nested row
 *  the host records always lands after the console lines that preceded its
 *  call. The drop marker is read once per flush, never once per dropped entry.
 *  The end of the dropped console lines goes with it, for the latest output. */
function createRetainedStream(port: GuestPort, type: "log" | "text") {
  let view: RetainedView | undefined
  let sentLines = 0
  let lines: string[] = []
  let droppedSinceFlush = false
  let tail: string[] = []
  let tailChars = 0
  let scheduled = false
  const flush = (): void => {
    scheduled = false
    if (lines.length === 0 && !droppedSinceFlush) return
    const dropped = droppedSinceFlush ? view?.entries().at(-1) : undefined
    if (type === "text") port.postMessage({ type, lines, ...(dropped === undefined ? {} : { dropped }) })
    else port.postMessage({ type, lines, ...(dropped === undefined ? {} : { dropped, droppedTail: tail.join("\n").slice(-DROPPED_TAIL_CHARS) }) })
    lines = []
    droppedSinceFlush = false
  }
  /** Compacts at twice the bound, so a line costs its own length however many came before it. */
  const keepTail = (line: string): void => {
    tail.push(line)
    tailChars += line.length + 1
    if (tailChars <= 2 * DROPPED_TAIL_CHARS) return
    tail = [tail.join("\n").slice(-DROPPED_TAIL_CHARS)]
    tailChars = DROPPED_TAIL_CHARS
  }
  return {
    flush,
    append: (line: string, latest: RetainedView): void => {
      view = latest
      if (latest.retainedLineCount > sentLines) {
        sentLines = latest.retainedLineCount
        lines.push(line)
      } else {
        droppedSinceFlush = true
        if (type === "log") keepTail(line.slice(-DROPPED_TAIL_CHARS))
      }
      if (scheduled) return
      scheduled = true
      queueMicrotask(flush)
    },
  }
}

function heapLimitResult(maxHeapDeltaBytes: number, bash: boolean): CodeModeResult {
  return {
    ok: false,
    error: {
      kind: "ExecutionFailure",
      message: `Execution exceeded the ${maxHeapDeltaBytes}-byte heap growth budget. ${bash ? "Keep heavy computation in Bash scratch scripts." : "Move heavy computation outside Code Mode."}`,
    },
  }
}

function callLimitResult(maxToolCalls: number): CodeModeResult {
  return { ok: false, error: { kind: "ExecutionFailure", message: `Execution exceeded its tool-call limit of ${maxToolCalls}.` } }
}

type Resume = (reply: CallReply) => void

/** The state of the one invocation a guest runs. It exists from `start`
 *  until the next `reset`, and nothing in it survives that reset. */
interface Invocation {
  /** The bridge calls that wait for a host reply, by call id. */
  readonly pending: Map<number, Resume>
  readonly maxToolCalls: number
  toolCalls: number
  /** Resolves at the first call over the limit, which ends the program from outside, so it cannot catch the end. */
  readonly overLimit: PromiseWithResolvers<void>
  readonly logs: ReturnType<typeof createRetainedStream>
  readonly texts: ReturnType<typeof createRetainedStream>
  /** Whether the program ended and its result was posted. */
  ended: boolean
}

/** Serves the invocations its host starts on `port`, one at a time, and
 *  posts one result for each. Every program runs in a new interpreter (the
 *  `execute` of a prepared script runtime), which owns the program's
 *  globals, promises, and console, so none of them outlives that execution
 *  except in the changes that its result carries.
 *  The guest holds the runtime of the last revision it prepared across
 *  invocations: it holds only the `tools` trie and the search index, whose
 *  calls and console lines reach the invocation that runs. Before the host
 *  reuses the Worker, it sends `reset`: the guest drops the ended invocation's
 *  registries, collects its heap, and takes the heap baseline that the next
 *  invocation's watchdog measures against. The guest never closes its own
 *  Worker: the host terminates it, because terminating a Worker that already
 *  exited is unsafe. The returned stop interrupts the program for a host that
 *  shares the guest's thread; a Worker host stops the guest by terminating
 *  the thread instead. */
export function runGuest(port: GuestPort): () => void {
  const stopped = new AbortController()
  // Call ids stay unique for the Worker's whole life, so a late reply to a
  // call of an ended invocation can never resolve a call of a later one.
  let nextCallId = 0
  let baselineHeapBytes = process.memoryUsage().heapUsed
  let invocation: Invocation | undefined
  let held: { readonly revision: string; readonly runtime: ScriptRuntime } | undefined

  // Only a running program calls a tool or logs, and its invocation exists
  // from its start until the reset after its result.
  const running = (): Invocation => {
    if (invocation === undefined) throw new Error("Code runtime received a tool call or console line outside a program.")
    return invocation
  }
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes to a tool, which the nested tool dispatch decodes
  const call = (name: string, input: unknown) => Effect.callback<CodeToolResult | JsonValue, HostFailure>((resume) => {
    const current = running()
    current.toolCalls += 1
    if (current.toolCalls > current.maxToolCalls) return current.overLimit.resolve()
    const id = nextCallId++
    current.pending.set(id, (reply) => resume(replyEffect(name, reply)))
    current.logs.flush()
    current.texts.flush()
    port.postMessage({ type: "call", id, name, input })
    // An interrupted call is dropped here; the host's nested batch owns
    // the dispatched work and closes it.
    return Effect.sync(() => { current.pending.delete(id) })
  })
  const onLog = (line: string, view: RetainedView): void => running().logs.append(line, view)
  const onText = (text: string, view: RetainedView): void => running().texts.append(text, view)

  // A Worker serves one pool, whose limits do not change, so a held runtime
  // keeps the limits of the start that prepared it.
  const prepare = (start: Extract<HostMessage, { type: "start" }>): ScriptRuntime => {
    if (start.descriptors === undefined) {
      if (held === undefined || held.revision !== start.revision) throw new Error(`Code runtime does not hold the prepared tools of revision '${start.revision}'.`)
      return held.runtime
    }
    const { maxLogBytes, maxTextBytes } = start.limits
    const runtime = makeScriptRuntime({ descriptors: start.descriptors, call, maxLogBytes, maxTextBytes, onLog, onText })
    if (start.revision !== undefined) held = { revision: start.revision, runtime }
    return runtime
  }

  const run = async (start: Extract<HostMessage, { type: "start" }>, current: Invocation): Promise<void> => {
    const { maxHeapDeltaBytes, heapSampleMs } = start.limits
    // The Worker runs one invocation at a time. The baseline comes from the
    // Worker's start or from the last reset, which collected every earlier
    // invocation's garbage first, so growth past it is this program's alone.
    const baseline = baselineHeapBytes
    const onStart = start.confirmStart ? () => port.postMessage({ type: "started" }) : undefined
    const overLimit = { result: callLimitResult(current.maxToolCalls), ending: "call-limit" as const }
    const execution = prepare(start).execute(start.source, start.snapshot, onStart)
      .pipe(Effect.map((result) => current.toolCalls > current.maxToolCalls ? overLimit : { result, ending: "returned" as const }))
    const heapWatchdog = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(heapSampleMs)
        if (process.memoryUsage().heapUsed - baseline > maxHeapDeltaBytes) return { result: heapLimitResult(maxHeapDeltaBytes, start.bash), ending: "heap-limit" as const }
      }
    })
    const callLimit = Effect.promise(() => current.overLimit.promise).pipe(Effect.as(overLimit))
    const { result, ending } = await Effect.runPromise(Effect.raceAllFirst([execution, heapWatchdog, callLimit]), { signal: stopped.signal })
    current.logs.flush()
    current.texts.flush()
    current.ended = true
    port.postMessage({
      type: "result", outcome: result.ok ? "ok" : "error", sections: codeModeSections(result), ending,
      ...(!result.ok && result.error.kind === "ToolFailure" ? { toolFailure: true } : {}),
      ...(result.writes ? { writes: result.writes } : {}),
      ...(result.variables ? { variables: result.variables } : {}),
    })
  }

  const reset = (): void => {
    if (invocation !== undefined && !invocation.ended) throw new Error("Code runtime received a reset while a program was running.")
    invocation?.pending.clear()
    invocation = undefined
    Bun.gc(true)
    baselineHeapBytes = process.memoryUsage().heapUsed
    port.postMessage({ type: "ready", heapBytes: baselineHeapBytes })
  }

  port.addEventListener("message", (event) => {
    const message = Schema.decodeUnknownSync(HostMessageSchema)(event.data)
    if (message.type === "call-result") {
      port.postMessage({ type: "taken", id: message.id })
      const resume = invocation?.pending.get(message.id)
      invocation?.pending.delete(message.id)
      resume?.(message.reply)
      return
    }
    if (message.type === "reset") return reset()
    if (invocation !== undefined) throw new Error("Code runtime received a program before the previous one was reset.")
    const current: Invocation = { pending: new Map(), maxToolCalls: message.limits.maxToolCalls, toolCalls: 0, overLimit: Promise.withResolvers(), logs: createRetainedStream(port, "log"), texts: createRetainedStream(port, "text"), ended: false }
    invocation = current
    run(message, current).catch((error: unknown) => {
      if (stopped.signal.aborted) return
      current.ended = true
      port.postMessage({ type: "result", outcome: "error", sections: { failure: redactSecrets(`Code runtime failed: ${errorMessage(error)}`) }, ending: "crashed" })
    })
  })
  return () => stopped.abort()
}
