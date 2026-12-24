import { randomUUID } from "node:crypto"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightRecord, InFlightSwap } from "../../infra/substrate/store/event-store-types.js"
import { Log } from "../../infra/diagnostics/log.js"
import type { WatchLimiterState } from "../agent-runtime/tools/bash/execution/watch-stream.js"
import { heldBackgroundNotificationSwap } from "./conversation/queued-background-notifications.js"

const log = Log.create({ service: "command-handover" })

export const COMMAND_HANDOVER_IN_FLIGHT_KIND = "session.command_handover"

/** One running command that a planned replacement handed to the next build
 *  (ARCH-RUNTIME-033, ARCH-RUNTIME-072). The predecessor's stop writes it before it tells the
 *  command's supervisor to hold the command alone, and the successor retires
 *  it by compare-and-swap when a host of its conversation adopts the command,
 *  so of two consumers exactly one adopts or settles it. It is in-flight
 *  state, never history, keyed by the command's process id under the session
 *  that ran it.
 *  - `conversationId` names the conversation whose host adopts the command
 *    and reads its completion.
 *  - `channel`, `token`, and `pid` reach the command's supervisor; the
 *    predecessor computed the channel once and sent it in the handover word.
 *  - `recordPath` is where the supervisor records the command's outcome.
 *  - `privateCopyHome` names the home of the private project copy a mutating
 *    command runs in, which holds the copy's record, from which the build that
 *    holds the command when it ends lands the copy. Absent for every other
 *    command.
 *  - `startedAtMs` and `deadlineAtMs` are the command's own start and hard
 *    deadline as epoch milliseconds, so the successor enforces what remains.
 *  - `kept` marks a row whose command the successor executor's keeper holds,
 *    because no host holds its conversation. The keeper sets it by
 *    compare-and-swap when it adopts the command and leaves the row standing,
 *    so every status of the session, the one read from history included,
 *    shows the command with its Stop. A host of the conversation that takes
 *    the command over, or the keeper at the command's end, retires the row. */
export type CommandHandoverRow = {
  readonly version: 1
  readonly sessionId: string
  readonly conversationId: string
  readonly processId: string
  readonly toolUseId?: string
  readonly parentToolUseId?: string
  readonly modelRequestId?: string
  readonly description: string
  /** The summary its agent wrote for the command (PI-AGENT-158), which the
   *  successor keeps for its rows. A row written before summaries existed has
   *  no key, and its command is named by its text, so it needs no conversion. */
  readonly summary?: string
  readonly privateCopyHome?: string
  readonly logPath: string
  readonly recordPath: string
  readonly channel: string
  readonly token: string
  readonly pid: number
  readonly startedAtMs: number
  readonly deadlineAtMs?: number
  readonly kept?: true
  /** For a watch (ARCH-TOOLS-059): the byte offset of the log where the last
   *  event the predecessor delivered or dropped ends, which the successor
   *  reads on from, how many events it delivered, and its rate limit, so the
   *  successor grants no new burst. A row written before watches existed has
   *  no key and hands over an ordinary command, and a place with no limiter
   *  starts a full burst, so neither needs a conversion. */
  readonly watch?: { readonly position: number; readonly events: number; readonly limiter?: WatchLimiterState }
}

/** A readable row and the exact text it is stored as, which its retirement
 *  compares against. */
export interface StoredCommandHandover {
  readonly row: CommandHandoverRow
  readonly raw: string
}

const REQUIRED_TEXT = ["sessionId", "conversationId", "processId", "description", "logPath", "recordPath", "channel", "token"] as const
const OPTIONAL_TEXT = ["toolUseId", "parentToolUseId", "modelRequestId", "summary", "privateCopyHome"] as const
// Keep accepting handoffId after storedRow stops adding it. Start this reader's
// month then, with a marker naming the last release that added the key.
const KNOWN_KEYS: ReadonlySet<string> = new Set(["version", "handoffId", ...REQUIRED_TEXT, ...OPTIONAL_TEXT, "pid", "startedAtMs", "deadlineAtMs", "kept", "watch"])

/** Records that the command the row names is being handed to the next build,
 *  and answers the row as stored. Written before the handover word, so a
 *  crash between the two leaves a row whose supervisor the successor finds
 *  ended rather than a command nobody knows about. */
export async function writeCommandHandover(input: {
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight">
  readonly writer: AsyncEventWriter
  readonly row: Omit<CommandHandoverRow, "version">
}): Promise<StoredCommandHandover> {
  const { reader, writer } = input
  const row: CommandHandoverRow = { version: 1, ...input.row }
  await writer.putInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, storedRow(row))
  const stored = (await reader.readInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND)).find((candidate) => candidate.key === row.processId)
  if (stored === undefined) throw new Error(`Command handover row ${row.processId} was not stored`)
  return { row, raw: stored.raw }
}

/** The rows this release can read that hand commands to the host of
 *  `conversationId` in `sessionId`. Rows it cannot read are reported once per
 *  read, with their count, and left in place for a build that can. */
export async function commandHandoversOfAsync(reader: AsyncEventStateReadSurface, sessionId: string, conversationId: string): Promise<readonly StoredCommandHandover[]> {
  const { stored, unreadable } = await readHandovers(reader, [sessionId])
  if (unreadable.length > 0) warnUnreadable({ sessionId }, unreadable)
  return stored.filter((candidate) => candidate.row.conversationId === conversationId)
}

/** Every row this release can read, of every session in the store. Rows it
 *  cannot read are reported once per read, with their count and the number of
 *  sessions that hold them, and left in place for a build that can. */
export async function allCommandHandoversAsync(reader: AsyncEventStateReadSurface): Promise<readonly StoredCommandHandover[]> {
  const { stored, unreadable } = await readHandovers(reader, await reader.sessionsWithInFlight(COMMAND_HANDOVER_IN_FLIGHT_KIND))
  if (unreadable.length > 0) warnUnreadable({ sessions: new Set(unreadable.map((entry) => entry.sessionId)).size }, unreadable)
  return stored
}

/** The commands handed to `sessionId` that the executor's keeper holds, as
 *  every status of the session shows them, with Stop: no host of the session
 *  holds them. A row nothing holds, such as one whose supervisor this release
 *  cannot adopt from, shows nothing, so no Stop is offered that nothing can
 *  answer. A row with no tool call names no card, so it shows none either. A
 *  row this release cannot read is the adoption's to report, so this read
 *  passes it over quietly. */
export async function keptCommandsOf(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, sessionId: string): Promise<readonly KeptCommand[]> {
  return (await readHandovers(reader, [sessionId])).stored.flatMap(({ row }) => row.kept !== true || row.toolUseId === undefined
    ? []
    : [{ id: row.processId, description: row.description, toolUseId: row.toolUseId, startedAtMs: row.startedAtMs }])
}

/** `keptCommandsOf` of each of `sessionIds`. One request names the sessions
 *  that hold a row, which are few, so a session without one costs no read. */
export async function keptCommandsOfEach(reader: Pick<AsyncEventStateReadSurface, "readInFlight" | "sessionsWithInFlight">, sessionIds: readonly string[]): Promise<ReadonlyMap<string, readonly KeptCommand[]>> {
  const holders = new Set(await reader.sessionsWithInFlight(COMMAND_HANDOVER_IN_FLIGHT_KIND))
  return new Map(await Promise.all(sessionIds.filter((id) => holders.has(id)).map(async (id) => [id, await keptCommandsOf(reader, id)] as const)))
}

interface KeptCommand {
  readonly id: string
  readonly description: string
  readonly toolUseId: string
  readonly startedAtMs: number
}

interface UnreadableRow {
  readonly sessionId: string
  readonly version: string
}

async function readHandovers(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, sessionIds: readonly string[]) {
  const stored: StoredCommandHandover[] = []
  const unreadable: UnreadableRow[] = []
  for (const sessionId of sessionIds) {
    for (const record of await reader.readInFlight(sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND)) {
      const row = decodeCommandHandover(record, sessionId)
      if (row === undefined) unreadable.push({ sessionId, version: String(record.payload.version) })
      else stored.push({ row, raw: record.raw })
    }
  }
  return { stored, unreadable }
}

function warnUnreadable(scope: { readonly sessionId: string } | { readonly sessions: number }, unreadable: readonly UnreadableRow[]): void {
  log.warn("command handover rows have a shape this release cannot read; they are left in place", {
    ...scope,
    count: unreadable.length,
    versions: [...new Set(unreadable.map((entry) => entry.version))].join(","),
  })
}

/** How a handed-over command ended, as its conversation reads it, and the
 *  key its completion is held under. */
export interface CommandCompletion {
  readonly key: string
  readonly text: string
}

/** The guarded write that retires one row. */
export const commandHandoverRetirement = ({ row, raw }: StoredCommandHandover): InFlightSwap =>
  ({ op: "swap", kind: COMMAND_HANDOVER_IN_FLIGHT_KIND, key: row.processId, expectedRaw: raw, payload: null })

/** Retires one row and reports whether this caller retired it. The
 *  retirement is a compare-and-swap on the row as it was read, so of two
 *  consumers of one row exactly one wins.
 *
 *  `completion`, for a command that has ended, is held for the row's
 *  conversation in the same step, so the one consumer that retires the row
 *  is the one publisher of the command's end, and a consumer that loses holds
 *  nothing. A completion already held under the key is that publication, so
 *  the row then retires alone. */
export async function retireCommandHandover(writer: AsyncEventWriter, stored: StoredCommandHandover, completion?: CommandCompletion): Promise<boolean> {
  const { row } = stored
  const retire = (): Promise<boolean> => writer.swapInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, stored.raw, null)
  if (completion === undefined) return await retire()
  const retiredWithHold = await writer.swapInFlightBatch(row.sessionId, [
    commandHandoverRetirement(stored),
    heldBackgroundNotificationSwap(row.conversationId, completion.text, completion.key),
  ])
  // A lost batch is either a row another consumer retired, which the retry
  // finds gone, or a completion held under the key before, which then stands.
  return retiredWithHold || await retire()
}

/** Marks the row of a command the executor's keeper adopted as kept, by
 *  compare-and-swap on the row as it was read, and answers the row as stored
 *  now: nothing when another consumer retired it first. */
export async function markCommandKept(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, writer: AsyncEventWriter, stored: StoredCommandHandover): Promise<StoredCommandHandover | undefined> {
  const row: CommandHandoverRow = { ...stored.row, kept: true }
  if (!await writer.swapInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, stored.raw, storedRow(row))) return undefined
  const marked = (await reader.readInFlight(row.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND)).find((candidate) => candidate.key === row.processId)
  return marked === undefined ? undefined : { row, raw: marked.raw }
}

/** Only the rollback writer expires here. The last build that required
 *  handoffId on read was v0.1.7. Current builds still write it.
 *  Compatibility: last written by v0.1.7. */
function storedRow(row: CommandHandoverRow): CommandHandoverRow & { readonly handoffId: string } {
  return { ...row, handoffId: randomUUID() }
}

/** Reads one stored row strictly as version 1: exactly its keys, each of its
 *  type, keyed by its process id under its own session. Anything else is a
 *  row this release cannot read. */
function decodeCommandHandover(record: InFlightRecord, sessionId: string): CommandHandoverRow | undefined {
  const value = record.payload
  if (value.version !== 1 || !Object.keys(value).every((key) => KNOWN_KEYS.has(key))) return undefined
  const text = (key: string): string | undefined => {
    const field = value[key]
    return typeof field === "string" && field.length > 0 ? field : undefined
  }
  const required = REQUIRED_TEXT.map(text)
  const [rowSessionId, conversationId, processId, description, logPath, recordPath, channel, token] = required
  const { pid, startedAtMs, deadlineAtMs, kept } = value
  const watch = decodeWatchPlace(value.watch)
  if (
    conversationId === undefined || processId === undefined || description === undefined
    || logPath === undefined || recordPath === undefined || channel === undefined || token === undefined
    || rowSessionId !== sessionId || processId !== record.key
    || !isCount(pid) || pid === 0 || !isCount(startedAtMs) || (deadlineAtMs !== undefined && !isCount(deadlineAtMs)) || (kept !== undefined && kept !== true) || watch === null
    || OPTIONAL_TEXT.some((key) => value[key] !== undefined && text(key) === undefined)
  ) return undefined
  const toolUseId = text("toolUseId")
  const parentToolUseId = text("parentToolUseId")
  const modelRequestId = text("modelRequestId")
  const summary = text("summary")
  const privateCopyHome = text("privateCopyHome")
  return {
    version: 1,
    sessionId,
    conversationId,
    processId,
    ...(toolUseId === undefined ? {} : { toolUseId }),
    ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
    ...(modelRequestId === undefined ? {} : { modelRequestId }),
    description,
    ...(summary === undefined ? {} : { summary }),
    ...(privateCopyHome === undefined ? {} : { privateCopyHome }),
    logPath,
    recordPath,
    channel,
    token,
    pid,
    startedAtMs,
    ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
    ...(kept === true ? { kept } : {}),
    ...(watch === undefined ? {} : { watch }),
  }
}

/** A row's watch place: undefined when the row has none, null when it has
 *  one this release cannot read. */
function decodeWatchPlace(value: unknown): CommandHandoverRow["watch"] | null {
  if (value === undefined) return undefined
  if (!isRecordOf(value, ["position", "events", "limiter"])) return null
  const { position, events } = value
  const limiter = decodeWatchLimiter(value.limiter)
  if (!isCount(position) || !isCount(events) || limiter === null) return null
  return { position, events, ...(limiter === undefined ? {} : { limiter }) }
}

const LIMITER_COUNTS = ["tokens", "pendingDropped", "droppedSinceOverLimit"] as const
const LIMITER_TIMES = ["refilledAtMs", "overLimitSinceMs", "lastDropAtMs"] as const

/** A watch place's rate limit: undefined when it has none, null when it has
 *  one this release cannot read. */
function decodeWatchLimiter(value: unknown): WatchLimiterState | undefined | null {
  if (value === undefined) return undefined
  if (!isRecordOf(value, [...LIMITER_COUNTS, ...LIMITER_TIMES])) return null
  const { tokens, pendingDropped, droppedSinceOverLimit, refilledAtMs, overLimitSinceMs, lastDropAtMs } = value
  if (!isCount(tokens) || !isCount(pendingDropped) || !isCount(droppedSinceOverLimit)) return null
  if (LIMITER_TIMES.some((key) => value[key] !== undefined && !isCount(value[key]))) return null
  return {
    tokens,
    pendingDropped,
    droppedSinceOverLimit,
    ...(isCount(refilledAtMs) ? { refilledAtMs } : {}),
    ...(isCount(overLimitSinceMs) ? { overLimitSinceMs } : {}),
    ...(isCount(lastDropAtMs) ? { lastDropAtMs } : {}),
  }
}

/** Whether `value` is an object whose keys are all among `keys`. */
function isRecordOf(value: unknown, keys: readonly string[]): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
