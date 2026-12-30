import { HashMap, Option } from "effect"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { createEventProjection, parseProjectionFact, type EventProjection, type PositionedEventProjection } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { isRetiredFactVersion } from "../../../infra/substrate/store/fact-retention-registry.js"
import { normalizeRoleAssignments } from "../../config/conversion/retired-config-names.js"
import { installedConversationDeletionFacts } from "../../module-contract/module-catalog.js"
import { normalizeRoleAssignmentSnapshot, type Session } from "./schemas.js"
import { decodeSessionMetadataFactForReplay, type SessionMetadataFact } from "./session-metadata-facts.js"

export type SessionMetadataProjectionState = {
  sessions: StringMap<Session>
  /** Ids whose session a deletion mark ended. Later facts for these sessions
   *  are superseded leftovers, not corruption, so the reducer drops them
   *  silently. */
  deleted: StringMap<true>
  /** Per-session corruption captured as state (reason by id) so one bad
   *  session cannot poison the workspace-wide projection. Errored sessions
   *  are removed from `sessions` until a created/deleted fact resets them. */
  errors: StringMap<string>
}

type ActiveSessionCandidateState = {
  candidates: StringMap<true>
}

const SESSION_METADATA_FACT_TYPES = [
  "session.created",
  "session.auth.profile.selected",
  "session.label.updated",
  "session.lifecycle.changed",
  "session.chat_metadata.updated",
  "session.roles.snapshotted",
  "session.roles.updated",
  "session.roles.removed",
  "session.child.linked",
  "session.child.unlinked",
  "session.ownership.adopted",
  "session.deleted",
] as const

const log = Log.create({ service: "session-metadata-projection" })

/** The facts that state a deletion. A module's mark also ends the session that
 *  stored the workflow before v0.1.0, whose rows can outlive its deletion. */
export function storedDeletionFacts() {
  const moduleTypes = installedConversationDeletionFacts()
  return { moduleTypes, types: ["session.deleted", ...moduleTypes] }
}

/** The one workspace catalog: every session's metadata, for listing. A
 *  catch-up copies only the sessions its facts change, and a reader of a few
 *  sessions reads them through `sessionMetadataStateOf`. */
export function createSessionMetadataProjection(reader: AsyncEventReadSurface): PositionedEventProjection<PerSessionMetadataState> {
  return heldProjection(reader, "session-metadata", () => {
    const { moduleTypes } = storedDeletionFacts()
    return createEventProjection(reader, {
      name: "session-metadata",
      factTypes: [...SESSION_METADATA_FACT_TYPES, ...moduleTypes],
      ...PER_SESSION_METADATA_FOLD,
      // The mark belongs to the aggregate of the workflow run, never to the
      // one of the session that stored the workflow before v0.1.0.
      reduce: (state, event) => moduleTypes.includes(event.type)
        ? foldSessionEntries(state, event.sessionId, (draft) => endSession(draft, event.sessionId))
        : PER_SESSION_METADATA_FOLD.reduce(state, event),
    })
  })
}

/** One session's metadata, folded from its own aggregate. Opening a chat and
 *  resolving its roles need one session, and on a workspace of hundreds the
 *  catalog fold is the largest cost on the path to a ready prompt, so a
 *  single-session read never folds the workspace. The key names its own
 *  registry family: sharing the catalog's family would evict the catalog after
 *  sixty-four distinct reads and refold the workspace on the next listing. The
 *  same reducer folds both, so the two can never disagree about a session. */
export function createSingleSessionMetadataProjection(
  reader: AsyncEventReadSurface,
  sessionId: string,
): EventProjection<SessionMetadataProjectionState> {
  return heldProjection(reader, `session-metadata-one:${sessionId}`, () => createEventProjection(reader, {
    name: `session-metadata:${sessionId}`,
    aggregateId: `session:${sessionId}`,
    factTypes: SESSION_METADATA_FACT_TYPES,
    initialState,
    draft: draftState,
    reduce: reduceSessionMetadataEvent,
    reduceCorruptRow: (state, corrupt) => withError(state, corrupt.sessionId, corrupt.message),
  }))
}

/** The facts that place a session in the tree: its creation names its kind and
 *  the parent that launched it, an adoption moves it under another parent, and
 *  a deletion ends it. */
const SESSION_PLACEMENT_FACT_TYPES = [
  "session.created",
  "session.ownership.adopted",
  "session.deleted",
] as const

/** Every session's metadata, each session folded apart from the others. A
 *  fact reads and changes only its own session's entries, so a fold of one
 *  session's facts states that session as a fold of every session does, and
 *  a change copies one session's entries instead of the workspace's. */
export type PerSessionMetadataState = { readonly bySession: HashMap.HashMap<string, SessionMetadataProjectionState> }

/** The metadata state of session `id` within `state`, empty for a session it does not hold. */
export function sessionMetadataStateOf(state: PerSessionMetadataState, id: string): SessionMetadataProjectionState {
  return Option.getOrUndefined(HashMap.get(state.bySession, id)) ?? initialState()
}

/** The kind of each session that the catalog fold over `reader` holds, and
 *  `deleted` for one it holds as deleted. */
export async function catalogSessionKinds(reader: AsyncEventReadSurface): Promise<Pick<ReadonlyMap<string, string>, "get">> {
  const catalog = await createSessionMetadataProjection(reader).replay()
  return {
    get(id) {
      const { sessions, deleted } = sessionMetadataStateOf(catalog, id)
      return deleted[id] ? "deleted" : sessions[id]?.kind
    },
  }
}

function foldSessionEntries(state: PerSessionMetadataState, id: string, fold: (draft: SessionMetadataProjectionState) => SessionMetadataProjectionState): PerSessionMetadataState {
  return { bySession: HashMap.set(state.bySession, id, fold(draftState(sessionMetadataStateOf(state, id)))) }
}

function initialPerSessionState(): PerSessionMetadataState {
  return { bySession: HashMap.empty() }
}

/** The fold of every metadata reducer whose state is per session. Invalid-JSON
 *  payloads are the same corruption class as schema-invalid ones, one layer
 *  lower; both land in the session's `errors` entry, so one damaged row cannot
 *  empty the workspace catalog. */
const PER_SESSION_METADATA_FOLD = {
  initialState: initialPerSessionState,
  reduce: (state: PerSessionMetadataState, event: StoredFact) => foldSessionEntries(state, event.sessionId, (draft) => reduceSessionMetadataEvent(draft, event)),
  reduceCorruptRow: (state: PerSessionMetadataState, corrupt: CorruptEventRowError) => foldSessionEntries(state, corrupt.sessionId, (draft) => withError(draft, corrupt.sessionId, corrupt.message)),
}

/** Every session's place in the tree, folded by the metadata reducer from the
 *  placement facts alone. Owners that walk ancestors on every commit read it
 *  instead of a session's whole metadata. The fields that other facts change,
 *  such as the label or the lifecycle state, are not current in this state. */
export function createSessionPlacementProjection(reader: AsyncEventReadSurface): PositionedEventProjection<PerSessionMetadataState> {
  return heldProjection(reader, "session-placement", () => createEventProjection(reader, {
    name: "session-placement",
    factTypes: SESSION_PLACEMENT_FACT_TYPES,
    ...PER_SESSION_METADATA_FOLD,
  }))
}

/** Returns conservative active-session candidates without folding the workspace
 * catalog. The session reducer remains the lifecycle authority: callers must
 * confirm these ids through the targeted metadata reader. */
export async function listActiveSessionCandidateIds(reader: AsyncEventReadSurface): Promise<readonly string[]> {
  const { moduleTypes, types } = storedDeletionFacts()
  const factTypes = ["session.created", "session.lifecycle.changed", ...types].sort()
  // The same history can select different rows after a module changes its deletion marks.
  const key = `session-active-candidates:${JSON.stringify(factTypes)}`
  const projection = heldProjection(reader, key, () => createEventProjection(reader, {
    name: "session-active-candidates",
    // Bump for changes to the state, candidate rules, metadata decoding or fact retirement.
    foldVersion: 1,
    factTypes,
    initialState: (): ActiveSessionCandidateState => ({ candidates: {} }),
    draft: (state): ActiveSessionCandidateState => ({ candidates: { ...state.candidates } }),
    reduce: (state, event) => {
      setEntry(state.candidates, event.sessionId, !moduleTypes.includes(event.type) && canBeActive(state, event) ? true : undefined)
      return state
    },
    // A corrupt queried row cannot safely exclude a session. The targeted
    // reducer read decides whether the candidate is actually active.
    reduceCorruptRow: (state, corrupt) => {
      state.candidates[corrupt.sessionId] = true
      return state
    },
  }))
  return Object.keys((await projection.replay()).candidates)
}

/** Every readable session of `state`, the most recently updated first. */
export function sessionsFromProjection(state: PerSessionMetadataState): Array<{ id: string; data: Session }> {
  return [...readableSessions(state)]
    .map(([id, data]) => ({ id, data, updatedAt: Date.parse(data.lastUpdated) }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ id, data }) => ({ id, data }))
}

/** Every readable session of `state`, in no stated order.
 *  @yields {[string, Session]} The id of the session and its metadata. */
export function* readableSessions(state: PerSessionMetadataState): Generator<[string, Session]> {
  for (const [id, entries] of state.bySession) {
    const session = entries.sessions[id]
    if (session !== undefined) yield [id, session]
  }
}

/** Each session of `state` that its corruption removed.
 *  @yields {[string, string]} The id of the session and the reason. */
export function* sessionMetadataErrors(state: PerSessionMetadataState): Generator<[string, string]> {
  for (const [id, entries] of state.bySession) {
    const reason = entries.errors[id]
    if (reason !== undefined) yield [id, reason]
  }
}

/** Recovers only fields that survive the strict metadata boundary. Every read
 * shares one advancing workspace fold. */
export async function recoverSessionMetadata(reader: AsyncEventReadSurface, sessionId: string): Promise<Session | null> {
  return sessionMetadataStateOf(await recoverableMetadataProjection(reader).replay(), sessionId).sessions[sessionId] ?? null
}

/** Every session's fields that survive the strict metadata boundary. */
export function recoverableMetadataProjection(reader: AsyncEventReadSurface): PositionedEventProjection<PerSessionMetadataState> {
  return heldProjection(reader, "session-metadata-recovery", () => createEventProjection(reader, {
    name: "session-metadata-recovery",
    factTypes: SESSION_METADATA_FACT_TYPES,
    initialState: initialPerSessionState,
    reduce: (state, event) => foldSessionEntries(state, event.sessionId, (draft) => foldRecoverableSessionMetadata([event], draft)),
    reduceCorruptRow: (state) => state,
  }))
}

// Skips each fact that would error its session. A fact reads and changes only
// its own session's entries, so it folds into a draft of those entries alone,
// which replaces them only when the session stays readable. No field survives
// a creation in a retired version, so it ends its session here, and the rows
// after it are not reported one by one as facts without a creation.
function foldRecoverableSessionMetadata(
  events: readonly (StoredFact | CorruptEventRowError)[],
  state = initialState(),
): SessionMetadataProjectionState {
  for (const event of events) {
    if (event instanceof CorruptEventRowError) continue
    const id = event.sessionId
    if (isRetiredFactVersion(event.type, event.version)) {
      endSession(state, id)
      continue
    }
    const draft = reduceSessionMetadataEvent({
      sessions: entryOf(state.sessions, id),
      deleted: entryOf(state.deleted, id),
      errors: entryOf(state.errors, id),
    }, event)
    if (draft.errors[id] !== undefined) continue
    setEntry(state.sessions, id, draft.sessions[id])
    setEntry(state.deleted, id, draft.deleted[id])
  }
  return state
}

function entryOf<V>(record: StringMap<V>, id: string): StringMap<V> {
  const value = record[id]
  return value === undefined ? {} : { [id]: value }
}

function setEntry<V>(record: StringMap<V>, id: string, value: V | undefined): void {
  // oxlint-disable-next-line typescript/no-dynamic-delete -- the fold edits a catch-up's own draft in place; a copying omit would make it quadratic again.
  if (value === undefined) delete record[id]
  else record[id] = value
}

function initialState(): SessionMetadataProjectionState {
  return { sessions: {}, deleted: {}, errors: {} }
}

function draftState(state: SessionMetadataProjectionState): SessionMetadataProjectionState {
  return { sessions: { ...state.sessions }, deleted: { ...state.deleted }, errors: { ...state.errors } }
}

/** Only these fields decide the title and order of a closed chat. */
export type SessionTitle = Pick<Session, "label" | "name" | "shortLabel" | "userNamed" | "lifecycleState" | "createdAt" | "lastUpdated">

function updateTitle<T extends SessionTitle>(existing: T, fact: Extract<SessionMetadataFact, { type: "session.label.updated" | "session.lifecycle.changed" }>): T {
  // A generated title can race the writer's pre-append gate. User naming wins.
  if (fact.type === "session.label.updated" && existing.userNamed && !fact.payload.userNamed) return existing
  return { ...existing, ...fact.payload }
}

/** Fold a creation or title decoration without retaining provider or execution
 *  metadata. An unreadable decoration leaves the last readable title intact. */
export function reduceSessionTitle(existing: SessionTitle | undefined, event: StoredFact): SessionTitle | undefined {
  if (event.type === "session.created") {
    const session = reduceSessionMetadataEvent(initialState(), event).sessions[event.sessionId]
    if (!session) return undefined
    const { label, name, shortLabel, userNamed, lifecycleState, createdAt, lastUpdated } = session
    return { label, name, shortLabel, userNamed, lifecycleState, createdAt, lastUpdated }
  }
  const fact = decodeStoredSessionMetadataFactForReplay(event)
  if (existing && (fact?.type === "session.label.updated" || fact?.type === "session.lifecycle.changed")) return updateTitle(existing, fact)
  return existing
}

// Total over arbitrary stored events: anything malformed lands in
// `state.errors` instead of throwing, so one corrupt session cannot poison
// the workspace-wide projection or block listing the rest. A creation or
// profile row that no version reads errors the session; an unreadable decoration
// is reported and skipped, because the session it decorates is still the one
// the preceding rows describe. It changes the state it is given, which is a
// draft the caller owns, and only the entries of the fact's own session.
export function reduceSessionMetadataEvent(
  state: SessionMetadataProjectionState,
  event: StoredFact,
): SessionMetadataProjectionState {
  const id = event.sessionId
  const identity = event.type === "session.created" || event.type === "session.auth.profile.selected"
  let fact: SessionMetadataFact | undefined
  try {
    fact = decodeStoredSessionMetadataFactForReplay(event)
  } catch (err) {
    if (identity) return withError(state, id, errorMessage(err))
    if (state.errors[id] !== undefined || state.deleted[id]) return state
    log.warn("session metadata decoration skipped", { sessionId: id, eventType: event.type, eventId: event.id, reason: errorMessage(err) })
    return state
  }
  if (!fact) {
    if (identity) return withError(state, id, "unrecoverable session metadata", !isRetiredFactVersion(event.type, event.version))
    if (state.errors[id] !== undefined || state.deleted[id]) return state
    log.warn("session metadata decoration skipped", { sessionId: id, eventType: event.type, eventId: event.id, reason: "no registered version reads it" })
    return state
  }

  const existing = state.sessions[id]
  switch (fact.type) {
    case "session.created":
      state.sessions[id] = replayCreatedSession(fact.payload)
      setEntry(state.deleted, id, undefined)
      setEntry(state.errors, id, undefined)
      return state
    case "session.auth.profile.selected":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, { ...existing, authProfileId: fact.payload.authProfileId })
    case "session.label.updated":
    case "session.lifecycle.changed":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, updateTitle(existing, fact))
    case "session.chat_metadata.updated":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, { ...existing, ...fact.payload })
    case "session.roles.snapshotted":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, { ...existing, roleAssignments: normalizeRoleAssignmentSnapshot(fact.payload.roles), lastUpdated: fact.payload.lastUpdated })
    case "session.roles.updated":
      if (!existing) return withoutProducer(state, event)
      if (existing.roleAssignments === undefined) return withError(state, id, `role assignment update before snapshot for ${id}`)
      return putSession(state, id, {
        ...existing,
        roleAssignments: {
          ...existing.roleAssignments,
          overrides: {
            ...existing.roleAssignments.overrides,
            ...normalizeRoleAssignments({ [fact.payload.roleId]: fact.payload.assignment }),
          },
        },
        lastUpdated: fact.payload.lastUpdated,
      })
    case "session.roles.removed":
      if (!existing) return withoutProducer(state, event)
      if (existing.roleAssignments === undefined) return withError(state, id, `role assignment removal before snapshot for ${id}`)
      return putSession(state, id, {
        ...existing,
        roleAssignments: {
          defaults: omitKey(existing.roleAssignments.defaults, fact.payload.roleId),
          overrides: omitKey(existing.roleAssignments.overrides, fact.payload.roleId),
        },
        lastUpdated: fact.payload.lastUpdated,
      })
    case "session.child.linked":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, linkChild(existing, fact.payload.childSessionId))
    case "session.child.unlinked":
      if (!existing) return withoutProducer(state, event)
      return putSession(state, id, unlinkChild(existing, fact.payload.childSessionId))
    case "session.ownership.adopted":
      if (!existing) return withoutProducer(state, event)
      if (existing.kind === "chat") {
        return withError(state, id, `cannot apply workflow ownership adoption to ${existing.kind} session ${id}`)
      }
      return putSession(state, id, {
        ...existing,
        launchedFrom: {
          parentSessionId: fact.payload.parentSessionId,
          conversationId: fact.payload.parentConversationId,
          toolUseId: fact.payload.toolUseId,
        },
        lastUpdated: fact.payload.lastUpdated,
      })
    case "session.deleted":
      return endSession(state, id)
  }
}

function endSession(state: SessionMetadataProjectionState, id: string): SessionMetadataProjectionState {
  setEntry(state.sessions, id, undefined)
  state.deleted[id] = true
  setEntry(state.errors, id, undefined)
  return state
}

/** Whether the session of a creation, lifecycle, or deletion fact can be active
 *  after it. No reader opens a session whose creation is in a retired version,
 *  so it has no work to continue. Any other creation that does not read cannot
 *  exclude its session, and a lifecycle change or deletion that does not read
 *  leaves the earlier answer. */
function canBeActive(state: ActiveSessionCandidateState, event: StoredFact): boolean {
  if (isRetiredFactVersion(event.type, event.version)) return false
  let fact: SessionMetadataFact | undefined
  try {
    fact = decodeStoredSessionMetadataFactForReplay(event)
  } catch {
    fact = undefined
  }
  if (fact?.type === "session.created" || fact?.type === "session.lifecycle.changed") return fact.payload.lifecycleState === "active"
  if (fact?.type === "session.deleted") return false
  return event.type === "session.created" || state.candidates[event.sessionId] === true
}

function decodeStoredSessionMetadataFactForReplay(event: StoredFact): SessionMetadataFact | undefined {
  return parseProjectionFact(event, decodeSessionMetadataFactForReplay)
}

function putSession(state: SessionMetadataProjectionState, id: string, session: Session): SessionMetadataProjectionState {
  state.sessions[id] = session
  return state
}

/** `report` is false for a creation in a retired version: its chat is normally
 *  deleted, and a chat that stays shows the error in the catalog. */
function withError(state: SessionMetadataProjectionState, id: string, reason: string, report = true): SessionMetadataProjectionState {
  if (report) log.warn("session metadata projection error", { sessionId: id, reason })
  setEntry(state.sessions, id, undefined)
  state.errors[id] = reason
  return state
}

function withoutProducer(state: SessionMetadataProjectionState, event: StoredFact): SessionMetadataProjectionState {
  // An error that already removed the session explains this fact too.
  if (state.deleted[event.sessionId] || state.errors[event.sessionId] !== undefined) return state
  return withError(state, event.sessionId, `session.created has not been observed for ${event.sessionId} (${event.id})`)
}

function omitKey<V>(record: StringMap<V>, id: string): StringMap<V> {
  if (!(id in record)) return record
  const { [id]: _removed, ...rest } = record
  return rest
}

// A child that joins or leaves a session is not that session's own activity,
// so its time stays: forking a chat must not show the source as just used.
function linkChild(session: Session, childSessionId: string): Session {
  const children = session.childSessionIds ?? []
  if (children.includes(childSessionId)) return session
  return { ...session, childSessionIds: [...children, childSessionId] }
}

function unlinkChild(session: Session, childSessionId: string): Session {
  const children = session.childSessionIds ?? []
  if (!children.includes(childSessionId)) return session
  const nextChildren = children.filter((child) => child !== childSessionId)
  const updated: Session = { ...session, childSessionIds: nextChildren }
  if (nextChildren.length === 0) delete updated.childSessionIds
  return updated
}

function replayCreatedSession(session: Session): Session {
  return session.roleAssignments === undefined
    ? session
    : { ...session, roleAssignments: normalizeRoleAssignmentSnapshot(session.roleAssignments) }
}
interface StringMap<T> { [key: string]: T }

/** Resolves the durable owning chat without using a viewer or live runner. */
export async function owningChat(reader: AsyncEventStateReadSurface, sessionId: string) {
  const placements = await createSessionPlacementProjection(reader).replay()
  let id = sessionId
  let current = sessionMetadataStateOf(placements, sessionId).sessions[sessionId]
  while (current && (current.kind === "subagent" || current.kind === "workflow-agent")) {
    const parent = current.launchedFrom.parentSessionId
    id = parent
    current = sessionMetadataStateOf(placements, parent).sessions[parent]
  }
  return current?.kind === "chat" ? { ...current, id } : undefined
}
