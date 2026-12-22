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

import { serveLaneFor } from "../../../../infra/platform/cli-subprocess.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { CommandHandoverAuthority } from "../../../agent-runtime/background-execution/command-handover.js"
import type { ChatRunner } from "../../../chat/runner-types.js"
import { allCommandHandoversAsync, type StoredCommandHandover } from "../../../session/command-handover.js"
import type { SessionManager } from "../../../session/manager.js"
import type { CommandKeeper } from "../../runtime/command-keeper.js"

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
