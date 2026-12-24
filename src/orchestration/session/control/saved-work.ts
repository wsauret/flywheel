import { Exit, Schema } from "effect"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightRecord, InFlightSwap, InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"

const log = Log.create({ service: "saved-work" })

export const SAVED_WORK_IN_FLIGHT_KIND = "session.saved_work"

const Id = Schema.NonEmptyString
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How a command that saved work waits for ended, redacted as the result of a nested call is. */
const CommandEndSchema = Schema.Struct({
  /** What the waiting call gets, as the command's tool encodes it for a script. */
  content: Schema.String,
  script: Schema.Literals(["json", "reject"]),
  /** What the conversation reads of the command when the work does not take the end. */
  completion: Schema.optionalKey(Schema.Struct({ key: Id, text: Schema.String })),
})
export type CommandEnd = typeof CommandEndSchema.Type

/** One piece of running work that a planned replacement saved for the next build (ARCH-TOOLS-090). The row is in-flight
 *  state, never history, keyed by the process id of the work under the session that ran it. A host of its conversation
 *  claims it in place by compare-and-swap before the work takes a step, and the write that records the end of the work
 *  retires it. So a host that finds a claimed row knows that a crash cut the work, and reports it. The row is the one source
 *  for the commands and the children that the work waits for, and it holds the end of a command until the work took it. */
const SavedWorkRowSchema = Schema.Struct({
  version: Schema.Literal(1),
  sessionId: Id,
  conversationId: Id,
  processId: Id,
  claimed: Schema.optionalKey(Schema.Literal(true)),
  /** The module that owns `payload` and the private file of the work, and that continues the work. */
  module: Id,
  toolUseId: Id,
  parentToolUseId: Schema.optionalKey(Id),
  modelRequestId: Schema.optionalKey(Id),
  description: Schema.String,
  startedAtMs: Count,
  /** What the module tells the agent about work that cannot continue: what is lost, and the calls that the work made. */
  account: Schema.String,
  commands: Schema.Array(Schema.Struct({ processId: Id, end: Schema.optionalKey(CommandEndSchema) })),
  /** Each child session that the work waits for, with the nested call that waits, which stays open. */
  children: Schema.Array(Schema.Struct({ toolUseId: Id, sessionId: Id })),
  payload: Schema.Record(Schema.String, Schema.Unknown),
})
export type SavedWorkRow = typeof SavedWorkRowSchema.Type

/** What names one row. */
type SavedWorkKey = Pick<SavedWorkRow, "sessionId" | "processId">

/** The part of a row that the module whose work it is states. */
type SavedWorkState = Pick<SavedWorkRow, "account" | "children" | "payload"> & { readonly commands: readonly string[] }

/** How background work crosses a planned replacement (ARCH-TOOLS-090). The work stopped before the replacement moved the
 *  held commands, so it takes no step while it is saved. */
export interface CrossingWork {
  /** The module that continues the work in the next build. */
  readonly module: string
  /** Whether the stopped work waits for this command, which one of its nested calls started. */
  readonly awaits: (command: { readonly id: string; readonly toolUseId?: string }) => boolean
  /** Writes the work's private file at `path`, hands what its row states to `write`, and then ends the work here with no
   *  result. False when the work cannot be saved: it then ends here with its own report and leaves no file. `write` rejects
   *  once `signal` aborts, and a row that lands after that goes again. */
  readonly save: (path: string, write: (state: SavedWorkState, signal: AbortSignal) => Promise<void>) => Promise<boolean>
}

/** A readable row and the exact text it is stored as, which each change of it compares against. */
interface StoredSavedWork {
  readonly row: SavedWorkRow
  readonly raw: string
}

type RowReader = Pick<AsyncEventStateReadSurface, "readInFlight">
interface RowStore {
  readonly reader: RowReader
  readonly writer: AsyncEventWriter
}

const decodeRow = Schema.decodeUnknownExit(SavedWorkRowSchema, { onExcessProperty: "error" })

export async function writeSavedWork(writer: AsyncEventWriter, row: Omit<SavedWorkRow, "version">): Promise<void> {
  await writer.putInFlight(row.sessionId, SAVED_WORK_IN_FLIGHT_KIND, row.processId, { version: 1, ...row })
}

/** Drops the row of work that ended before its row landed. */
export async function dropSavedWork(writer: AsyncEventWriter, { sessionId, processId }: SavedWorkKey): Promise<void> {
  await writer.dropInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND, processId)
}

/** The write that retires the row of `processId`, for the append that records the end of the work. */
export const savedWorkRetirement = (processId: string): InFlightWrite => ({ op: "drop", kind: SAVED_WORK_IN_FLIGHT_KIND, key: processId })

/** The saved work of `sessionId`, in each of its conversations. */
export async function savedWorkOf(reader: RowReader, sessionId: string): Promise<readonly SavedWorkRow[]> {
  return (await reader.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND)).flatMap((record) => decodeSavedWork(reader, record, sessionId)?.row ?? [])
}

export async function readSavedWork(reader: RowReader, key: SavedWorkKey): Promise<SavedWorkRow | undefined> {
  return (await readStored(reader, key))?.row
}

/** Marks the row as claimed and gives it as it was then: with the end of each command that ended meanwhile. Undefined when
 *  the row is gone or was claimed before, so of two consumers exactly one continues the work. */
export async function claimSavedWork(store: RowStore, key: SavedWorkKey): Promise<SavedWorkRow | undefined> {
  return await change(store, key, (row) => row.claimed ? undefined : { ...row, claimed: true })
}

/** Forgets a command whose end the work took. */
export async function forgetCommand(store: RowStore, key: SavedWorkKey, commandId: string): Promise<void> {
  await change(store, key, (row) => row.commands.some(({ processId }) => processId === commandId)
    ? { ...row, commands: row.commands.filter(({ processId }) => processId !== commandId) } : undefined)
}

/** Gives the end of a command to the saved work that waits for it, and applies `retirement`, the guarded write that retires
 *  the handover of the command, in the same commit:
 *  - `stored`: the row holds an end of the command, and `retirement` applied. An end that the row held before stays.
 *  - `unwaited`: no row waits for the command. Nothing was written.
 *  - `lost`: another consumer retired the handover first. Nothing was written. */
export async function storeCommandEnd({ reader, writer }: RowStore, key: SavedWorkKey, commandId: string, end: CommandEnd, retirement?: InFlightSwap): Promise<"stored" | "unwaited" | "lost"> {
  let refused: string | undefined
  while (true) {
    const stored = await readStored(reader, key)
    const command = stored?.row.commands.find(({ processId }) => processId === commandId)
    if (stored === undefined || command === undefined) return "unwaited"
    // The row did not change since it refused the batch, so the retirement is what failed.
    if (stored.raw === refused) return "lost"
    const row = { ...stored.row, commands: stored.row.commands.map((other) => other === command ? { ...other, end } : other) }
    const swaps = [...(command.end === undefined ? [swapOf(stored, row)] : []), ...(retirement ? [retirement] : [])]
    if (swaps.length === 0 || await writer.swapInFlightBatch(key.sessionId, swaps)) return "stored"
    refused = stored.raw
  }
}

const swapOf = ({ row: { processId }, raw }: StoredSavedWork, next: SavedWorkRow): InFlightSwap =>
  ({ op: "swap", kind: SAVED_WORK_IN_FLIGHT_KIND, key: processId, expectedRaw: raw, payload: next })

/** Applies `edit` to the row as it stands, again for as long as another change of the same row wins, and gives the row that
 *  it changed. Undefined when the row is gone or `edit` changes nothing. */
async function change({ reader, writer }: RowStore, key: SavedWorkKey, edit: (row: SavedWorkRow) => SavedWorkRow | undefined): Promise<SavedWorkRow | undefined> {
  while (true) {
    const stored = await readStored(reader, key)
    const changed = stored && edit(stored.row)
    if (stored === undefined || changed === undefined) return undefined
    if (await writer.swapInFlight(key.sessionId, SAVED_WORK_IN_FLIGHT_KIND, key.processId, stored.raw, changed)) return stored.row
  }
}

async function readStored(reader: RowReader, { sessionId, processId }: SavedWorkKey): Promise<StoredSavedWork | undefined> {
  const record = (await reader.readInFlight(sessionId, SAVED_WORK_IN_FLIGHT_KIND, processId)).find(({ key }) => key === processId)
  return record && decodeSavedWork(reader, record, sessionId)
}

/** The rows of each store that this process reported as unreadable. */
const reported = new WeakMap<RowReader, Set<string>>()

/** A row that this release cannot read is reported once per start and stays in place for a build that can
 *  (ARCH-RUNTIME-034). */
function decodeSavedWork(reader: RowReader, record: InFlightRecord, sessionId: string): StoredSavedWork | undefined {
  const { key: processId, payload, raw } = record
  const decoded = decodeRow(payload)
  if (Exit.isSuccess(decoded) && decoded.value.sessionId === sessionId && decoded.value.processId === processId) return { row: decoded.value, raw }
  const known = reported.get(reader) ?? new Set()
  reported.set(reader, known)
  const name = `${sessionId}/${processId}`
  if (known.has(name)) return undefined
  known.add(name)
  log.warn("saved work has a shape this release cannot read; it is left in place", { sessionId, processId, version: String(payload.version) })
  return undefined
}
