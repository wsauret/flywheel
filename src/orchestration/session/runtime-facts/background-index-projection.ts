import { advanceTogether } from "../../../infra/substrate/projection/advance-together.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { BackgroundCommandRecord } from "../../../infra/substrate/runtime-facts/runtime-fact-types.js"
import { parseSessionRuntimeFact } from "./session-runtime-event-types.js"

const log = Log.create({ service: "background-index-projection" })

const BACKGROUND_COMMAND_FACT_TYPES = ["tool.background_command.recorded"] as const
/** The record version this build reads. */
const KNOWN_VERSION = 1

interface BackgroundCommandsState {
  /** The newest record of each command, keyed by its tool use id. */
  readonly commands: Map<string, BackgroundCommandRecord>
  /** Those of them whose newest record says that they run. */
  readonly running: Map<string, BackgroundCommandRecord>
}

/** The background commands of one session, as their newest records state
 *  them. The projection holds no output and no titles beyond the command
 *  description, and no owner feeds it, so every read folds what is new. */
export async function readBackgroundCommands(reader: AsyncEventReadSurface, sessionId: string): Promise<ReadonlyMap<string, BackgroundCommandRecord>> {
  return (await backgroundCommands(reader, sessionId).replay()).commands
}

/** The background commands of one session whose end no record states. */
export async function readRunningCommands(reader: AsyncEventReadSurface, sessionId: string): Promise<ReadonlyMap<string, BackgroundCommandRecord>> {
  return (await backgroundCommands(reader, sessionId).replay()).running
}

/** The background commands of each named session, as `readBackgroundCommands`
 *  reads them, from one read of every session. */
export async function readBackgroundCommandsOfEach(reader: AsyncEventReadSurface, sessionIds: readonly string[]): Promise<ReadonlyMap<string, ReadonlyMap<string, BackgroundCommandRecord>>> {
  const outcomes = await advanceTogether(reader, sessionIds.map((sessionId) => ({ aggregateId: `session:${sessionId}`, projection: backgroundCommands(reader, sessionId) })), BACKGROUND_COMMAND_FACT_TYPES)
  return new Map(outcomes.map((outcome, index) => {
    if (outcome.status === "rejected") throw outcome.reason
    // SAFETY: one outcome answers each session, in order.
    return [sessionIds[index]!, outcome.value.commands]
  }))
}

function backgroundCommands(reader: AsyncEventReadSurface, sessionId: string) {
  return heldProjection(reader, `background-index:${sessionId}`, () => createEventProjection<BackgroundCommandsState>(reader, {
    name: "background-index",
    aggregateId: `session:${sessionId}`,
    factTypes: BACKGROUND_COMMAND_FACT_TYPES,
    initialState: () => ({ commands: new Map(), running: new Map() }),
    draft: (current) => ({ commands: new Map(current.commands), running: new Map(current.running) }),
    reduce: reduceBackgroundCommand,
  }))
}

function reduceBackgroundCommand(state: BackgroundCommandsState, event: StoredFact): BackgroundCommandsState {
  // A row a newer build wrote stays in the store untouched; this build only
  // leaves it out of the index.
  if (event.version !== KNOWN_VERSION) {
    log.warn("a background command record has a version this build cannot read; the index leaves it out", { sessionId: event.sessionId, eventId: event.id, version: event.version })
    return state
  }
  const fact = parseProjectionFact(event, parseSessionRuntimeFact)
  if (fact.type !== "tool.background_command.recorded") return state
  state.commands.set(fact.payload.toolUseId, fact.payload)
  if (fact.payload.state === "running") state.running.set(fact.payload.toolUseId, fact.payload)
  else state.running.delete(fact.payload.toolUseId)
  return state
}
