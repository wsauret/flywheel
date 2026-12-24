import { Effect, Exit, Redacted, Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { probeLoopUnit } from "../../../../infra/diagnostics/event-loop-lag.js"
import { asRecord } from "../../../../infra/guards/record.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js"
import { cutCallText } from "../../../agent-runtime/background-execution/command-end.js"
import type { NestedCallCrossing, NestedToolDispatchBatch, OpenNestedCall } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { directCodeModeOutput, type BoundedStringCodeModeOutput, type CallData, type ReplyCancel, type ReplyStream, type SavedWork, type ScriptFunction, type ToolResult } from "../../../agent-runtime/tools/types.js"
import type { CodeModeLimits } from "../limits.js"
import { callInput, type ExecuteCall } from "../script/script-calls.js"
import { GuestMessageSchema, type CallReply, type GuestMessage, type HostMessage, type WireCallData } from "./invocation-protocol.js"
import type { LogMirror } from "./log-mirror.js"
import type { CallState, SavedScriptFile, SnapshotHeader } from "./script-snapshot.js"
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

/** A reply as the bridge holds it. Header values cross to the Worker only in the message itself. */
type HeldReply = Exclude<CallReply, { kind: "value" }> | (Omit<Extract<CallReply, { kind: "value" }>, "data"> & { readonly data?: CallData })

/** The data that the guest sent, as the tool of the call gets it. */
const heldData = ({ bytes, headers }: WireCallData): CallData => ({ bytes, ...(headers ? { headers: Redacted.make(headers) } : {}) })

/** One call that still runs, or whose streamed reply the script did not read to its end. */
interface RunningCall {
  readonly made: ExecuteCall
  readonly canceled: AbortController
  /** Gives the next part of a streamed reply, from the head on. */
  next?: () => Promise<ToolResult>
  /** The key of its latest reply. */
  latest: string
  /** The bytes of the parts of whole reads, which count until the read ends. */
  wholeBytes: number
  /** The call ended. A read after that gets why, such as the time limit of the request. */
  settled?: true
  /** Settles once the call ended and its record is stored, so the batch counts it no more. */
  ended?: Promise<void>
}

/** What becomes of an open call after the replacement, and the data of its answer. */
interface CallLeft {
  readonly state: CallState
  readonly bytes?: Uint8Array<ArrayBuffer>
}

type CallMessage = Extract<GuestMessage, { type: "call" }>

/** One call whose answer the script did not take yet. */
interface AskedCall extends Pick<CallMessage, "name" | "input" | "scriptFunction"> {
  /** Its place in the call list. */
  readonly index: number
  /** Whether the script sent data beside the input, and whether that data holds anything, which only the host has. */
  readonly data: "none" | "empty" | "held"
  /** The call in the nested batch. Absent for a call that came after the stop, which waits for the next build. */
  nested?: OpenNestedCall
  /** The call's command, once a planned replacement released it from the call or an earlier one handed it over. */
  processId?: string
  /** Settles once the call has its answer, or once its command moved. */
  settled?: Promise<void>
  /** The batch gave the result of the call, so a call that the stop cut runs no more and stores no success. */
  joined?: true
}

/** What an earlier build left of the calls of a saved script. */
type RestoredCalls = Pick<SavedWork, "commandEnd" | "commandTaken" | "stopCommand"> & Pick<SnapshotHeader, "countedCalls" | "callErrors" | "images" | "waiting"> & Pick<SavedScriptFile, "data">

/** What a save states of the calls: for the file what becomes of each one, and what the script waits for. */
type SavedCalls = Pick<SnapshotHeader, "countedCalls" | "callErrors" | "images" | "waiting"> & Pick<SavedScriptFile, "data">

type Encoded = ReturnType<BoundedStringCodeModeOutput["encode"]>

function replyOf(encoded: Encoded, { data, errorFields }: ToolResult, name: string): HeldReply {
  if (encoded.script === undefined) return { kind: "ok", outcome: encoded.outcome, content: encoded.content }
  if (encoded.script === "reject") return { kind: "refused", message: encoded.content || `Tool '${name}' failed.`, ...(errorFields ? { fields: errorFields } : {}) }
  return { kind: "value", content: encoded.content, json: encoded.script === "json", ...(data ? { data } : {}) }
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
 *  A planned replacement stops the script before it moves a held command to
 *  the background, so no script reads the move as its command's result
 *  (ARCH-TOOLS-030, ARCH-TOOLS-074). From the stop on the bridge starts no
 *  call and gives the script only what lets the engine suspend it, and
 *  `save` states what becomes of each open call (ARCH-TOOLS-090). */
export function createBridge({ batch, functions, logs, limits, share, calls, over, end, scriptId, isShell, liveCommand, restored }: {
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
  /** Whether the tool of this name runs a shell command, which crosses a replacement by itself. */
  readonly isShell: (name: string) => boolean
  /** The running command of a nested call, once its session tracks it. */
  readonly liveCommand: (toolUseId: string) => string | undefined
  readonly restored?: RestoredCalls | undefined
}) {
  /** The Worker that the script runs on; absent while it is suspended. */
  let worker: InvocationWorker | undefined
  let stopping = false
  /** The replies that the script did not take yet, by call, with the bytes of their results and data and what records
   *  that the script took one. The images stay for the script's result. */
  const untaken = new Map<string, { readonly answer: HeldReply; readonly bytes: number; readonly onTaken?: (() => void) | undefined }>()
  const running = new Map<string, RunningCall>()
  const asked = new Map<string, AskedCall>()
  /** The calls that count toward the limit on nested calls. */
  let countedCalls = restored?.countedCalls ?? 0
  let heldBytes = 0
  /** The messages of the calls that failed with an error of their own fields, as the script reads them. The engine gives
   *  such an error no kind, so its text at the end of the script tells that a call stopped it. */
  const callErrors = new Set<string>(restored?.callErrors)
  let replied = Promise.withResolvers<void>()
  let refusedForSize = false
  /** Records the first time that a size limit keeps the script on its Worker. `bytes` is absent when nothing was left to ask for. */
  const refuseForSize = (maxBytes: number, bytes?: number): void => {
    if (refusedForSize) return log.debug("script kept its Worker", { toolUseId: scriptId, bytes })
    refusedForSize = true
    log.info("script kept its Worker, because its state is too large to suspend", { toolUseId: scriptId, bytes, maxBytes, limit: maxBytes < limits.maxSuspendedBytes ? "service" : "script" })
  }
  const collected: { readonly index: number; readonly toolUseId: string; readonly images: readonly ImagePart[] }[] = [...restored?.images ?? []]
  const askForState = (to: InvocationWorker): void => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    to.postMessage({ type: "suspend", maxBytes: limits.maxSuspendedBytes, force: true } satisfies HostMessage)
  }
  const post = (to: InvocationWorker, key: string, held: HeldReply): void => {
    // The Worker gets a copy of the data, because the untaken reply stays the one that a later Worker would get.
    if (held.kind === "value" && held.data) {
      const { data: { bytes, headers }, ...answer } = held
      void runInTaskSlices("code-mode-reply-copy", copyWork(bytes)).then((copy) => {
        if (worker !== to || !untaken.has(key)) return
        to.postMessage({ type: "call-result", key, reply: { ...answer, data: { bytes: copy, ...(headers ? { headers: Redacted.value(headers) } : {}) } } } satisfies HostMessage, { transfer: [copy.buffer] })
      }).catch((error: unknown) => end({ kind: "failed", message: `Code runtime failed: ${errorMessage(error)}` }))
      return
    }
    const answer: CallReply = held.kind === "value" ? { kind: held.kind, content: held.content, json: held.json } : held
    // The post clones the whole result on this thread, which takes several
    // milliseconds for a result of some megabytes, so it is a probed loop unit.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    probeLoopUnit("code-mode", "call-result-post", () => to.postMessage({ type: "call-result", key, reply: answer } satisfies HostMessage))
  }
  /** The calls inside another host function, without whose answers the engine cannot suspend the script. */
  const blocking = new Set<string>()
  const reply = (key: string, answer: HeldReply, bytes = 0, onTaken?: () => void): void => {
    if (over.aborted) return
    untaken.set(key, { answer, bytes, onTaken })
    if (worker && (!stopping || blocking.has(key))) post(worker, key, answer)
    replied.resolve()
  }
  /** Forgets a reply that the script took, or never will. */
  const drop = (key: string): (() => void) | undefined => {
    const held = untaken.get(key)
    if (held === undefined) return undefined
    untaken.delete(key)
    heldBytes -= held.bytes
    return held.onTaken
  }
  const noteCallError = ({ content }: Encoded, fields: ToolResult["errorFields"]): void => {
    if (fields) callErrors.add(`${fields["name"] ?? "Error"}: ${redactSecrets(content)}`)
  }
  const releaseWhole = (call: RunningCall): void => {
    heldBytes -= call.wholeBytes
    call.wholeBytes = 0
  }
  /** Ends a call from which the script gets no further reply. */
  const cancel = (key: string, reason: ReplyCancel): void => {
    const call = running.get(key)
    if (call === undefined || call.canceled.signal.aborted) return
    running.delete(key)
    drop(call.latest)
    releaseWhole(call)
    asked.delete(key)
    call.canceled.abort(reason)
  }
  /** Ends the calls whose reply the script reads in parts, once it can read no more of them. */
  const endStreams = (except: (call: RunningCall) => boolean = () => false): void => {
    for (const [key, call] of running) {
      if (call.next === undefined || except(call)) continue
      if (!call.settled) call.made.status = "completed"
      cancel(key, "unread")
    }
  }
  const pull = async ({ key, part, whole }: Extract<GuestMessage, { type: "pull" }>): Promise<void> => {
    // The guest reads no stream that ended or that it canceled, but its message can cross the end of the script.
    const call = running.get(key)
    if (call?.next === undefined) return
    call.latest = part
    blocking.add(part)
    const result = await call.next()
    // The program can end as soon as it has the last part, and the call must not count as running then.
    if (result.data === undefined) await call.ended
    if (call.canceled.signal.aborted) return
    if (result.data === undefined) {
      running.delete(key)
      releaseWhole(call)
    }
    const encoded = directCodeModeOutput.encode(result)
    const bytes = result.data?.bytes.byteLength ?? 0
    if (heldBytes + bytes > limits.maxAggregateResultBytes) {
      const refusal: ToolResult = {
        outcome: "error", errorFields: { name: "TypeError" },
        content: `The response body passed the ${limits.maxAggregateResultBytes}-byte limit of data that a script holds at a time. Read it in chunks from response.body, or save a large download with a shell command.`,
      }
      const refused = directCodeModeOutput.encode(refusal)
      noteCallError(refused, refusal.errorFields)
      cancel(key, "too-large")
      await call.ended
      return reply(part, replyOf(refused, refusal, call.made.tool))
    }
    heldBytes += bytes
    if (whole) call.wholeBytes += bytes
    if (encoded.script === "reject") noteCallError(encoded, result.errorFields)
    reply(part, replyOf(encoded, result, call.made.tool), whole ? 0 : bytes)
  }
  // The batch's close propagates the refusal to the turn. Do not let guest
  // code catch it as a tool error and issue more calls.
  const recordRefused = ({ message }: PersistenceWriteRefused): void => end({ kind: "failed", message })
  const tooLarge = `exceeded the ${limits.maxAggregateResultBytes}-byte aggregate limit. Process fewer or smaller`
  const call = (message: CallMessage): void => {
    const { key, name, input, data, scriptFunction, uncounted } = message
    if (!uncounted) countedCalls += 1
    if (message.blocking) blocking.add(key)
    const summary = scriptFunction && functions.get(name)?.callSummary
    const made: ExecuteCall = { tool: name, input: callInput(summary ? summary(asRecord(input) ?? {}) : input), status: "running" }
    const index = calls.push(made) - 1
    const known: AskedCall = { name, input, ...(scriptFunction ? { scriptFunction } : {}), index, data: data === undefined ? "none" : data.bytes.byteLength === 0 && !data.headers?.length ? "empty" : "held" }
    asked.set(key, known)
    if (stopping && !message.blocking) return
    dispatch(message, known, made)
  }
  /** Runs one call through the batch. `reconnects` waits again for the child of a call that an earlier build made. */
  const dispatch = ({ key, name, input, data, scriptFunction }: Pick<CallMessage, "key" | "name" | "input" | "data" | "scriptFunction">, known: AskedCall, made: ExecuteCall, reconnects?: NestedCallCrossing["reconnects"]): void => {
    const { index } = known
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
    const live: RunningCall = { made, canceled: new AbortController(), latest: key, wholeBytes: 0 }
    running.set(key, live)
    const stream: ReplyStream = {
      canceled: live.canceled.signal,
      open: (head, next) => {
        if (live.canceled.signal.aborted) return
        live.next = next
        reply(key, replyOf(directCodeModeOutput.encode(head), head, name))
      },
    }
    live.ended = Effect.runPromise(batch.execute(name, input, scriptFunction, { ...(data ? { data: heldData(data) } : {}), reserveReply: hold, stream }, { opened: (nested) => { known.nested = nested }, ...(reconnects ? { reconnects } : {}) })).finally(() => {
      live.settled = true
      if (!live.next) running.delete(key)
      heldBytes -= sentBytes
    }).then(({ result, tool, toolUseId, settle }) => {
      known.joined = true
      const settled = (refused?: string): void => {
        if (settle) void Effect.runPromise(Effect.match(settle(refused), { onSuccess: () => {}, onFailure: recordRefused }))
      }
      if (tool === undefined) {
        made.status = "error"
        return reply(key, scriptFunction ? { kind: "refused", message: String(result.content) } : { kind: "unresolved" })
      }
      const encoded = (tool.codeModeOutput ?? directCodeModeOutput).encode(result)
      const failed = encoded.script === undefined ? encoded.outcome !== "ok" : encoded.script === "reject"
      if (!scriptFunction) made.tool = tool.name
      made.status = encoded.script === "withhold" ? "moved" : result.outcome === "interrupted" ? "interrupted" : failed ? "error" : "completed"
      // The script has its answer already, or wants none.
      if (over.aborted || live.next || live.canceled.signal.aborted) return
      // The command goes on in the background. Its real end answers the call.
      if (encoded.script === "withhold") {
        const moved = toolUseId === undefined ? undefined : liveCommand(toolUseId)
        if (moved !== undefined) known.processId = moved
        return
      }
      // The stop cut the call, so `save` decides what becomes of it.
      if (stopping && result.outcome === "interrupted") return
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
      if (encoded.script === "reject") noteCallError(encoded, result.errorFields)
      if (images.length > 0 && toolUseId !== undefined) collected.push({ index, toolUseId, images })
      reply(key, replyOf(encoded, result, tool.name), bytes, settle ? settled : undefined)
    }, (error: unknown) => {
      if (error instanceof PersistenceWriteRefused) return recordRefused(error)
      hold(0)
      made.status = "error"
      reply(key, { kind: "refused", message: `Tool '${name}' failed: ${errorMessage(error)}` })
    })
    known.settled = live.ended
  }

  /** Gives the script the real end of a command that crossed a replacement. Its row holds the end until the script took it. */
  const awaitCommand = async (key: string, processId: string, made: ExecuteCall, { commandEnd, commandTaken, stopCommand }: RestoredCalls): Promise<void> => {
    const stop = (): void => { if (!stopping) stopCommand(processId) }
    over.addEventListener("abort", stop, { once: true })
    const { content, script } = await commandEnd(processId)
    over.removeEventListener("abort", stop)
    made.status = script === "reject" ? "error" : "completed"
    log.debug("a command that crossed a replacement answered its script", { toolUseId: scriptId, processId, script })
    const taken = (): void => commandTaken(processId)
    if (script === "reject") return reply(key, { kind: "refused", message: content }, 0, taken)
    heldBytes += Buffer.byteLength(content, "utf8")
    reply(key, { kind: "value", content, json: true }, Buffer.byteLength(content, "utf8"), taken)
  }

  /** Whether the calls of a saved script are taken up, which its first start here allows. */
  let begun = restored === undefined
  /** Takes up each open call where the earlier build left it. The host answers every one, so the engine only waits. */
  const restore = (from: RestoredCalls): void => {
    const data = from.data.values()
    for (const { key, index, name, input, scriptFunction, emptyData, state } of from.waiting) {
      const form = scriptFunction ? { scriptFunction } : {}
      const known: AskedCall = { name, input, ...form, index, data: emptyData ? "empty" : "none" }
      const made = calls[index]
      if (made === undefined) throw new Error("the saved script waits for a call that it did not make")
      asked.set(key, known)
      switch (state.kind) {
        case "answered": {
          const answer = state.reply
          const kept = state.data && data.next().value
          const bytes = (answer.kind === "value" || answer.kind === "ok" ? Buffer.byteLength(answer.content, "utf8") : 0) + (kept?.byteLength ?? 0)
          heldBytes += bytes
          reply(key, answer.kind === "value" ? { kind: answer.kind, content: answer.content, json: answer.json, ...(kept ? { data: heldData({ bytes: kept, ...(state.data?.headers ? { headers: state.data.headers } : {}) }) } : {}) } : answer, bytes)
          break
        }
        case "command": {
          known.processId = state.processId
          known.settled = awaitCommand(key, state.processId, made, from)
          break
        }
        case "child": {
          dispatch({ key, name, input, ...form }, known, made, { toolUseId: state.toolUseId, childSessionId: state.sessionId })
          break
        }
        case "start":
        case "repeat": {
          made.status = "running"
          dispatch({ key, name, input, ...(emptyData ? { data: { bytes: new Uint8Array(0), headers: [] } } : {}), ...form }, known, made)
          break
        }
        case "cut": {
          made.status = "interrupted"
          reply(key, { kind: "refused", message: cutCallText(name) })
        }
      }
    }
  }
  /** What becomes of one open call after the replacement, with the data of its answer. The host decides it, never the
   *  interpreter. */
  const stateOf = (key: string, { data, nested, processId, joined }: AskedCall): CallLeft => {
    if (processId !== undefined) return { state: { kind: "command", processId } }
    const childSessionId = nested?.childSessionId()
    if (nested && childSessionId !== undefined) return { state: { kind: "child", sessionId: childSessionId, toolUseId: nested.toolUseId } }
    const answer = running.get(key)?.next ? undefined : untaken.get(key)?.answer
    if (answer?.kind === "value" && answer.data) {
      const { data: { bytes, headers }, ...kept } = answer
      return { bytes, state: { kind: "answered", reply: kept, data: { bytes: bytes.byteLength, ...(headers ? { headers: Redacted.value(headers) } : {}) } } }
    }
    if (answer) return { state: { kind: "answered", reply: answer.kind === "value" ? { kind: answer.kind, content: answer.content, json: answer.json } : answer } }
    if (data === "held") return { state: { kind: "cut" } }
    if (nested?.started() !== true) return { state: { kind: "start" } }
    return { state: { kind: joined && nested.repeats() ? "repeat" : "cut" } }
  }
  return {
    /** Takes up the calls of a saved script, once this build's engine accepted its state. A state that it refuses leaves
     *  each call as it was, and so does a stop that came first. Tells whether the calls are taken up. */
    begin(): boolean {
      if (!begun && !stopping && restored) {
        begun = true
        restore(restored)
      }
      return begun
    },

    /** Stops the script for a planned replacement. The engine gives its state as soon as it can, `suspended` of `attach`
     *  settles with it, and the script gets no other answer. */
    stop(): void {
      stopping = true
      if (worker) askForState(worker)
    },

    /** Settles once every open call has its answer, except the ones that go on without this build: a command, a child
     *  session, and a call that did not start. From here on no call starts. */
    async settled(): Promise<void> {
      batch.freeze()
      await Promise.all([...asked].flatMap(([key, { name, nested, settled }]) =>
        settled === undefined || untaken.has(key) || nested?.started() !== true || nested.childSessionId() !== undefined || isShell(name) ? [] : [settled]))
    },

    /** Settles once each call of a running command has left it to its session. */
    async commandsLeft(): Promise<void> {
      await Promise.all([...asked.values()].flatMap(({ name, nested, settled }) => settled !== undefined && nested?.started() === true && isShell(name) ? [settled] : []))
    },

    /** Whether an open call of the stopped script waits for this command, which its session tracks from now on. */
    awaits({ id, toolUseId }: { readonly id: string; readonly toolUseId?: string }): boolean {
      if (!stopping || toolUseId === undefined) return false
      if (!begun) return restored?.waiting.some(({ state }) => state.kind === "command" && state.processId === id) === true
      const known = [...asked.values()].find(({ nested, processId }) => processId === id || nested?.toolUseId === toolUseId)
      if (known === undefined) return false
      known.processId = id
      return true
    },

    /** Counts each answer that waits for the script as taken, because the saved script has it. Call it before the batch
     *  closes, so that the records of these calls say so. */
    keepAnswers(): void {
      for (const [key, held] of untaken) {
        const { nested, processId } = asked.get(key) ?? {}
        if (held.onTaken === undefined || processId !== undefined || nested?.childSessionId() !== undefined) continue
        held.onTaken()
        untaken.set(key, { ...held, onTaken: undefined })
      }
    },

    /** States every open call for the next build. Call it once the batch had its time to close. */
    save(): SavedCalls {
      if (!begun && restored) {
        const { callErrors: errors, images, waiting, data } = restored
        return { countedCalls, callErrors: errors, images, waiting, data }
      }
      const open = [...asked].map(([key, known]) => ({ key, known, ...stateOf(key, known) }))
      return {
        countedCalls, callErrors: [...callErrors], images: collected.map(({ index, toolUseId, images }) => ({ index, toolUseId, images })),
        data: open.flatMap(({ bytes }) => bytes ? [bytes] : []),
        waiting: open.map(({ key, known: { index, name, input, scriptFunction, data }, state }) => ({
          key, index, name, input, state, ...(scriptFunction ? { scriptFunction } : {}), ...(data === "empty" ? { emptyData: true as const } : {}),
        })),
      }
    },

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
      const suspended = Promise.withResolvers<Suspension | { readonly tooLarge: number }>()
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
          case "call": return call(message)
          case "taken": {
            asked.delete(message.key)
            blocking.delete(message.key)
            return drop(message.key)?.()
          }
          case "pull": {
            void pull(message)
            return
          }
          case "cancel": return cancel(message.key, message.aborted ? "aborted" : "unread")
          case "waiting": {
            // A reply on its way ends the wait. An open request reaches the guest in this wait, as the stop's does.
            if (untaken.size > 0 || askedBytes > 0 || stopping) return
            askedBytes = share.reserve(limits.maxSuspendedBytes)
            if (askedBytes === 0) return refuseForSize(0)
            askedAt = performance.now()
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
            return to.postMessage({ type: "suspend", maxBytes: askedBytes } satisfies HostMessage)
          }
          case "suspended": {
            share.hold(message.state.byteLength)
            // The engine suspends no script that can still read a body, so what is open is out of its reach. A head on its
            // way reaches the script on its next Worker.
            endStreams(({ latest }) => untaken.has(latest))
            return suspended.resolve({ state: message.state, ms: performance.now() - askedAt })
          }
          case "kept": {
            const maxBytes = askedBytes
            askedBytes = 0
            share.hold(0)
            if (message.bytes !== undefined && stopping) return suspended.resolve({ tooLarge: message.bytes })
            if (message.bytes !== undefined) return refuseForSize(maxBytes, message.bytes)
            return log.debug("script kept its Worker", { toolUseId: scriptId })
          }
          case "ready": return end({ kind: "failed", message: "Code runtime failed: it reported a reset that no one requested." })
          case "result": {
            const { type: _type, ...result } = message
            // A program that ended reads no more, so its streamed calls end with it and not as calls that it cut.
            if (result.ending === "returned") endStreams()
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
          if (stopping) return askForState(to)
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
