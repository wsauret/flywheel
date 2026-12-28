/**
 * One project executor's part in a command handover (ARCH-RUNTIME-033, ARCH-RUNTIME-072).
 *
 * The executor tells every host whether its stop for a planned replacement
 * has begun. A host that closes during that stop hands over its running
 * commands instead of ending them. Every host adopts at construction what a
 * previous build handed to its conversation.
 *
 * A chat's host can adopt without running a turn, so the executor attaches
 * it once it is ready, before it continues any work. Every other row goes to
 * the executor's keeper at the same point, because an agent of a workflow and
 * a child exist only while they run: the resume that re-enters one constructs
 * the host that takes its commands from the keeper.
 */

import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { serveLaneFor } from "../../../../infra/platform/cli-subprocess.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { CommandHandoverAuthority } from "../../../agent-runtime/background-execution/command-handover.js"
import { endSavedWorkAtRest, removeUnnamedFiles } from "../../../agent-runtime/background-execution/saved-work-end.js"
import type { ChatRunner } from "../../../chat/runner-types.js"
import { allCommandHandoversAsync, type StoredCommandHandover } from "../../../session/command-handover.js"
import { SAVED_WORK_IN_FLIGHT_KIND, savedWorkOf } from "../../../session/control/saved-work.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import type { OwedWork } from "../../../session/control/owed-work.js"
import type { SessionManager } from "../../../session/manager.js"
import type { CommandKeeper } from "../../runtime/command-keeper.js"
import type { SavedWorkSteps } from "./saved-work-continuation.js"

const log = Log.create({ service: "executor-command-handover" })

/** The executor's authority over the commands its hosts hand over and
 *  adopt, and the two facts the authority reads. */
export interface ExecutorCommandHandover {
  readonly authority: CommandHandoverAuthority
  /** The account began its planned replacement, so this executor's next stop
   *  hands its commands over. A replacement that began is not cancelled. */
  replacementBegan(): void
  /** The runtime supervisor's stop has begun. Answers whether every host that
   *  closes from now on hands its commands to the next build. */
  beginStop(): boolean
  /** Gives the keeper every command of `rows`. */
  keep(rows: readonly StoredCommandHandover[]): Promise<void>
}

export function composeExecutorCommandHandover(input: {
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly launcher: CommandHandoverAuthority["launcher"]
  readonly userDataRoot: string
  readonly stateDir: ProjectStateDir
  readonly keeper: CommandKeeper
}): ExecutorCommandHandover {
  let replaced = false
  let handsOver = false
  const authority: CommandHandoverAuthority = {
    reader: input.reader,
    projectionReader: input.projectionReader,
    writer: input.writer,
    launcher: input.launcher,
    userDataRoot: input.userDataRoot,
    stateDir: input.stateDir,
    lane: serveLaneFor(process.execPath),
    handsOver: () => handsOver,
    takeKept: (stored, receiveOutput) => input.keeper.take(stored, receiveOutput),
  }
  return {
    authority,
    replacementBegan() { replaced = true },
    beginStop() {
      handsOver = replaced
      return handsOver
    },
    keep: (rows) => input.keeper.keep(authority, rows),
  }
}

/** What attaching a chat's host reads and drives: the session supervisor's
 *  activation, which attaches the chat's runner without starting a turn. */
interface ChatHostAttach {
  readonly manager: Pick<SessionManager, "read">
  readonly supervisor: {
    activateSession(sessionId: string): Promise<boolean>
    ensureChatRunner(sessionId: string): Promise<Pick<ChatRunner, "adoptHandedOver">>
  }
}

/** Attaches, once each and without starting a turn, the host of every chat
 *  that owns one of `rows`, and waits until each has adopted what was handed
 *  to its conversation. A chat that cannot be attached is reported. Answers
 *  the rows no attached chat adopts: those of every other owner and those of
 *  a chat that was not attached, which the keeper holds until a host takes
 *  them. */
async function attachChatOwners(input: ChatHostAttach, rows: readonly StoredCommandHandover[], signal: AbortSignal): Promise<readonly StoredCommandHandover[]> {
  const chats = new Map<string, StoredCommandHandover[]>()
  const unattached: StoredCommandHandover[] = []
  for (const stored of rows) {
    signal.throwIfAborted()
    const session = await input.manager.read(stored.row.sessionId)
    if (session?.kind !== "chat" || session.conversationId !== stored.row.conversationId) unattached.push(stored)
    else chats.set(stored.row.sessionId, [...chats.get(stored.row.sessionId) ?? [], stored])
  }
  signal.throwIfAborted()
  await Promise.all([...chats].map(async ([sessionId, chatRows]) => {
    try {
      if (await input.supervisor.activateSession(sessionId)) {
        await (await input.supervisor.ensureChatRunner(sessionId)).adoptHandedOver()
        return
      }
    } catch (err) {
      log.warn("a chat's host could not be attached to adopt its handed-over commands; the keeper holds them", { sessionId, error: errorMessage(err) })
    }
    unattached.push(...chatRows)
  }))
  return unattached
}

/** The adoption of every command that a previous build handed over, run once
 *  the executor has reported ready and never on its path to ready. Of every row, a chat's
 *  row is adopted by the chat's attached host and every other row by the
 *  keeper, which also settles the row of a command whose supervisor has
 *  ended. The sweep and a host constructed meanwhile may meet on one row,
 *  and the one that retires it is the one that publishes. A failed or stopped
 *  sweep rejects so the account's wake tries it again. */
export async function adoptHandedOverCommands(input: ChatHostAttach & Pick<ExecutorCommandHandover, "authority" | "keep"> & {
  readonly signal: AbortSignal
}): Promise<void> {
  const startedAt = performance.now()
  const rows = await allCommandHandoversAsync(input.authority.projectionReader)
  if (rows.length === 0) return
  const unattached = await attachChatOwners(input, rows, input.signal)
  input.signal.throwIfAborted()
  await input.keep(unattached)
  log.info("swept the handed-over commands that remained", { rows: rows.length, kept: unattached.length, ms: Math.round(performance.now() - startedAt) })
}

/** Starts one attempt for each chat that owns a script that an earlier build saved, and waits for none of them. The attempt
 *  gives the chat a loop, which continues the script with the tools that its agent may call now and makes no model request,
 *  and an attempt that fails ends the script with its report. Run it after the continuation of the turns that the
 *  replacement cut, which gives their chats a loop. A child or an agent of a workflow continues its script with its own
 *  continuation (ARCH-TOOLS-090). Answers the attempts, which never reject. Until an attempt settles, no session shows its
 *  script, so the caller holds the project open for it. */
export async function continueSavedScripts({ authority, manager, supervisor, signal }: Omit<ChatHostAttach, "supervisor"> & {
  readonly supervisor: Pick<ChatHostAttach["supervisor"], "activateSession"> & { ensureChatRunner(sessionId: string): Promise<Pick<ChatRunner, "continueSavedWork">> }
  readonly authority: SavedScriptStores
  readonly signal: AbortSignal
}): Promise<readonly Promise<void>[]> {
  const attempts: Promise<void>[] = []
  for (const sessionId of await authority.projectionReader.sessionsWithInFlight(SAVED_WORK_IN_FLIGHT_KIND)) {
    signal.throwIfAborted()
    const session = await manager.read(sessionId)
    // The read also reports the rows that this release cannot read.
    const rows = await savedWorkOf(authority.projectionReader, sessionId)
    if (session?.kind !== "chat" || !rows.some(({ conversationId }) => conversationId === session.conversationId)) continue
    attempts.push((async () => {
      try {
        if (await supervisor.activateSession(sessionId)) await (await supervisor.ensureChatRunner(sessionId)).continueSavedWork()
      } catch (err) {
        if (signal.aborted) return
        log.warn("a chat with a saved script could not start", { sessionId, reason: errorMessage(err) })
        await endSavedWorkAtRest(authority, sessionId, "its session could not start")
      }
    })().catch((err: unknown) => { log.warn("a saved script could not be ended; it waits for the next start", { sessionId, reason: errorMessage(err) }) }))
  }
  return attempts
}

type SavedScriptStores = Pick<CommandHandoverAuthority, "reader" | "projectionReader" | "writer" | "stateDir">

/** Ends the saved scripts of the agents of `work`, whose host does not start. A chat keeps its scripts, which need no turn of
 *  it to continue. */
export async function endSavedScriptsOf(authority: SavedScriptStores, work: OwedWork): Promise<void> {
  if (work.kind === "chat") return
  const { projectionReader } = authority
  for (const sessionId of await projectionReader.sessionsWithInFlight(SAVED_WORK_IN_FLIGHT_KIND)) {
    const session = work.kind === "workflow" ? await readSessionMetadata(projectionReader, sessionId) : null
    if (work.kind === "workflow" ? session?.kind !== "workflow-agent" || session.workflowMembership.workflowId !== work.workflowId : sessionId !== work.sessionId) continue
    await endSavedWorkAtRest(authority, sessionId, "its agent did not start again")
  }
}

/** Removes, once for the executor, the private files that no saved work names. The stop of the executor ends it. */
export async function sweepSavedFiles({ projectionReader, stateDir }: SavedScriptStores, signal: AbortSignal): Promise<void> {
  await removeUnnamedFiles(projectionReader, stateDir, signal).catch((err: unknown) => {
    if (!signal.aborted) log.warn("the files of saved scripts could not be checked", { error: errorMessage(err) })
  })
}

/** The steps of the saved work continuation that take over what an earlier build handed over or saved. */
export function savedCommandSteps({ authority, keep, manager, supervisor }: Pick<ExecutorCommandHandover, "authority" | "keep"> & Pick<ChatHostAttach, "manager"> & {
  readonly supervisor: ChatHostAttach["supervisor"] & Parameters<typeof continueSavedScripts>[0]["supervisor"]
}): Pick<SavedWorkSteps, "adoptCommands" | "continueScripts"> {
  let sweptFiles: Promise<void> | undefined
  return {
    adoptCommands: (signal) => adoptHandedOverCommands({ authority, keep, manager, supervisor, signal }),
    async continueScripts(signal) {
      const attempts = await continueSavedScripts({ authority, manager, supervisor, signal })
      sweptFiles ??= sweepSavedFiles(authority, signal)
      return attempts
    },
  }
}
