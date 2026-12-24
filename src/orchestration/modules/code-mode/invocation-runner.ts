import { Cause, Effect, Exit, Schema } from "effect"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { probeLoopUnit } from "../../../infra/diagnostics/event-loop-lag.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { PersistenceWriteRefused } from "../../../infra/substrate/store/event-store-types.js"
import type { LlmToolOutputPart } from "../../../infra/providers/llm/tool-output-part-schema.js"
import { redactSecretEntries, redactSecrets } from "../../../infra/redact-secrets.js"
import type { NestedToolDispatchBatch } from "../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { directCodeModeOutput, type CreateNestedToolDispatchBatch, type ToolContext, type ToolResult } from "../../agent-runtime/tools/types.js"
import type { CodeModeToolSet } from "./descriptors.js"
import { GuestMessageSchema, type CallReply, type GuestMessage, type HostMessage, type VariablesRecord } from "./invocation-protocol.js"
import { parseCodemodeSource } from "./script/source.js"
import type { CodeModeLimits } from "./limits.js"
import { codeModeSections, diagnosticText, sectionsText, type CodeModeResult, type CodeModeSections } from "./result-format.js"
import { failedCall, ranCalls, type ExecuteCall } from "./script/script-calls.js"
import type { InvocationWorker, InvocationWorkerPool, RetireReason } from "./worker-pool.js"

const log = Log.create({ service: "code-mode" })

/** One admitted call of the `code` tool, pinned to its request. */
export interface CodeModeInvocation {
  readonly source: string
  readonly tools: CodeModeToolSet
  readonly parentToolUseId: string
  readonly createBatch: CreateNestedToolDispatchBatch
}

export interface InvocationOwner {
  readonly limits: CodeModeLimits
  readonly workers: InvocationWorkerPool
}

/** The revision whose prepared runtime each live Worker's guest holds: the
 *  revision of the last start that carried its descriptors. A start at that
 *  revision sends no descriptors, so the executor clones none and the guest
 *  rebuilds neither its `tools` trie nor its search index. A Worker that the
 *  pool retires leaves this map with its last reference. */
const heldRevisions = new WeakMap<InvocationWorker, string>()

type ImagePart = Extract<LlmToolOutputPart, { type: "image" }>
type Ended =
  | ({ readonly kind: "result" } & Omit<Extract<GuestMessage, { type: "result" }>, "type">)
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "interrupted" }

/** How an invocation ended, with the names of the nested calls that still ran
 *  and the state of every call that the script made, at that moment. */
interface Ending {
  readonly ended: Ended
  readonly running: ReadonlyArray<string>
  readonly calls: ReadonlyArray<ExecuteCall>
}

/** A script's options apply within the host's own bounds: the deadline can
 *  only shorten, and the output budget has a ceiling. A malformed options
 *  line is the model's text for a script that did not start. */
function scriptOptions(source: string, limits: CodeModeLimits): { readonly code: string; readonly timeoutMs: number; readonly outputTokens: number } | { readonly refusal: string } {
  try {
    const { code, options } = parseCodemodeSource(source)
    return {
      code,
      timeoutMs: Math.min(options.timeoutMs ?? limits.timeoutMs, limits.timeoutMs),
      outputTokens: Math.min(options.maxOutputTokens ?? limits.defaultOutputTokens, limits.maxOutputTokens),
    }
  } catch (error) {
    return { refusal: `${errorMessage(error)}\n\nThe script did not start.` }
  }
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
 *  (ARCH-TOOLS-050). The program's selected output, its output items and logs,
 *  stays within its output budget, and the diagnostics (the error, the
 *  warnings, the notes, and those calls) within their own bound, so a small
 *  budget never hides them. While both fit, the text reads output, error,
 *  warnings, logs, calls; otherwise the cut output comes first under the
 *  truncation header, and the whole text is the payload that the tool-output
 *  boundary saves and names. A script that did not start has no ending. */
function resultText(sections: CodeModeSections, ending: Ending | undefined, outcome: ToolResult["outcome"], budget: { readonly outputTokens: number; readonly diagnosticTokens: number }): Pick<ToolResult, "fullContent"> & { readonly text: string } {
  const failed = ending?.ended.kind === "result" && ending.ended.toolFailure === true
  const calls = ending === undefined || outcome === "ok" ? [] : [...failed ? failedCall(ending.calls) : [], ...ranCalls(ending.calls)]
  const running = ending?.running.length ? `Calls still running when the program ended, whose effects may have completed: ${ending.running.join(", ")}. Check their effects before you run them again.` : undefined
  const withCalls = (text: string): string => {
    const reported = [text, calls.join("\n").trim()].filter((part) => part !== "").join("\n\n")
    return running === undefined ? reported : reported === "" ? running : `${reported}\n${running}`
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

/** What happens to the Worker of an invocation that ended this way. Only a
 *  program that returned on its own leaves a guest that a reset can clear. */
function verdictOf(ended: Ended): "reuse" | RetireReason {
  if (ended.kind === "result") return ended.ending === "returned" ? "reuse" : ended.ending
  return ended.kind
}

/** Mirrors the guest's retained console and publishes it with the nested
 *  input previews the host's batch reports, on one trailing timer. It also
 *  keeps the guest's retained `text()` items, which it never publishes, for
 *  an ending the host reports itself. */
function createLogMirror(context: ToolContext, limits: CodeModeLimits) {
  const consoleLines: string[] = []
  let dropped: string | undefined
  const texts: string[] = []
  let droppedTexts: string | undefined
  const nestedRows: { readonly consolePosition: number; readonly text: string }[] = []
  let nestedBytes = 0
  let omittedNestedRows = 0
  let dirty = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const consoleSnapshot = (): Pick<CodeModeResult, "logs" | "truncated"> => dropped !== undefined
    ? { logs: [...consoleLines, dropped], truncated: true }
    : consoleLines.length > 0 ? { logs: [...consoleLines] } : {}
  const flush = (): void => {
    if (!dirty) return
    dirty = false
    const current = consoleSnapshot()
    // Nested delimiters must never complete a console key or change its cut boundary.
    const redacted = redactSecretEntries(current.logs ?? [], current.truncated ? "prefix" : "complete")
    const lines: string[] = []
    let position = 0
    for (const row of nestedRows) {
      // SAFETY: a row records the mirror's append-only line count, so every earlier line exists.
      while (position < row.consolePosition) lines.push(redacted[position++]!)
      lines.push(row.text)
    }
    // SAFETY: the redacted snapshot is a dense array and position is below its length.
    while (position < redacted.length) lines.push(redacted[position++]!)
    // Keep count-only feedback outside cut secret text so every later start is visible.
    const omitted = omittedNestedRows > 0 ? `[${omittedNestedRows} additional nested input previews omitted]` : undefined
    context.onExecutionOutput?.([lines.join("\n"), omitted].filter((part) => part !== undefined && part !== "").join("\n"))
  }
  const cancelTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }
  return {
    snapshot: (): Pick<CodeModeResult, "texts" | "logs" | "truncated"> => ({
      ...texts.length > 0 || droppedTexts !== undefined ? { texts: droppedTexts === undefined ? [...texts] : [...texts, droppedTexts] } : {},
      ...consoleSnapshot(),
    }),
    receiveTexts(lines: readonly string[], marker: string | undefined): void {
      texts.push(...lines)
      droppedTexts = marker ?? droppedTexts
    },
    receive(lines: readonly string[], marker: string | undefined): void {
      if (closed) return
      consoleLines.push(...lines)
      dropped = marker ?? dropped
      dirty = true
      timer ??= setTimeout(() => {
        timer = undefined
        flush()
      }, limits.logFlushIntervalMs)
    },
    publish(line: string): void {
      if (closed) return
      if (omittedNestedRows > 0) {
        omittedNestedRows++
      } else {
        // Nested rows are complete at this boundary; redact before measuring or retaining.
        const text = redactSecrets(line)
        const bytes = Buffer.byteLength(text, "utf8") + 1
        if (nestedBytes + bytes > limits.maxNestedPreviewBytes) {
          omittedNestedRows++
        } else {
          nestedBytes += bytes
          nestedRows.push({ consolePosition: consoleLines.length, text })
        }
      }
      dirty = true
      cancelTimer()
      flush()
    },
    close(): void {
      if (closed) return
      closed = true
      cancelTimer()
      flush()
    },
  }
}

type LogMirror = ReturnType<typeof createLogMirror>

/** Answers the guest's calls through the nested batch and accounts their
 *  results. The bridge encodes what the batch's dispatcher resolved and never
 *  resolves a name itself: a name that resolved to no tool of this
 *  invocation's callable map is `unresolved`. A tool whose encoding states how
 *  the script receives it resolves to its value or rejects; any other tool
 *  resolves to the `{ outcome, content }` envelope. The images of every call
 *  go to the code result, because a script receives text and data only. An
 *  abort of `signal` ends the invocation like any other ending, so the result
 *  still names the nested calls that it leaves running.
 *
 *  A planned replacement moves a held command to the background and then
 *  interrupts the turn. An answer in that window would let the script run its
 *  next step while the command still runs, so from the moved result on the
 *  bridge answers and dispatches nothing, and the interrupt or the script's
 *  deadline ends the invocation (ARCH-TOOLS-074). */
function attachBridge(worker: InvocationWorker, signal: AbortSignal | undefined, batch: NestedToolDispatchBatch, logs: LogMirror, limits: CodeModeLimits, calls: ExecuteCall[], end: (ended: Ended) => void) {
  let closed = false
  let replacing = false
  let acceptedBytes = 0
  const collected: { readonly index: number; readonly toolUseId: string; readonly images: readonly ImagePart[] }[] = []
  const reply = (id: number, answer: CallReply): void => {
    if (closed || replacing) return
    // The post clones the whole result on this thread, which takes several
    // milliseconds for a result of some megabytes, so it is a probed loop unit.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    probeLoopUnit("code-mode", "call-result-post", () => worker.postMessage({ type: "call-result", id, reply: answer } satisfies HostMessage))
  }
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes to a tool, which the nested tool dispatch decodes
  const call = (id: number, name: string, input: unknown): void => {
    const made: ExecuteCall = { tool: name, input, status: "running" }
    const index = calls.push(made) - 1
    void Effect.runPromise(batch.execute(name, input)).then(({ result, tool, toolUseId }) => {
      if (tool === undefined) {
        made.status = "error"
        return reply(id, { kind: "unresolved" })
      }
      const encoded = (tool.codeModeOutput ?? directCodeModeOutput).encode(result)
      const failed = encoded.script === undefined ? encoded.outcome !== "ok" : encoded.script === "reject"
      made.tool = tool.name
      made.status = encoded.script === "withhold" ? "moved" : result.outcome === "interrupted" ? "interrupted" : failed ? "error" : "completed"
      if (closed || replacing) return
      if (encoded.script === "withhold") {
        replacing = true
        log.info("script held for a planned replacement", { toolUseId, unsettledCalls: batch.unsettled().length })
        return
      }
      const images = typeof result.content === "string" ? [] : result.content.flatMap((part) => part.type === "image" ? [part] : [])
      const bytes = Buffer.byteLength(encoded.content, "utf8") + images.reduce((total, image) => total + Buffer.byteLength(image.data, "utf8"), 0)
      if (acceptedBytes + bytes > limits.maxAggregateResultBytes) {
        return reply(id, { kind: "refused", message: `Nested tool results exceeded the ${limits.maxAggregateResultBytes}-byte aggregate limit. Process fewer or smaller results.` })
      }
      acceptedBytes += bytes
      if (images.length > 0 && toolUseId !== undefined) collected.push({ index, toolUseId, images })
      if (encoded.script === undefined) return reply(id, { kind: "ok", outcome: encoded.outcome, content: encoded.content })
      if (encoded.script === "reject") return reply(id, { kind: "refused", message: encoded.content || `Tool '${tool.name}' failed.` })
      reply(id, { kind: "value", content: encoded.content, json: encoded.script === "json" })
    }, (error: unknown) => {
      // The batch's close propagates the refusal to the turn. Do not let
      // guest code catch it as a tool error and issue more calls.
      if (error instanceof PersistenceWriteRefused) return end({ kind: "failed", message: error.message })
      made.status = "error"
      reply(id, { kind: "refused", message: `Tool '${name}' failed: ${errorMessage(error)}` })
    })
  }
  const onMessage = (event: MessageEvent): void => {
    if (closed) return
    const decoded = Schema.decodeUnknownExit(GuestMessageSchema)(event.data)
    if (Exit.isFailure(decoded)) return end({ kind: "failed", message: "Code runtime failed: it sent a malformed message." })
    const message = decoded.value
    if (message.type === "log") return logs.receive(message.lines, message.dropped)
    if (message.type === "text") return logs.receiveTexts(message.lines, message.dropped)
    if (message.type === "call") return replacing ? undefined : call(message.id, message.name, message.input)
    if (message.type === "ready") return end({ kind: "failed", message: "Code runtime failed: it reported a reset that no one requested." })
    const { type: _type, ...result } = message
    end({ kind: "result", ...result })
  }
  const onError = (event: ErrorEvent): void => end({ kind: "failed", message: `Code runtime failed: ${event.message || "it reported no cause"}` })
  const onClose = (): void => end({ kind: "failed", message: "Code runtime failed: its Worker ended before it answered." })
  const onAbort = (): void => end({ kind: "interrupted" })
  worker.addEventListener("message", onMessage)
  worker.addEventListener("error", onError)
  worker.addEventListener("close", onClose)
  // Admission resolves asynchronously, so the abort can precede this listener.
  if (signal?.aborted === true) onAbort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  return {
    /** The accepted images in invocation order, each with the call that made it. */
    images: () => collected.toSorted((left, right) => left.index - right.index).flatMap(({ images, toolUseId }) => images.map((image) => ({ image, toolUseId }))),
    detach(): void {
      closed = true
      worker.removeEventListener("message", onMessage)
      worker.removeEventListener("error", onError)
      worker.removeEventListener("close", onClose)
      signal?.removeEventListener("abort", onAbort)
    },
  }
}

/** The sections of an ending that the host reports itself: the program's output and logs as the host retained them,
 *  and the failure. */
function failure(kind: "ExecutionFailure" | "TimeoutExceeded", message: string, logs: LogMirror): CodeModeSections {
  return codeModeSections({ ok: false, error: { kind, message }, ...logs.snapshot() })
}

function logVariables({ restoreMs, saveMs, names, characters, lost, dropped }: VariablesRecord, toolUseId: string): void {
  log.debug("script variables saved", { toolUseId, restoreMs, saveMs, names, characters })
  if (lost > 0) log.info("script variables reset, because this script engine cannot read them", { toolUseId, names: lost })
  for (const { reason, ...loss } of dropped) log.info("script variables dropped", { toolUseId, reason, ...loss })
}

/** Runs one admitted invocation on a leased pool Worker. The scope acquires
 *  the log mirror, the nested batch, the lease, and the bridge in that order
 *  and releases them in reverse on every exit: the bridge detaches; the lease
 *  returns the Worker, which the pool resets for the next invocation only
 *  when the program returned on its own and otherwise terminates, so guest
 *  work stops; the batch aborts and joins every nested call and publishes
 *  missing terminals; and the logs flush once. The batch has this one close
 *  owner, so no exit path can settle before its join. */
export function runInvocation(invocation: CodeModeInvocation, context: ToolContext, owner: InvocationOwner): Effect.Effect<ToolResult> {
  const { limits } = owner
  const options = scriptOptions(invocation.source, limits)
  if ("refusal" in options) {
    const { text, ...recovery } = resultText({ failure: redactSecrets(options.refusal) }, undefined, "error", { outputTokens: limits.defaultOutputTokens, diagnosticTokens: limits.maxDiagnosticTokens })
    return Effect.succeed<ToolResult>({ outcome: "error", content: text, ...recovery })
  }
  return Effect.scoped(Effect.gen(function* () {
    const { openToolState } = context
    const state = openToolState ? yield* Effect.promise(openToolState) : undefined
    const snapshot = state?.values() ?? []
    const logs = yield* Effect.acquireRelease(Effect.sync(() => createLogMirror(context, limits)), (mirror) => Effect.sync(() => mirror.close()))
    const batch = yield* Effect.acquireRelease(Effect.sync(() => invocation.createBatch({
      tools: invocation.tools.callable,
      parentToolUseId: invocation.parentToolUseId,
      ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
      onNestedStart: logs.publish,
    })), (opened) => opened.close())
    // Retirement is the default: only an invocation that ends with a program
    // that returned on its own, and no interruption, hands its Worker back.
    let verdict: "reuse" | RetireReason = "failed"
    const leased = yield* Effect.exit(Effect.acquireRelease(
      Effect.try({ try: owner.workers.lease, catch: (cause) => cause }),
      (lease, exit) => Effect.promise(() => lease.release(Exit.isSuccess(exit) ? verdict : Exit.hasInterrupts(exit) ? "interrupted" : "failed")),
    ))
    if (Exit.isFailure(leased)) {
      return { outcome: "error", content: sectionsText(failure("ExecutionFailure", `Code runtime could not start: ${errorMessage(Cause.squash(leased.cause))}`, logs)) }
    }
    const { worker } = leased.value
    // The first ending wins. Each records the calls still running as it
    // happens, before the abort that ends them can settle them.
    const finished = Promise.withResolvers<Ending>()
    const calls: ExecuteCall[] = []
    const endingOf = (ended: Ended): Ending => ({ ended, running: batch.unsettled(), calls: calls.map((call) => ({ ...call })) })
    const end = (ended: Ended): void => finished.resolve(endingOf(ended))
    const bridge = yield* Effect.acquireRelease(
      Effect.sync(() => attachBridge(worker, context.signal, batch, logs, limits, calls, end)),
      (attached) => Effect.sync(() => attached.detach()),
    )
    const { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs } = limits
    const { revision, descriptors } = invocation.tools
    const held = revision !== undefined && heldRevisions.get(worker) === revision
    const start: HostMessage = {
      type: "start",
      source: options.code,
      ...(snapshot.length ? { snapshot } : {}),
      ...(revision === undefined ? {} : { revision }),
      ...(held ? {} : { descriptors }),
      limits: { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs },
      bash: context.capabilities?.("bash") === true,
    }
    // A descriptor schema that cannot be cloned fails this invocation only.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    const posted = yield* Effect.exit(Effect.try({ try: () => worker.postMessage(start), catch: (cause) => cause }))
    if (Exit.isFailure(posted)) end({ kind: "failed", message: `Code runtime could not start: ${errorMessage(Cause.squash(posted.cause))}` })
    // A guest that fails to prepare the runtime crashes, and the pool retires its Worker.
    else if (revision !== undefined && !held) heldRevisions.set(worker, revision)
    // The one deadline starts once the program is handed over, so queued time
    // never counts and a Worker that never starts is still bounded.
    const finish = yield* Effect.promise(() => finished.promise).pipe(Effect.timeoutOrElse({
      duration: options.timeoutMs,
      orElse: () => Effect.sync(() => endingOf({ kind: "timeout" })),
    }))
    const { ended } = finish
    verdict = verdictOf(ended)
    const returned = ended.kind === "result" && ended.ending === "returned" ? ended : undefined
    const outcome = ended.kind === "result" ? ended.outcome : ended.kind === "interrupted" ? "interrupted" : "error"
    // A program that the heap watchdog stopped, or whose runtime crashed, has
    // no result of its own, so its output and logs are what the host retained.
    const sections = returned?.sections ?? {
      ...ended.kind === "result"
        ? failure("ExecutionFailure", ended.sections.failure ?? "", logs)
        : ended.kind === "timeout"
          ? failure("TimeoutExceeded", `Execution timed out after ${options.timeoutMs}ms.`, logs)
          : failure("ExecutionFailure", ended.kind === "interrupted" ? "Execution was interrupted by the user." : ended.message, logs),
      ...(state ? { notes: "The variables and store() changes of this script were not saved." } : {}),
    }
    const { text, ...recovery } = resultText(sections, finish, outcome, { outputTokens: options.outputTokens, diagnosticTokens: limits.maxDiagnosticTokens })
    const images = bridge.images()
    const writes = returned?.writes
    if (returned?.variables) logVariables(returned.variables, invocation.parentToolUseId)
    return {
      outcome,
      ...(images.length === 0 ? { content: text } : {
        content: [{ type: "text", text }, ...images.map(({ image }) => image)],
        imageCalls: images.map(({ toolUseId }) => toolUseId),
      }),
      ...(state && writes ? { reserveToolState: () => state.reserve(writes), toolStateOutlivesError: true } : {}),
      ...recovery,
    } satisfies ToolResult
  }))
}
