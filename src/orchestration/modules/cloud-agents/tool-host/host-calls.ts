/** The calls that one runtime of the project's computer makes on this machine: their preparation, policy, and execution,
 *  their live output, and the replies that a script reads in parts. */

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { parseBashResultDetails } from "../../../agent-runtime/tools/bash/bash.js"
import { createToolPathReader } from "../../../agent-runtime/tools/files/tool-paths.js"
import type { ReplyCancel, RuntimeToolInput, ToolPathReader, ToolResult } from "../../../agent-runtime/tools/types.js"
import type { Answer, HostMessage } from "../messages/messages.js"
import { asCrossed, type WireCall } from "../messages/values.js"
import type { HostSession } from "./host-session.js"
import { maskResult, toWireResult, type CrossingResult } from "./wire-result.js"

/** How many calls keep what their preparation found. A call that a gate refused never executes, so its part leaves here. */
const PREPARED_CALLS = 256

/** The parts of one call share it: the readings of its paths, and the input object by which a tool joins its own steps. */
interface Prepared {
  readonly readToolPath: ToolPathReader
  /** The input that the preparation of the tool gave, which its policy and its execution read. */
  input?: RuntimeToolInput
  /** The input that the policy of the tool admitted. */
  admitted?: RuntimeToolInput
}

type Tool = ReturnType<HostSession["tool"]>
type Context = ReturnType<HostSession["context"]>
type Preparation = Awaited<ReturnType<NonNullable<Tool["prepareAdmission"]>>>

interface Running {
  readonly abort: AbortController
  readonly canceled: AbortController
  /** Gives the next part of a reply that a script reads. */
  next?: () => Promise<ToolResult>
}

/** A command that ended inside its call, whose result the session may not hold yet. */
export interface AnsweredCommand {
  readonly call: WireCall
  readonly result: ToolResult
  readonly startedAtMs: number
}

export interface HostCalls {
  prepare(id: string, call: WireCall): Promise<Answer<"prepare">>
  policy(id: string, call: WireCall): Promise<Answer<"policy">>
  execute(id: string, call: WireCall, bytes: Uint8Array<ArrayBuffer>): Promise<CrossingResult>
  pull(of: string): Promise<CrossingResult>
  abort(of: string): void
  cancel(of: string, reason: ReplyCancel): void
  taken(call: string): void
  /** Ends the calls of a runtime that is gone, except edits and commands. */
  abandon(): void
  /** Takes the commands whose end no result of the session holds for certain. */
  takeAnswered(): readonly AnsweredCommand[]
}

export function createHostCalls(dependencies: {
  readonly session: (sessionId: string) => HostSession
  readonly send: (message: HostMessage, bytes?: Uint8Array) => void
  readonly mask?: (text: string) => string
  /** Settles once this machine can start commands. */
  readonly shellReady: () => Promise<void>
}): HostCalls {
  const { session, send, shellReady, mask = (text) => text } = dependencies
  const prepared = new Map<string, Prepared>()
  const running = new Map<string, Running>()
  const whenTaken = new Map<string, () => void>()
  const answered = new Map<string, AnsweredCommand>()

  const partsOf = (call: string): Prepared => {
    const known = prepared.get(call) ?? { readToolPath: createToolPathReader() }
    prepared.set(call, known)
    const oldest = prepared.size > PREPARED_CALLS ? prepared.keys().next().value : undefined
    if (oldest !== undefined) prepared.delete(oldest)
    return known
  }

  const prepare = async (tool: Tool, input: RuntimeToolInput, context: Context, parts: Prepared): Promise<Preparation> => {
    const preparation = await tool.prepareAdmission?.(input, context, context.signal) ?? {}
    parts.input = preparation.repair?.input ?? input
    return preparation
  }

  /** The input object that the preparation of the call gave. An input that no preparation of this call gave, because its
   *  part left or because the project's computer prepared it, passes the preparation now. */
  const preparedInput = async (tool: Tool, input: RuntimeToolInput, context: Context, parts: Prepared): Promise<RuntimeToolInput> => {
    if (parts.input === undefined || !Bun.deepEquals(parts.input, input)) await prepare(tool, input, context, parts)
    return parts.input ?? input
  }

  /** The refusal of the tool's policy. An input that the policy admitted is not asked about again. */
  const refusalOf = async (tool: Tool, input: RuntimeToolInput, context: Context, parts: Prepared): Promise<string | undefined> => {
    if (parts.admitted === input) return undefined
    const refusal = await tool.executionPolicy?.(input, context)
    if (refusal === undefined) parts.admitted = input
    return refusal
  }

  const run = async <Value>(id: string, call: WireCall, bytes: Uint8Array<ArrayBuffer>, step: (tool: Tool, context: Context, parts: Prepared) => Promise<Value>): Promise<Value> => {
    const own: Running = { abort: new AbortController(), canceled: new AbortController() }
    running.set(id, own)
    try {
      const parts = partsOf(call.call)
      const agent = session(call.context.sessionId)
      const context = agent.context(call, {
        readToolPath: parts.readToolPath, signal: own.abort.signal, bytes,
        onOutput: (text) => { send({ kind: "output", id, text: mask(text) }) },
        stream: {
          canceled: own.canceled.signal,
          open: (head, next) => {
            own.next = next
            const { result, bytes: data } = toWireResult(maskResult(head, mask))
            send({ kind: "head", id, value: result }, data)
          },
        },
      })
      return await step(agent.tool(call.tool, call.options), context, parts)
    } finally {
      running.delete(id)
    }
  }

  /** The next model request of an agent follows only once the session holds the results of the last one. */
  const forgetAnswered = ({ context: { sessionId, modelRequestId } }: WireCall): void => {
    for (const [key, { call: { context } }] of answered) if (context.sessionId === sessionId && context.modelRequestId !== modelRequestId) answered.delete(key)
  }

  const execute = async (id: string, call: WireCall, bytes: Uint8Array<ArrayBuffer>): Promise<CrossingResult> => {
    forgetAnswered(call)
    const startedAtMs = Date.now()
    const result = await run(id, call, bytes, async (tool, context, parts) => {
      if (call.tool === "bash") await shellReady()
      const input = await preparedInput(tool, call.input, context, parts)
      const refusal = await refusalOf(tool, input, context, parts)
      return refusal === undefined ? maskResult(await tool.execute(input, context), mask) : { content: refusal, outcome: "error" as const }
    })
    prepared.delete(call.call)
    if (result.whenTaken) whenTaken.set(call.call, result.whenTaken)
    const { toolUseId } = call.context
    if (call.tool === "bash" && toolUseId !== undefined && exited(result)) answered.set(`${call.context.sessionId}\0${toolUseId}`, { call, result, startedAtMs })
    return toWireResult(result)
  }

  return {
    prepare: (id, call) => run(id, call, new Uint8Array(0), async (tool, context, parts) => {
      const { reservedPaths, repair } = await prepare(tool, call.input, context, parts)
      return { ...(reservedPaths ? { reservedPaths } : {}), ...(repair ? { repair: { input: asCrossed(repair.input), notice: repair.notice } } : {}) }
    }),
    policy: (id, call) => run(id, call, new Uint8Array(0), async (tool, context, parts) => {
      const refusal = await refusalOf(tool, await preparedInput(tool, call.input, context, parts), context, parts)
      return refusal === undefined ? {} : { refusal }
    }),
    execute: (id, call, bytes) => call.tool === "bash"
      ? session(call.context.sessionId).shellCall(call, () => execute(id, call, bytes))
      : execute(id, call, bytes),
    async pull(of) {
      const next = running.get(of)?.next
      if (!next) throw new Error("The request has ended.")
      return toWireResult(maskResult(await next(), mask))
    },
    abort: (of) => { running.get(of)?.abort.abort() },
    cancel: (of, reason) => { running.get(of)?.canceled.abort(reason) },
    taken(call) {
      whenTaken.get(call)?.()
      whenTaken.delete(call)
    },
    abandon() {
      // A script that reads a reply is gone. Every other call ends soon, and its edit is already on its way.
      for (const { canceled, next } of running.values()) if (next) canceled.abort("unread")
      prepared.clear()
      whenTaken.clear()
    },
    takeAnswered() {
      const taken = [...answered.values()]
      answered.clear()
      return taken
    },
  }
}

/** Whether the result states the exit of a command, and not its move to the background or a refusal. */
function exited(result: ToolResult): boolean {
  try { return parseBashResultDetails(result.details ?? {}).exitCode !== undefined } catch (error) { throw new Error(`The result of a command has unknown details: ${errorMessage(error)}`, { cause: error }) }
}
