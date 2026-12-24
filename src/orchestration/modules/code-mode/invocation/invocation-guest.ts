import { Effect, Schema } from "effect"
import type { HostFailure, Runtime } from "psychoscript/effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { redactDeep, redactSecrets } from "../../../../infra/redact-secrets.js"
import { CodeToolResultSchema } from "../descriptors.js"
import { HostMessageSchema, OwnedBytes, type CallReply, type GuestMessage, type HostMessage } from "./invocation-protocol.js"
import { programSections, type CodeModeResult } from "../result-format.js"
import { CallError, type CallAnswer, type ScriptCall } from "../script/globals/run-context.js"
import { makeScriptRuntime, toolFailure, unknownTool, type RetainedView, type ScriptRuntime, type ScriptWait, type SuspendScript } from "../script/runtime.js"

/** The guest's side of its Worker's channel: the Worker global scope, or a
 *  message port when a test hosts the guest on its own thread. */
export interface GuestPort {
  postMessage(message: GuestMessage, options?: { readonly transfer: ArrayBuffer[] }): void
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

function replyEffect(name: string, reply: CallReply): Effect.Effect<CallAnswer, HostFailure | CallError> {
  // A failed tool's text can quote a credential, and the script can transform it past the final redaction.
  if (reply.kind === "refused") {
    const message = redactSecrets(reply.message)
    return Effect.fail(reply.fields ? new CallError(message, redactDeep(reply.fields)) : toolFailure(message))
  }
  if (reply.kind === "unresolved") return Effect.fail(unknownTool(name))
  // The host encoded a JSON value with JSON.stringify. Parse before redacting, as below.
  if (reply.kind === "value") {
    return Effect.sync(() => {
      const value: JsonValue = reply.json ? JSON.parse(reply.content) : reply.content
      return { value: redactDeep(value), ...(reply.data ? { data: reply.data } : {}) }
    })
  }
  // Parse before redacting: JSON escapes can hide a credential from the text
  // redactor and re-materialize it after JSON.parse.
  return Effect.sync(() => ({ value: Schema.decodeUnknownSync(CodeToolResultSchema)({ outcome: reply.outcome, content: redactDeep(parseJsonDocument(reply.content)) }) }))
}

/** Streams newly retained console lines or `text()` items to the host.
 *  They leave in a microtask and before every call or result, so a nested row
 *  the host records always lands after the console lines that preceded its
 *  call. A call starts a little after the program made it, so the lines that
 *  came between the two leave after the call. The drop marker is read once per
 *  flush, never once per dropped entry.
 *  The end of the dropped console lines goes with it, for the latest output. */
function createRetainedStream(port: GuestPort, type: "log" | "text") {
  let view: RetainedView | undefined
  let lines: string[] = []
  let droppedSinceFlush = false
  let scheduled = false
  /** The lines go only as far as the first `before` that the run kept. */
  const flush = (before = Infinity): void => {
    const later = Math.min((view?.retainedLineCount ?? 0) - before, lines.length)
    if (later > 0) {
      const earlier = lines.splice(0, lines.length - later)
      if (earlier.length > 0) port.postMessage({ type, lines: earlier })
      return
    }
    scheduled = false
    if (lines.length === 0 && !droppedSinceFlush) return
    const dropped = droppedSinceFlush ? view?.marker() : undefined
    if (type === "text") port.postMessage({ type, lines, ...(dropped === undefined ? {} : { dropped }) })
    else port.postMessage({ type, lines, ...(dropped === undefined ? {} : { dropped, droppedTail: view?.droppedTail() ?? "" }) })
    lines = []
    droppedSinceFlush = false
  }
  return {
    flush,
    append: (line: string, latest: RetainedView): void => {
      view = latest
      if (latest.truncated) droppedSinceFlush = true
      else lines.push(line)
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => { flush() })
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

/** The size that the engine names when a state takes more than the limit it was given. */
function oversize({ message }: Runtime.SuspendError): number | undefined {
  const [, bytes] = /takes (\d+) bytes, more than/.exec(message) ?? []
  return bytes === undefined ? undefined : Number(bytes)
}

/** The state of the one invocation a guest runs. It exists from `start`
 *  until the next `reset`, and nothing in it survives that reset. */
interface Invocation {
  /** The replies that the program did not take yet, by the engine's key of the call. The host sends a reply that it
   *  holds right after the start of a resumed script, so either side can come first. */
  readonly replies: Map<string, PromiseWithResolvers<CallReply>>
  /** Suspends the program. Absent until the program runs. */
  suspend: SuspendScript | undefined
  /** Whether the program only waits on its calls. */
  waits: boolean
  /** The most bytes of the state that a forced request allows, from that request on. */
  forced: number | undefined
  readonly maxToolCalls: number
  toolCalls: number
  /** Resolves at the first call over the limit, which ends the program from outside, so it cannot catch the end. */
  readonly overLimit: PromiseWithResolvers<void>
  readonly logs: ReturnType<typeof createRetainedStream>
  readonly texts: ReturnType<typeof createRetainedStream>
  /** Whether the program ended or was suspended, and that was posted. */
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
  let baselineHeapBytes = process.memoryUsage().heapUsed
  let invocation: Invocation | undefined
  let held: { readonly revision: string; readonly runtime: ScriptRuntime } | undefined

  // Only a running program calls a tool or logs, and its invocation exists
  // from its start until the reset after its result.
  const running = (): Invocation => {
    if (invocation === undefined) throw new Error("Code runtime received a tool call or console line outside a program.")
    return invocation
  }
  const replyTo = ({ replies }: Invocation, key: string): PromiseWithResolvers<CallReply> => {
    const reply = replies.get(key) ?? Promise.withResolvers<CallReply>()
    replies.set(key, reply)
    return reply
  }
  const startCall = ({ line, ...call }: ScriptCall): void => {
    const current = running()
    if (!call.uncounted) current.toolCalls += 1
    if (current.toolCalls > current.maxToolCalls) return current.overLimit.resolve()
    current.logs.flush(line)
    current.texts.flush()
    port.postMessage({ type: "call", ...call }, { transfer: call.data ? [call.data.bytes.buffer] : [] })
  }
  // The reply counts as taken only in the step that gives it to the program. A suspension before that step leaves it
  // with the host, which sends it to the next guest.
  const waitForCall = (key: string, name: string) => Effect.gen(function* () {
    const current = running()
    const reply = yield* Effect.promise(() => replyTo(current, key).promise)
    current.replies.delete(key)
    port.postMessage({ type: "taken", key })
    return yield* replyEffect(name, reply)
  })
  const pull = (key: string, part: string, whole: boolean) => Effect.suspend(() => {
    port.postMessage({ type: "pull", key, part, whole })
    return waitForCall(part, "")
  })
  const cancel = (key: string, aborted: boolean): void => port.postMessage({ type: "cancel", key, aborted })
  const onLog = (line: string, view: RetainedView): void => running().logs.append(line, view)
  const onText = (text: string, view: RetainedView): void => running().texts.append(text, view)

  /** Asks for the state of the program. One that succeeds ends the program's run, which posts the state. */
  const suspend = ({ suspend: take }: Invocation, maxBytes: number, refused: (bytes: number | undefined) => void): void => {
    // The end of the program interrupts a request that still waits.
    if (take) Effect.runFork(Effect.match(take(maxBytes), { onSuccess: () => {}, onFailure: (refusal) => refused(oversize(refusal)) }))
  }
  const force = (current: Invocation, maxBytes: number): void => {
    current.forced = maxBytes
    suspend(current, maxBytes, (bytes) => {
      if (bytes === undefined || current.forced === undefined) return
      current.forced = undefined
      port.postMessage({ type: "kept", bytes })
    })
  }

  // A Worker serves one pool, whose limits do not change, so a held runtime
  // keeps the limits of the start that prepared it.
  const prepare = (start: Extract<HostMessage, { type: "start" }>): ScriptRuntime => {
    if (start.descriptors === undefined) {
      if (held === undefined || held.revision !== start.revision) throw new Error(`Code runtime does not hold the prepared tools of revision '${start.revision}'.`)
      return held.runtime
    }
    const { maxLogBytes, maxTextBytes, suspendAfterMs } = start.limits
    const onRun = (take: SuspendScript): void => {
      const current = running()
      current.suspend = take
      if (current.forced !== undefined) force(current, current.forced)
    }
    const onWait = ({ settled }: ScriptWait): void => {
      const current = running()
      current.waits = true
      if (current.forced !== undefined) force(current, current.forced)
      const longWait = setTimeout(() => port.postMessage({ type: "waiting" }), suspendAfterMs)
      void settled.then(() => {
        clearTimeout(longWait)
        current.waits = false
        // A script that reads one file after another can be suspended only between two reads.
        if (current.forced !== undefined) force(current, current.forced)
      })
    }
    const runtime = makeScriptRuntime({ descriptors: start.descriptors, namespaces: start.namespaces, calls: { start: startCall, wait: waitForCall, pull, cancel }, onRun, onWait, maxLogBytes, maxTextBytes, onLog, onText })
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
    const execution = prepare(start).execute(start.program, { cwd: start.cwd, snapshot: start.snapshot, onStart })
      .pipe(Effect.map((result) => "suspended" in result ? result : current.toolCalls > current.maxToolCalls ? overLimit : { result, ending: "returned" as const }))
    const heapWatchdog = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(heapSampleMs)
        if (process.memoryUsage().heapUsed - baseline > maxHeapDeltaBytes) return { result: heapLimitResult(maxHeapDeltaBytes, start.bash), ending: "heap-limit" as const }
      }
    })
    const callLimit = Effect.promise(() => current.overLimit.promise).pipe(Effect.as(overLimit))
    const outcome = await Effect.runPromise(Effect.raceAllFirst([execution, heapWatchdog, callLimit]), { signal: stopped.signal })
    current.logs.flush()
    current.texts.flush()
    current.ended = true
    if ("suspended" in outcome) {
      const state = Schema.decodeUnknownSync(OwnedBytes)(outcome.suspended)
      return port.postMessage({ type: "suspended", state }, { transfer: [state.buffer] })
    }
    const { result, ending } = outcome
    port.postMessage({
      type: "result", outcome: result.ok ? "ok" : "error", sections: programSections(result), ending,
      ...(!result.ok && result.error.kind === "ToolFailure" ? { toolFailure: true } : {}),
      ...(result.writes ? { writes: result.writes } : {}),
      ...(result.variables ? { variables: result.variables } : {}),
    })
  }

  const reset = (): void => {
    if (invocation !== undefined && !invocation.ended) throw new Error("Code runtime received a reset while a program was running.")
    invocation = undefined
    Bun.gc(true)
    baselineHeapBytes = process.memoryUsage().heapUsed
    port.postMessage({ type: "ready", heapBytes: baselineHeapBytes })
  }

  port.addEventListener("message", (event) => {
    const message = Schema.decodeUnknownSync(HostMessageSchema)(event.data)
    if (message.type === "reset") return reset()
    if (message.type === "call-result" || message.type === "suspend") {
      // Both can cross the end or the suspension of the program.
      if (invocation === undefined || invocation.ended) return
      if (message.type === "call-result") return replyTo(invocation, message.key).resolve(message.reply)
      if (message.force) return force(invocation, message.maxBytes)
      if (invocation.waits) return suspend(invocation, message.maxBytes, (bytes) => port.postMessage({ type: "kept", ...(bytes === undefined ? {} : { bytes }) }))
      return port.postMessage({ type: "kept" })
    }
    if (invocation !== undefined) throw new Error("Code runtime received a program before the previous one was reset.")
    const current: Invocation = { replies: new Map(), suspend: undefined, waits: false, forced: undefined, maxToolCalls: message.limits.maxToolCalls, toolCalls: message.toolCalls, overLimit: Promise.withResolvers(), logs: createRetainedStream(port, "log"), texts: createRetainedStream(port, "text"), ended: false }
    invocation = current
    run(message, current).catch((error: unknown) => {
      if (stopped.signal.aborted) return
      current.ended = true
      port.postMessage({ type: "result", outcome: "error", sections: { failure: `Code runtime failed: ${errorMessage(error)}` }, ending: "crashed" })
    })
  })
  return () => stopped.abort()
}
