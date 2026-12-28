import { createEventProjection, type EventProjection } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { boundedText } from "../../../infra/parsing/bounded-text.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { InvariantViolation } from "../../../infra/guards/invariant.js"
import type { DegradedBlock, QuestionEntry, QuestionImage } from "../../../infra/substrate/events/output-blocks.js"
import type { AgentInputAnswer, WaitingSession } from "../../../protocol/session/question-protocol-types.js"
import type { AgentInputDecision, AgentInputFact, AgentInputQuestion, QuestionImageReference } from "./agent-input-facts.js"
import { AGENT_INPUT_FACT_TYPES, parseAgentInputFact } from "./agent-input-facts.js"

interface AgentInputOpen {
  readonly interactionId: string
  readonly conversationId: string
  readonly toolUseId: string
  readonly request: readonly AgentInputQuestion[]
  readonly decision?: AgentInputDecision
  readonly openedAt: number
}

export type AgentInputEntry =
  | (AgentInputOpen & { readonly kind: "pending" })
  | (AgentInputOpen & { readonly kind: "answered"; readonly answers: StringMap<AgentInputAnswer>; readonly terminalAt: number; readonly consumedBy?: string })
  | (AgentInputOpen & { readonly kind: "cancelled"; readonly reason: string; readonly terminalAt: number })
  | (AgentInputOpen & { readonly kind: "withdrawn"; readonly reason: Extract<AgentInputFact, { type: "agent_input.withdrawn" }>["payload"]["reason"]; readonly terminalAt: number })
  | (AgentInputOpen & { readonly kind: "unreadable"; readonly gaps: readonly [DegradedBlock, ...DegradedBlock[]] })

interface AgentInputHistory {
  readonly entries: ReadonlyMap<string, AgentInputEntry>
  /** Facts with no readable request to anchor them. Only primary session history displays these. */
  readonly gaps: readonly DegradedBlock[]
}

interface AgentInputProjectionState extends AgentInputHistory {
  readonly unreadablePrecursors: ReadonlyMap<string, "request" | "answer">
}

export interface AgentInputSnapshot extends AgentInputHistory {
  readonly position: number
}

export interface AgentInputCursorReader {
  replay(): Promise<AgentInputSnapshot>
}

/** Both the transcript and the dock enforce the same request order. The
 *  dock needs only the status of a terminal interaction, never its answer. */
function inputTransition<T extends DockEntry>(
  event: StoredFact,
  entries: ReadonlyMap<string, T>,
  unreadablePrecursors: Map<string, "request" | "answer">,
) {
  let fact: AgentInputFact
  try {
    fact = parseAgentInputFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
  } catch {
    const interactionId = event.payload.interactionId
    if (typeof interactionId === "string") {
      if (event.type === "agent_input.requested") unreadablePrecursors.set(interactionId, "request")
      if (event.type === "agent_input.answered") unreadablePrecursors.set(interactionId, "answer")
    }
    return "decode_failure" as const
  }
  const interactionId = fact.payload.interactionId
  if (fact.type === "agent_input.requested") {
    if (entries.has(interactionId)) throw violation(event, "duplicate-event", `duplicate request ${interactionId}`)
    unreadablePrecursors.delete(interactionId)
    return { kind: "pending", payload: fact.payload } as const
  }
  const open = entries.get(interactionId)
  const precursor = unreadablePrecursors.get(interactionId)
  if ((!open && precursor === "request" && fact.type !== "agent_input.consumed")
    || (precursor === "answer" && fact.type === "agent_input.consumed")) {
    unreadablePrecursors.delete(interactionId)
    if (fact.type === "agent_input.answered") unreadablePrecursors.set(interactionId, "answer")
    return "structural_violation" as const
  }
  if (!open) throw violation(event, "orphan-event", `terminal fact has no request ${interactionId}`)
  if (fact.type === "agent_input.consumed") {
    requireAnswered(event, interactionId, open)
    return { kind: "consumed", open, payload: fact.payload } as const
  }
  requirePending(event, interactionId, open)
  if (fact.type === "agent_input.answered") return { kind: "answered", open, payload: fact.payload } as const
  if (fact.type === "agent_input.withdrawn") return { kind: "withdrawn", open, payload: fact.payload } as const
  return { kind: "cancelled", open, payload: fact.payload } as const
}

function requireAnswered<T extends DockEntry>(event: StoredFact, interactionId: string, open: T): asserts open is T & { kind: "answered" } {
  if (open.kind !== "answered") throw violation(event, "orphan-event", `interaction ${interactionId} was consumed while ${open.kind}`)
  if (open.consumedBy !== undefined) throw violation(event, "duplicate-event", `interaction ${interactionId} was already consumed`)
}

function requirePending<T extends DockEntry>(event: StoredFact, interactionId: string, open: T): asserts open is T & { kind: "pending" } {
  if (open.kind !== "pending") throw violation(event, "duplicate-event", `interaction ${interactionId} is already terminal`)
}

/** Read-only historical fold. Decode failures carry source provenance, never answer authority.
 * Readable duplicate and orphan facts still violate the family's structural contract. */
function reduceAgentInputEvent(state: AgentInputProjectionState, event: StoredFact): AgentInputProjectionState {
  const entries = new Map(state.entries)
  const gaps = [...state.gaps]
  const unreadablePrecursors = new Map(state.unreadablePrecursors)
  // A stored answer can outlive a damaged request, and its guarded consumption
  // can outlive a damaged answer. These links carry no executable authority.
  function degrade(damaged: StoredFact, failureClass: DegradedBlock["failureClass"]): void {
    const gap: DegradedBlock = {
      kind: "degraded",
      id: `agent-input:${damaged.id}`,
      factFamily: "agent_input",
      failureClass,
      eventType: damaged.type,
      eventVersion: damaged.version,
      eventPosition: damaged.position,
      notice: "Part of this transcript could not be displayed.",
      timestamp: damaged.timestamp,
    }
    // Only an intact id links damage to a validated request. Malformed fields
    // never supply conversation identity or executable evidence.
    const interactionId = damaged.payload.interactionId
    const open = typeof interactionId === "string" ? entries.get(interactionId) : undefined
    if (open) {
      entries.set(open.interactionId, {
        kind: "unreadable",
        interactionId: open.interactionId,
        conversationId: open.conversationId,
        toolUseId: open.toolUseId,
        request: open.request,
        ...(open.decision ? { decision: open.decision } : {}),
        openedAt: open.openedAt,
        gaps: open.kind === "unreadable" ? [...open.gaps, gap] : [gap],
      })
    } else gaps.push(gap)
  }
  const fact = inputTransition(event, entries, unreadablePrecursors)
  if (typeof fact === "string") {
    degrade(event, fact)
    return { entries, gaps, unreadablePrecursors }
  }
  const interactionId = fact.payload.interactionId
  if (fact.kind === "pending") {
    entries.set(interactionId, {
      kind: "pending",
      interactionId,
      conversationId: fact.payload.conversationId,
      toolUseId: fact.payload.toolUseId,
      request: fact.payload.request,
      ...(fact.payload.decision ? { decision: fact.payload.decision } : {}),
      openedAt: event.timestamp,
    })
    return { entries, gaps, unreadablePrecursors }
  }
  if (fact.kind === "consumed") entries.set(interactionId, { ...fact.open, consumedBy: fact.payload.claimId })
  else if (fact.kind === "answered") entries.set(interactionId, { ...fact.open, kind: fact.kind, answers: fact.payload.answers, terminalAt: event.timestamp })
  else if (fact.kind === "withdrawn") entries.set(interactionId, { ...fact.open, kind: "withdrawn", reason: fact.payload.reason, terminalAt: event.timestamp })
  else entries.set(interactionId, { ...fact.open, kind: "cancelled", reason: fact.payload.reason, terminalAt: event.timestamp })
  return { entries, gaps, unreadablePrecursors }
}

function initialAgentInputState(): AgentInputProjectionState {
  return { entries: new Map(), gaps: [], unreadablePrecursors: new Map() }
}

function createHeldAgentInputProjection(reader: AsyncEventReadSurface, sessionId: string): EventProjection<AgentInputProjectionState> {
  return heldProjection(reader, `agent-input:${sessionId}`, () => createEventProjection(reader, {
    name: `agent-input:${sessionId}`,
    aggregateId: `session:${sessionId}`,
    factTypes: AGENT_INPUT_FACT_TYPES,
    initialState: initialAgentInputState,
    reduce: reduceAgentInputEvent,
  }))
}

export async function loadAgentInputProjection(reader: AsyncEventReadSurface, sessionId: string): Promise<ReadonlyMap<string, AgentInputEntry>> {
  return (await createHeldAgentInputProjection(reader, sessionId).replay()).entries
}

const SESSION_AGGREGATE_PREFIX = "session:"
const QUESTION_LINE_LIMIT = 300

interface DockEntry {
  readonly kind: AgentInputEntry["kind"]
  readonly consumedBy?: string
  readonly waiting?: WaitingSession
}

interface Dock {
  readonly entries: Map<string, DockEntry>
  readonly unreadablePrecursors: Map<string, "request" | "answer">
}

/** The dock keeps request order and status but no decisions, choices or answers. */
export interface PendingInputState {
  readonly states: Map<string, Dock>
  readonly unreadable: Set<string>
}

/** The question facts of every session of a project, folded with the reducer
 *  that decides the dock, so the two never disagree. Damage stays inside its
 *  session (ARCH-SUBSTRATE-013): a corrupt row or a broken fact order moves
 *  that session from `waiting` to `unreadable`, and every other session keeps
 *  its answer. */
export interface PendingInputFold {
  readonly state: PendingInputState
  /** The sessions with a pending question, closed ones included. */
  readonly waiting: ReadonlyMap<string, WaitingSession>
  /** The sessions whose question history cannot be folded. */
  readonly unreadable: ReadonlySet<string>
  /** Folds stored question facts with no read, and passes over those that the
   *  first read covers. Every later question fact must arrive here once, in
   *  the order of its session. Answers the sessions whose docked question
   *  changed, and those that this call found unreadable. */
  advance(facts: readonly StoredFact[]): { readonly changed: ReadonlySet<string>; readonly damaged: readonly string[] }
}

/** Reads every session's question facts once, through one captured ceiling. */
export async function loadPendingInputFold(reader: AsyncEventReadSurface, restored?: { readonly state: PendingInputState; readonly questions: readonly StoredFact[] }): Promise<PendingInputFold> {
  const states = restored?.state.states ?? new Map<string, Dock>()
  const waiting = new Map<string, WaitingSession>()
  const unreadable = restored?.state.unreadable ?? new Set<string>()
  function leaveOut(sessionId: string): void {
    states.delete(sessionId)
    unreadable.add(sessionId)
  }
  /** Folds one fact and answers its session, or nothing when that session is left out already. */
  function fold(fact: StoredFact): string | undefined {
    const sessionId = fact.aggregateId.slice(SESSION_AGGREGATE_PREFIX.length)
    if (unreadable.has(sessionId)) return undefined
    try {
      const dock = states.get(sessionId) ?? { entries: new Map<string, DockEntry>(), unreadablePrecursors: new Map<string, "request" | "answer">() }
      states.set(sessionId, dock)
      const { entries, unreadablePrecursors } = dock
      const next = inputTransition(fact, entries, unreadablePrecursors)
      if (typeof next === "string") {
        const id = fact.payload.interactionId
        if (typeof id === "string" && entries.has(id)) entries.set(id, { kind: "unreadable" })
      } else {
        const id = next.payload.interactionId
        if (next.kind === "pending") {
          const line = next.payload.request[0]?.question.trim().replace(/\s+/gu, " ")
          const question = { sessionId, openedAt: fact.timestamp, ...(line ? { question: boundedText(line, QUESTION_LINE_LIMIT) } : {}) }
          entries.set(id, { kind: "pending", waiting: question })
        } else if (next.kind === "consumed") entries.set(id, { kind: "answered", consumedBy: next.payload.claimId })
        else entries.set(id, { kind: next.kind })
      }
    } catch (error) {
      if (!(error instanceof InvariantViolation)) throw error
      leaveOut(sessionId)
    }
    return sessionId
  }
  /** Brings `waiting` to the session's fold, and answers whether that changed it. */
  function place(sessionId: string): boolean {
    const prior = waiting.get(sessionId)
    const next = waitingSession(states.get(sessionId))
    if (prior?.openedAt === next?.openedAt && prior?.question === next?.question) return false
    if (next) waiting.set(sessionId, next)
    else waiting.delete(sessionId)
    return true
  }

  const query = { aggregatePrefix: SESSION_AGGREGATE_PREFIX, types: AGENT_INPUT_FACT_TYPES }
  const upper = await reader.capturePosition()
  for (let position = restored ? upper : 0; position < upper;) {
    const page = await reader.readPage(query, upper, position, true, "deferred")
    for (const fact of page.facts) {
      if (fact instanceof CorruptEventRowError) leaveOut(fact.sessionId)
      else fold(fact)
    }
    if (page.continuationPosition === null) break
    position = page.continuationPosition
    await yieldToNextTask()
  }
  if (restored) for (const fact of restored.questions) fold(fact)
  for (const sessionId of states.keys()) place(sessionId)

  return {
    state: { states, unreadable },
    waiting,
    unreadable,
    advance(facts) {
      const touched = new Set<string>()
      for (const fact of facts) {
        const sessionId = fact.position > upper ? fold(fact) : undefined
        if (sessionId !== undefined) touched.add(sessionId)
      }
      return {
        changed: new Set([...touched].filter(place)),
        damaged: [...touched].filter((sessionId) => unreadable.has(sessionId)),
      }
    },
  }
}

/** The entries keep the request order that the dock serves. */
function waitingSession(state: Dock | undefined): WaitingSession | undefined {
  for (const entry of state?.entries.values() ?? []) if (entry.waiting) return entry.waiting
  return undefined
}

/** Incrementally folds one session's question facts for transcript projection. */
export function createAgentInputCursorReader(reader: AsyncEventReadSurface, sessionId: string): AgentInputCursorReader {
  const projection = createHeldAgentInputProjection(reader, sessionId)
  return {
    async replay() {
      const state = await projection.replay()
      return { position: projection.getPosition(), entries: state.entries, gaps: state.gaps }
    },
  }
}

/** The questions of a request as a question row shows them: each image as its
 *  media type and size, never its content reference (ARCH-PROTOCOL-059). */
export function questionRows(request: readonly AgentInputQuestion[]): QuestionEntry[] {
  return request.map(({ image, choices, ...question }) => ({
    ...question,
    ...(image === undefined ? {} : { image: questionImage(image) }),
    choices: choices.map((choice) => {
      if (choice.kind === "freeform") return choice
      const { image: reference, ...option } = choice
      return reference === undefined ? option : { ...option, image: questionImage(reference) }
    }),
  }))
}

function questionImage(reference: QuestionImageReference): QuestionImage {
  return { mediaType: reference.attachment.mediaType, width: reference.width, height: reference.height }
}

function violation(event: StoredFact, kind: "orphan-event" | "duplicate-event", detail: string): InvariantViolation {
  return new InvariantViolation({ kind, eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId, detail })
}
interface StringMap<T> { [key: string]: T }
