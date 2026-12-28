/** One agent session on a cloud machine: its tools, and what the machine tells of its commands and edits, in the order in
 *  which it happened there. */

import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { ToolCallIdentity } from "../../../session/control/background-work/background-work-types.js"
import type { ForegroundBashHold } from "../../../session/control/background-work/foreground-bash-hold.js"
import { MalformedMessage } from "../messages/envelope.js"
import type { HostMessage } from "../messages/messages.js"
import type { WireEvent } from "../messages/values.js"
import type { EvidencePaths } from "./evidence-paths.js"
import type { MachineCalls } from "./machine-calls.js"
import { createMachineCommands } from "./machine-commands.js"
import type { MachineConnection } from "./machine-connection.js"
import type { MachineFiles } from "./machine-files.js"
import type { MachinePaths } from "./machine-paths.js"
import { createMachineRecords, type MachineRecordsInput } from "./machine-records.js"
import { createMachineResults } from "./machine-results.js"
import { createMachineTools, type MachineTools, type OpenRanking } from "./machine-tool.js"

const log = Log.create({ service: "cloud-machine-session" })

/** What the machine told, with its number there, until the session holds it. */
interface Told {
  readonly event: WireEvent
  readonly number: number
  readonly again: boolean
  /** Who waits until the session holds this event and each one before it. */
  readonly waiters: PromiseWithResolvers<void>[]
}

export interface MachineSessionInput extends Pick<MachineRecordsInput, "sessionId" | "writer" | "reader"> {
  readonly registry: Pick<BackgroundWorkRegistry, "track" | "detach" | "liveCommands" | "deliverWatchEvent" | "streamExecutionOutput">
}

interface SharedParts {
  readonly calls: MachineCalls
  readonly connection: MachineConnection
  readonly files: MachineFiles
  readonly paths: MachinePaths
  readonly stateDir: ProjectStateDir
  readonly evidence: EvidencePaths
  readonly records: MachineRecordsInput["records"]
  /** Settles once the machine told everything from before this runtime. Rejects when it is lost or left before. */
  readonly synced: Promise<void>
  /** The wait before an event that the store refused is offered again, while no call asks for it. */
  readonly offerAgainMs: number
}

export interface MachineSession extends MachineTools {
  /** File transfers of commands that run here. Refuses before launch on an older machine. */
  commandFiles(): Promise<MachineFiles["command"]>
  /** Settles once this runtime holds the commands and the edits that an earlier runtime left on the machine. The agent's
   *  next model request waits for it (ARCH-TOOLS-095). Rejects when the machine is lost or left before it told all of them,
   *  or when one cannot be taken now. An event that the store refused is still offered again. */
  readonly takenOver: Promise<void>
  /** Ends the session's commands on the machine, because the session ended. */
  end(): Promise<void>
}

/** The half of a session that the machine speaks to. */
export interface HostedSession {
  readonly session: MachineSession
  /** `again`: the event is from before this runtime, so an earlier one can have taken it already. */
  take(event: WireEvent, number: number, again: boolean): void
  tail(message: Extract<HostMessage, { kind: "tail" }>): void
  rank(message: Extract<HostMessage, { kind: "rank" }>): Promise<readonly number[] | undefined>
  /** Ends the session's commands here. `left`: they go on for another runtime, which also gets the events that this one does
   *  not hold. */
  close(cause: "lost" | "left", error: Error): void
}

export function createMachineSession({ sessionId, writer, reader, registry }: MachineSessionInput, { calls, connection, files, paths, stateDir, evidence, records: accepts, synced, offerAgainMs }: SharedParts): HostedSession {
  const holds = new Map<string, ForegroundBashHold>()
  const shellCalls = new Map<string, ToolCallIdentity>()
  const rankings = new Set<OpenRanking>()
  const results = createMachineResults({ paths, evidence })
  const records = createMachineRecords({ sessionId, writer, reader, evidence, records: accepts })
  const confirm = (event: number): void => { connection.send({ kind: "confirm", event }) }
  const commands = createMachineCommands({
    registry, ask: calls.ask, confirm, paths, evidence, clockOffsetMs: connection.clockOffsetMs,
    shellCall: async (toolUseId) => shellCalls.get(toolUseId),
    toResult: (result) => results.read(result),
  })
  /** What the session does not hold yet, in order. */
  const waiting: Told[] = []
  /** The pass over the waiting events that runs now. */
  let taking: Promise<void> | undefined
  let closed = false
  /** Set while the first event waits for another offer. */
  let nextOffer: ReturnType<typeof setTimeout> | undefined
  /** How often the store failed for the first event. */
  let refusals = 0
  /** The first event from before this runtime that can never be taken here. */
  let untaken: { readonly error: unknown } | undefined

  const giveCommands = async (event: Exclude<WireEvent, { kind: "facts" }>, number: number): Promise<void> => {
    switch (event.kind) {
      case "tracked": {
        const { toolUseId } = event.command.meta
        await commands.tracked(event, number)
        if (toolUseId !== undefined) holds.get(toolUseId)?.cleanup()
        return
      }
      case "watch": await commands.watched(event, number); return
      case "settled": await commands.settled(event, number)
    }
  }

  /** Reads and writes the store before anything here changes, so a rejected event can be offered again.
   *  @throws {MalformedMessage} For an event that the tool host cannot mean. */
  const apply = async ({ event, number, again }: Told): Promise<void> => {
    if (event.kind === "facts") {
      await records.commit(event, again)
      confirm(number)
      return
    }
    const { toolUseId } = event.command.meta
    if (toolUseId !== undefined) {
      // The command ended inside its call. The session knows of the end when it holds the result of the call.
      if (event.kind === "settled" && event.unanswered && await records.holdsResult(toolUseId)) {
        confirm(number)
        return
      }
      // The calls of an earlier runtime are in the store, because the input of a call is recorded before the call runs.
      const call = shellCalls.has(toolUseId) ? undefined : await records.shellCall(toolUseId)
      if (call) shellCalls.set(toolUseId, call)
    }
    try { await giveCommands(event, number) } catch (error) {
      if (error instanceof MalformedMessage) throw error
      // The registry refuses the same event every time, so the events behind it do not wait for it.
      if (again) untaken ??= { error }
      log.warn("what a cloud machine told of a command could not be taken; it stays on the machine", { sessionId, kind: event.kind, error: errorMessage(error), errorDetail: errorDetail(error) })
    }
  }

  const failWaiters = (error: unknown): void => {
    for (const { waiters } of waiting) for (const { reject } of waiters.splice(0)) reject(error)
  }

  /** Offers no event again. The machine keeps what nobody confirmed. */
  const giveUp = (error: unknown): void => {
    failWaiters(error)
    if (waiting.length > 0) log.info("events of a cloud machine are not offered again", { sessionId, events: waiting.length, refusals, error: errorMessage(error) })
    waiting.length = 0
  }

  /** Takes the events in order, up to the first one that the store refuses. */
  const pass = async (): Promise<void> => {
    clearTimeout(nextOffer)
    nextOffer = undefined
    try {
      for (let next = waiting[0]; next; next = waiting[0]) {
        await apply(next)
        waiting.shift()
        for (const { resolve } of next.waiters) resolve()
        if (refusals > 0) log.info("the session's store takes again what a cloud machine tells", { sessionId, refusals })
        refusals = 0
      }
    } catch (error) {
      if (error instanceof MalformedMessage) {
        if (waiting[0]?.again) untaken ??= { error }
        giveUp(error)
        connection.refuse(error)
        return
      }
      failWaiters(error)
      refusals += 1
      if (refusals === 1) log.warn("the session's store failed for what a cloud machine told; it is offered again", { sessionId, kind: waiting[0]?.event.kind, error: errorMessage(error), errorDetail: errorDetail(error) })
      if (closed) giveUp(error)
      // An agent that waits for the end of a command makes no call, and that end can stand behind this event.
      else nextOffer = setTimeout(() => { void takeWaiting() }, offerAgainMs)
    } finally { taking = undefined }
  }

  /** Settles when the one pass that runs or starts now has ended. Never rejects. */
  const takeWaiting = (): Promise<void> => {
    if (waiting.length === 0) return Promise.resolve()
    taking ??= pass()
    return taking
  }

  /** Settles once the session holds every event so far. Rejects when the store refuses one of them now. */
  const held = async (): Promise<void> => {
    const last = waiting.at(-1)
    if (!last) return
    const waiter = Promise.withResolvers<void>()
    last.waiters.push(waiter)
    void takeWaiting()
    await waiter.promise
  }

  /** Offers what is left one last time. */
  const finish = async (): Promise<void> => {
    closed = true
    await takeWaiting()
  }

  const takenOver = synced.then(held).then(() => { if (untaken) throw untaken.error })
  // Only a runtime that takes a machine over waits for it.
  takenOver.catch(() => {})

  const tools = createMachineTools({ sessionId, calls, connection, files, paths, stateDir, results, holds, shellCalls, rankings, recorded: held })

  return {
    session: {
      ...tools,
      async commandFiles() {
        await connection.opened
        if (!connection.supportsCommandFiles()) throw new Error("This older cloud machine cannot transfer command files.")
        return files.command
      },
      takenOver,
      end: async () => {
        await calls.ask({ kind: "endSession", sessionId })
        void finish()
      },
    },
    take(event, number, again) {
      waiting.push({ event, number, again, waiters: [] })
      if (nextOffer === undefined) void takeWaiting()
    },
    tail({ toolUseId, text, parentToolUseId, modelRequestId }) {
      registry.streamExecutionOutput(toolUseId, paths.textToHome(text), { ...(parentToolUseId === undefined ? {} : { parentToolUseId }), ...(modelRequestId === undefined ? {} : { modelRequestId }) })
    },
    async rank({ command: ran, lines }) {
      // The command of a private copy has other paths than its call, so then any open call answers for it.
      const open = [...rankings].find(({ command }) => redactSecrets(command) === ran) ?? [...rankings][0]
      if (!open) return undefined
      rankings.delete(open)
      return await open.rank(lines)
    },
    close(cause, error) {
      if (cause === "lost") {
        // The end of a command can wait behind an event that the store refused, and that command is not lost.
        void finish().then(commands.fail)
        return
      }
      closed = true
      clearTimeout(nextOffer)
      commands.leave()
      giveUp(error)
    },
  }
}
