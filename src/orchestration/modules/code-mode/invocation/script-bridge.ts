import { Effect, Exit, Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { probeLoopUnit } from "../../../../infra/diagnostics/event-loop-lag.js"
import { asRecord } from "../../../../infra/guards/record.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { directCodeModeOutput, type ScriptFunction } from "../../../agent-runtime/tools/types.js"
import type { CodeModeLimits } from "../limits.js"
import { callInput, type ExecuteCall } from "../script/script-calls.js"
import { GuestMessageSchema, type CallReply, type GuestMessage, type HostMessage } from "./invocation-protocol.js"
import type { LogMirror } from "./log-mirror.js"
import type { Ended } from "./result-text.js"
import type { SuspendedShare } from "./suspended-bytes.js"
import type { InvocationWorker } from "./worker-pool.js"

const log = Log.create({ service: "code-mode" })

/** The whole state of a suspended script, and how long the guest took to answer the request for it. */
interface Suspension {
  readonly state: Uint8Array<ArrayBuffer>
  readonly ms: number
}

/** The bytes of one step of a copy, which take far less than one task slice. */
const COPY_STEP_BYTES = 4 * 1024 * 1024

function* copyWork(bytes: Uint8Array): Generator<void, Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(bytes.byteLength)
  for (let start = 0; start < bytes.byteLength; start += COPY_STEP_BYTES) {
    if (start > 0) yield
    copy.set(bytes.subarray(start, start + COPY_STEP_BYTES), start)
  }
  return copy
}

type ImagePart = Extract<LlmToolOutputPart, { type: "image" }>

/** Answers the calls of one script through its nested batch and accounts their
 *  results, on every Worker that the script runs on. It holds each reply until
 *  the script took it, so a reply that finds the script suspended, or that
 *  crosses its suspension, reaches it on its next Worker (ARCH-TOOLS-081). It
 *  encodes what the batch's dispatcher resolved and never resolves a name
 *  itself: a name that resolved to no tool of this invocation's callable map is
 *  `unresolved`. A tool whose encoding states how the script receives it
 *  resolves to its value or rejects; any other tool resolves to the
 *  `{ outcome, content }` envelope. The images of every call go to the code
 *  result, because a script receives text and data only.
 *
 *  A planned replacement moves a held command to the background and then
 *  interrupts the turn. An answer in that window would let the script run its
 *  next step while the command still runs, so from the moved result on the
 *  bridge answers and dispatches nothing, and the interrupt or the script's
 *  deadline ends the invocation (ARCH-TOOLS-074). */
export function createBridge({ batch, functions, logs, limits, share, calls, over, end, scriptId }: {
  readonly batch: NestedToolDispatchBatch
  /** The functions that only scripts call, whose `callSummary` names a call in the call list. */
  readonly functions: ReadonlyMap<string, ScriptFunction>
  readonly logs: LogMirror
  readonly limits: CodeModeLimits
  /** Holds the bytes of the script's state from the request for it on. */
  readonly share: SuspendedShare
  /** Receives every call that the script makes. */
  readonly calls: ExecuteCall[]
  /** Aborts once the script ended. */
  readonly over: AbortSignal
  readonly end: (ended: Ended) => void
  /** Names the script in the records. */
  readonly scriptId: string
}) {
  /** The Worker that the script runs on; absent while it is suspended. */
  let worker: InvocationWorker | undefined
  let replacing = false
  /** The replies that the script did not take yet, by call, with the bytes of their results and data and what records
   *  that the script took one. The images stay for the script's result. */
  const untaken = new Map<string, { readonly answer: CallReply; readonly bytes: number; readonly onTaken: () => void }>()
  /** The calls that count toward the limit on nested calls. */
  let countedCalls = 0
  let heldBytes = 0
  /** The messages of the calls that failed with an error of their own fields, as the script reads them. The engine gives
   *  such an error no kind, so its text at the end of the script tells that a call stopped it. */
  const callErrors = new Set<string>()
  let replied = Promise.withResolvers<void>()
  let refusedForSize = false
  /** Records the first time that a size limit keeps the script on its Worker. `bytes` is absent when nothing was left to ask for. */
  const refuseForSize = (maxBytes: number, bytes?: number): void => {
    if (refusedForSize) return log.debug("script kept its Worker", { toolUseId: scriptId, bytes })
    refusedForSize = true
    log.info("script kept its Worker, because its state is too large to suspend", { toolUseId: scriptId, bytes, maxBytes, limit: maxBytes < limits.maxSuspendedBytes ? "service" : "script" })
  }
  const collected: { readonly index: number; readonly toolUseId: string; readonly images: readonly ImagePart[] }[] = []
  const post = (to: InvocationWorker, key: string, answer: CallReply): void => {
    // The Worker gets a copy of the data, because the untaken reply stays the one that a later Worker would get.
    if (answer.kind === "value" && answer.data) {
      const { bytes } = answer.data
      void runInTaskSlices("code-mode-reply-copy", copyWork(bytes)).then((copy) => {
        if (worker !== to || !untaken.has(key)) return
        to.postMessage({ type: "call-result", key, reply: { ...answer, data: { bytes: copy } } } satisfies HostMessage, { transfer: [copy.buffer] })
      }).catch((error: unknown) => end({ kind: "failed", message: `Code runtime failed: ${errorMessage(error)}` }))
      return
    }
    // The post clones the whole result on this thread, which takes several
    // milliseconds for a result of some megabytes, so it is a probed loop unit.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    probeLoopUnit("code-mode", "call-result-post", () => to.postMessage({ type: "call-result", key, reply: answer } satisfies HostMessage))
  }
  const reply = (key: string, answer: CallReply, bytes = 0, onTaken = (): void => {}): void => {
    if (over.aborted || replacing) return
    untaken.set(key, { answer, bytes, onTaken })
    if (worker) post(worker, key, answer)
    replied.resolve()
  }
  // The batch's close propagates the refusal to the turn. Do not let guest
  // code catch it as a tool error and issue more calls.
  const recordRefused = ({ message }: PersistenceWriteRefused): void => end({ kind: "failed", message })
  const tooLarge = `exceeded the ${limits.maxAggregateResultBytes}-byte aggregate limit. Process fewer or smaller`
  const call = ({ key, name, input, data, scriptFunction, uncounted }: Extract<GuestMessage, { type: "call" }>): void => {
    if (!uncounted) countedCalls += 1
    const summary = scriptFunction && functions.get(name)?.callSummary
    const made: ExecuteCall = { tool: name, input: callInput(summary ? summary(asRecord(input) ?? {}) : input), status: "running" }
    const index = calls.push(made) - 1
    const sentBytes = data?.bytes.byteLength ?? 0
    if (heldBytes + sentBytes > limits.maxAggregateResultBytes) {
      made.status = "error"
      return reply(key, { kind: "refused", message: `The data of the running calls ${tooLarge} data at a time.` })
    }
    heldBytes += sentBytes
    /** What the call holds for its reply, from its own reservation until the script took the reply. */
    let held = 0
    const hold = (bytes: number): string | undefined => {
      if (heldBytes - held + bytes > limits.maxAggregateResultBytes) return `Nested tool results ${tooLarge} results at a time.`
      heldBytes += bytes - held
      held = bytes
      return undefined
    }
    void Effect.runPromise(batch.execute(name, input, scriptFunction, { ...(data ? { data } : {}), reserveReply: hold })).finally(() => { heldBytes -= sentBytes }).then(({ result, tool, toolUseId, settle }) => {
      const settled = (refused?: string): void => {
        if (settle) void Effect.runPromise(Effect.match(settle(refused), { onSuccess: () => {}, onFailure: recordRefused }))
      }
      if (tool === undefined) {
        made.status = "error"
        return reply(key, scriptFunction ? { kind: "refused", message: `${name}() is not available to this agent.` } : { kind: "unresolved" })
      }
      const encoded = (tool.codeModeOutput ?? directCodeModeOutput).encode(result)
      const failed = encoded.script === undefined ? encoded.outcome !== "ok" : encoded.script === "reject"
      if (!scriptFunction) made.tool = tool.name
      made.status = encoded.script === "withhold" ? "moved" : result.outcome === "interrupted" ? "interrupted" : failed ? "error" : "completed"
      if (over.aborted || replacing) return
      if (encoded.script === "withhold") {
        replacing = true
        untaken.clear()
        log.info("script held for a planned replacement", { toolUseId, unsettledCalls: batch.unsettled().length })
        return
      }
      const images = typeof result.content === "string" ? [] : result.content.flatMap((part) => part.type === "image" ? [part] : [])
      const bytes = Buffer.byteLength(encoded.content, "utf8") + (result.data?.bytes.byteLength ?? 0)
      const imageBytes = images.reduce((total, image) => total + Buffer.byteLength(image.data, "utf8"), 0)
      const refusal = hold(bytes + imageBytes)
      if (refusal !== undefined) {
        hold(0)
        made.status = "error"
        settled(refusal)
        return reply(key, { kind: "refused", message: refusal })
      }
      if (encoded.script === "reject" && result.errorFields) callErrors.add(`Error: ${redactSecrets(encoded.content)}`)
      if (images.length > 0 && toolUseId !== undefined) collected.push({ index, toolUseId, images })
      const answer: CallReply = encoded.script === undefined ? { kind: "ok", outcome: encoded.outcome, content: encoded.content }
        : encoded.script === "reject" ? { kind: "refused", message: encoded.content || `Tool '${tool.name}' failed.`, ...(result.errorFields ? { fields: result.errorFields } : {}) }
        : { kind: "value", content: encoded.content, json: encoded.script === "json", ...(result.data ? { data: result.data } : {}) }
      reply(key, answer, bytes, settled)
    }, (error: unknown) => {
      if (error instanceof PersistenceWriteRefused) return recordRefused(error)
      hold(0)
      made.status = "error"
      reply(key, { kind: "refused", message: `Tool '${name}' failed: ${errorMessage(error)}` })
    })
  }
  return {
    /** The accepted images in invocation order, each with the call that made it. */
    images: () => collected.toSorted((left, right) => left.index - right.index).flatMap(({ images, toolUseId }) => images.map((image) => ({ image, toolUseId }))),

    /** The calls that the script made and that count toward the limit on nested calls. */
    countedCalls: () => countedCalls,

    /** Settles when a reply exists that the script did not take. */
    async untaken(): Promise<void> {
      if (untaken.size > 0) return
      replied = Promise.withResolvers()
      await replied.promise
    },

    /** Connects the script to the Worker that it runs on from now until `detach`. `onStarted` hears that the guest
     *  confirmed the start. */
    attach(to: InvocationWorker, onStarted: () => void) {
      const suspended = Promise.withResolvers<Suspension>()
      /** The bytes that the open request for the state allows, or 0 when the guest answered every request. */
      let askedBytes = 0
      let askedAt = 0
      const onMessage = (event: MessageEvent): void => {
        const decoded = Schema.decodeUnknownExit(GuestMessageSchema)(event.data)
        if (Exit.isFailure(decoded)) return end({ kind: "failed", message: "Code runtime failed: it sent a malformed message." })
        const message = decoded.value
        switch (message.type) {
          case "log": return logs.receive(message.lines, message.dropped, message.droppedTail)
          case "text": return logs.receiveTexts(message.lines, message.dropped)
          case "started": return onStarted()
          case "call": return replacing ? undefined : call(message)
          case "taken": {
            const taken = untaken.get(message.key)
            if (taken === undefined) return
            untaken.delete(message.key)
            heldBytes -= taken.bytes
            return taken.onTaken()
          }
          case "waiting": {
            // A reply on its way ends the wait. An open request reaches the guest in this wait.
            if (untaken.size > 0 || askedBytes > 0) return
            askedBytes = share.reserve(limits.maxSuspendedBytes)
            if (askedBytes === 0) return refuseForSize(0)
            askedAt = performance.now()
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
            return to.postMessage({ type: "suspend", maxBytes: askedBytes } satisfies HostMessage)
          }
          case "suspended": {
            share.hold(message.state.byteLength)
            return suspended.resolve({ state: message.state, ms: performance.now() - askedAt })
          }
          case "kept": {
            const maxBytes = askedBytes
            askedBytes = 0
            share.hold(0)
            if (message.bytes !== undefined) return refuseForSize(maxBytes, message.bytes)
            return log.debug("script kept its Worker", { toolUseId: scriptId })
          }
          case "ready": return end({ kind: "failed", message: "Code runtime failed: it reported a reset that no one requested." })
          case "result": {
            const { type: _type, ...result } = message
            const stoppedByCall = result.sections.failure !== undefined && [...callErrors].some((text) => result.sections.failure?.startsWith(text))
            return end({ kind: "result", ...result, ...(stoppedByCall ? { toolFailure: true } : {}) })
          }
        }
      }
      const onError = (event: ErrorEvent): void => end({ kind: "failed", message: `Code runtime failed: ${event.message || "it reported no cause"}` })
      const onClose = (): void => end({ kind: "failed", message: "Code runtime failed: its Worker ended before it answered." })
      to.addEventListener("message", onMessage)
      to.addEventListener("error", onError)
      to.addEventListener("close", onClose)
      return {
        suspended: suspended.promise,
        /** Sends the replies that the script did not take, and from now on each new one. Call it after the start. */
        open(): void {
          worker = to
          for (const [key, { answer }] of untaken) post(to, key, answer)
        },
        detach(): void {
          worker = undefined
          to.removeEventListener("message", onMessage)
          to.removeEventListener("error", onError)
          to.removeEventListener("close", onClose)
        },
      }
    },
  }
}
