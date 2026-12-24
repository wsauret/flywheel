import { Effect, Exit, Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { probeLoopUnit } from "../../../../infra/diagnostics/event-loop-lag.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js"
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { directCodeModeOutput } from "../../../agent-runtime/tools/types.js"
import type { CodeModeLimits } from "../limits.js"
import { callInput, type ExecuteCall } from "../script/script-calls.js"
import { GuestMessageSchema, type CallReply, type HostMessage } from "./invocation-protocol.js"
import type { LogMirror } from "./log-mirror.js"
import type { Ended } from "./result-text.js"
import type { InvocationWorker } from "./worker-pool.js"

const log = Log.create({ service: "code-mode" })

type ImagePart = Extract<LlmToolOutputPart, { type: "image" }>

/** Answers the guest's calls through the nested batch and accounts their
 *  results. The bridge encodes what the batch's dispatcher resolved and never
 *  resolves a name itself: a name that resolved to no tool of this
 *  invocation's callable map is `unresolved`. A tool whose encoding states how
 *  the script receives it resolves to its value or rejects; any other tool
 *  resolves to the `{ outcome, content }` envelope. The images of every call
 *  go to the code result, because a script receives text and data only.
 *
 *  A planned replacement moves a held command to the background and then
 *  interrupts the turn. An answer in that window would let the script run its
 *  next step while the command still runs, so from the moved result on the
 *  bridge answers and dispatches nothing, and the interrupt or the script's
 *  deadline ends the invocation (ARCH-TOOLS-074). */
export function attachBridge({ worker, batch, logs, limits, calls, end, onStarted }: {
  readonly worker: InvocationWorker
  readonly batch: NestedToolDispatchBatch
  readonly logs: LogMirror
  readonly limits: CodeModeLimits
  /** Receives every call that the script makes. */
  readonly calls: ExecuteCall[]
  readonly end: (ended: Ended) => void
  /** The guest confirmed that the program starts. */
  readonly onStarted: () => void
}) {
  let closed = false
  let replacing = false
  // The bytes of the results that the script did not take yet, by call. The images stay for the script's result.
  const untaken = new Map<number, number>()
  let heldBytes = 0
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
    const made: ExecuteCall = { tool: name, input: callInput(input), status: "running" }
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
      const bytes = Buffer.byteLength(encoded.content, "utf8")
      const imageBytes = images.reduce((total, image) => total + Buffer.byteLength(image.data, "utf8"), 0)
      if (heldBytes + bytes + imageBytes > limits.maxAggregateResultBytes) {
        return reply(id, { kind: "refused", message: `Nested tool results exceeded the ${limits.maxAggregateResultBytes}-byte aggregate limit. Process fewer or smaller results at a time.` })
      }
      heldBytes += bytes + imageBytes
      untaken.set(id, bytes)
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
    if (message.type === "log") return logs.receive(message.lines, message.dropped, message.droppedTail)
    if (message.type === "text") return logs.receiveTexts(message.lines, message.dropped)
    if (message.type === "started") return onStarted()
    if (message.type === "taken") {
      heldBytes -= untaken.get(message.id) ?? 0
      untaken.delete(message.id)
      return
    }
    if (message.type === "call") return replacing ? undefined : call(message.id, message.name, message.input)
    if (message.type === "ready") return end({ kind: "failed", message: "Code runtime failed: it reported a reset that no one requested." })
    const { type: _type, ...result } = message
    end({ kind: "result", ...result })
  }
  const onError = (event: ErrorEvent): void => end({ kind: "failed", message: `Code runtime failed: ${event.message || "it reported no cause"}` })
  const onClose = (): void => end({ kind: "failed", message: "Code runtime failed: its Worker ended before it answered." })
  worker.addEventListener("message", onMessage)
  worker.addEventListener("error", onError)
  worker.addEventListener("close", onClose)
  return {
    /** The accepted images in invocation order, each with the call that made it. */
    images: () => collected.toSorted((left, right) => left.index - right.index).flatMap(({ images, toolUseId }) => images.map((image) => ({ image, toolUseId }))),
    detach(): void {
      closed = true
      worker.removeEventListener("message", onMessage)
      worker.removeEventListener("error", onError)
      worker.removeEventListener("close", onClose)
    },
  }
}
