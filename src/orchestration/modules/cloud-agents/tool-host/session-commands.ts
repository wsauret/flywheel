/** The commands of one session on this machine. The machine owns their processes, logs, and deadlines, and tells the
 *  session registry of the project's computer what happens to them: that registry alone owns their notices, waits, and
 *  client rows (ARCH-TOOLS-095). */

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { BackgroundOutputRequest } from "../../../session/control/background-work/background-work-processes.js"
import type { BackgroundKillSource, BackgroundWorkResult } from "../../../session/control/background-work/background-work-types.js"
import type { CommandRegistry } from "../../../session/control/background-work/background-work.js"
import type { TrackedCommand } from "../../../agent-runtime/tools/bash/execution/managed-command.js"
import { heldCallResult } from "../../../agent-runtime/tools/bash/execution/shell-execution.js"
import type { WireCommand, WireCommandResult, WireEvent } from "../messages/values.js"
import { maskResult, toWireResult } from "./wire-result.js"

/** How many ended commands keep their output readable, as in the session registry. */
const ENDED_COMMANDS = 100

type TrackArgs = Parameters<CommandRegistry["track"]>[0]

interface Held {
  readonly command: TrackedCommand
  readonly args: TrackArgs
  stoppedBy?: BackgroundKillSource
}

export interface SessionCommands {
  readonly registry: CommandRegistry
  /** Tells the project's computer of every command that runs and that `known` does not name, for a runtime that has not
   *  heard of them. */
  announce(known: ReadonlySet<string>): void
  stop(processId: string, source: BackgroundKillSource): void
  output(processId: string, request: BackgroundOutputRequest): Promise<string>
  outputAt(processId: string): Promise<number | undefined>
}

export function toWireCommandResult(result: BackgroundWorkResult): WireCommandResult {
  const { status, content, executionOutputTail, exit, mutationEvidence } = result
  return {
    status: status === "partial" || status === "interrupted" ? "failed" : status,
    content,
    ...(executionOutputTail === undefined ? {} : { executionOutputTail }),
    ...(exit === undefined ? {} : { exit }),
    ...(mutationEvidence === undefined ? {} : { mutationEvidence }),
  }
}

export function createSessionCommands(input: {
  readonly sessionId: string
  readonly post: (event: WireEvent) => void
  readonly tail: CommandRegistry["streamExecutionOutput"]
  readonly mask?: (text: string) => string
}): SessionCommands {
  const { sessionId, post, tail, mask = (text) => text } = input
  const live = new Map<string, Held>()
  const ended = new Map<string, Held>()
  const find = (processId: string): Held | undefined => live.get(processId) ?? ended.get(processId)

  const wire = ({ command, stoppedBy }: Held): WireCommand => ({
    sessionId, meta: { ...command.meta }, logPath: command.logPath, startedAtMs: command.startedAtMs,
    ...(command.deadlineAtMs === undefined ? {} : { deadlineAtMs: command.deadlineAtMs }),
    heldMs: command.heldTime.heldMs(),
    ...(stoppedBy === undefined ? {} : { stoppedBy }),
  })

  const settle = async (held: Held): Promise<void> => {
    const { command, args } = held
    const result = await args.done.catch((error: unknown): BackgroundWorkResult => ({ status: "failed", content: errorMessage(error) }))
    // A script reads the end of its command as the result of its call.
    const callResult = command.owner === "host" && command.meta.parentToolUseId !== undefined ? await heldCallResult(command) : undefined
    live.delete(command.meta.id)
    ended.set(command.meta.id, held)
    const oldest = ended.size > ENDED_COMMANDS ? ended.keys().next().value : undefined
    if (oldest !== undefined) ended.delete(oldest)
    const settled = toWireCommandResult({
      ...result, content: mask(result.content),
      ...(result.executionOutputTail === undefined ? {} : { executionOutputTail: mask(result.executionOutputTail) }),
    })
    post({ kind: "settled", command: wire(held), result: settled, ...(callResult ? { callResult: toWireResult(maskResult(callResult, mask)).result } : {}) })
  }

  const stop = (processId: string, source: BackgroundKillSource) => {
    const held = live.get(processId)
    if (!held?.args.kill) return "refused" as const
    if (held.stoppedBy !== undefined) return "under_way" as const
    held.stoppedBy = source
    void held.args.kill.run(source)
    return "requested" as const
  }

  const output = async (processId: string, request: BackgroundOutputRequest): Promise<string> => {
    const read = find(processId)?.args.readOutput
    if (!read) throw new Error(`The cloud machine holds no output of process ${processId}.`)
    return mask(await read(request))
  }

  return {
    stop: (processId, source) => { stop(processId, source) },
    output,
    outputAt: async (processId) => await find(processId)?.command.lastOutputAt(),
    announce(known) { for (const [id, held] of live) if (!known.has(id)) post({ kind: "tracked", command: wire(held) }) },
    registry: {
      track(args) {
        const { command } = args
        if (!command) throw new Error("Only a shell command runs in the background of a cloud machine.")
        const held: Held = { command, args }
        live.set(command.meta.id, held)
        post({ kind: "tracked", command: wire(held) })
        void settle(held)
        return { bump: () => {}, rearm: () => {} }
      },
      detach: (processId) => live.delete(processId),
      terminateProcess: stop,
      liveCommands: () => new Map([...live].map(([id, { command }]) => [id, command])),
      processCommand: (processId) => find(processId)?.command,
      readProcessOutput: async (processId, request) => ({ ok: true, text: await output(processId, request) }),
      streamExecutionOutput: (id, text, identity) => { tail(id, mask(text), identity) },
      // The project's computer records each settlement from its event.
      recordSettlement: () => {},
      deliverWatchEvent(meta, event) {
        const held = live.get(meta.id)
        if (!held) return false
        post({ kind: "watch", command: wire(held), event: { ...event, text: mask(event.text) } })
        return true
      },
      holdsWatchEvents: () => false,
    },
  }
}
