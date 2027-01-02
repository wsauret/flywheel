import { randomUUID } from "node:crypto"
import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createBackgroundLane, durationMs } from "../../../infra/diagnostics/operation-log.js"
import { CorruptEventRowError, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { sleepUntil, systemWallClock, type WallClock } from "../../../infra/timing/wall-clock-sleep.js"
import { catchUpDomain, type CatchUpView } from "../../../protocol/modules/catch-up/index.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { AccountProjectModuleServices } from "../../app-service/account/projects/account-module-services.js"
import { ProjectExecutionStopping } from "../../app-service/executor/project-execution-channel.js"
import { prepareSessionFactAppend } from "../../session/persistence/session-fact-writer.js"
import { readCatchUp } from "./answer.js"
import { agentMessage, catchUpRequest, ENTRIES_FACT_TYPE, entriesOf, isChat, isPersonMessage, readAbsence, readEndedAgents, type AbsenceEvidence } from "./evidence.js"
import { CATCH_UP_FACT_TYPES, parseCatchUpFact, type CatchUpFact, type CatchUpWritten } from "./facts.js"
import { decodeWriteAnswer, WRITE_CATCH_UP_TASK, type WriteRequest } from "./write-request.js"

const log = Log.create({ service: "catch-up" })

/** How long a person is away before a catch-up is written, and the shortest time between two of one session. */
const AWAY_MS = 60 * 60_000
/** Writing took 12 to 44 s in the tests. Past this, the attempt failed. */
const WRITE_LIMIT_MS = 180_000
const DELETED_FACT_TYPE = "session.deleted"
const TURN_STARTED_FACT_TYPE = "chat.turn.started"
const TURN_STOPPED_FACT_TYPE = "chat.turn.stopped"
const SESSION_PREFIX = "session:"

type Services = Pick<AccountProjectModuleServices, "projectionReader" | "eventWriter" | "onStored" | "onSelectionChanged" | "publish" | "enabled" | "runTask" | "onPersonMessage" | "reportDeadline"> & {
  readonly clientPlaces: () => Pick<ReturnType<AccountProjectModuleServices["clientPlaces"]>, "present" | "subscribe">
}

interface Writing { readonly view: CatchUpView; readonly stop: AbortController }

/** What the service holds of one chat that a person was at. Every stored fact of the session advances it from its own
 *  payload, and only a catch-up that is due reads the conversation. */
interface Absence {
  /** When the person was last at the session, as far as it is known. */
  leftAt?: number
  /** The newest message of the person that the service knows, by its store position. */
  person: number
  /** When the person last wrote, as far as it is known. They can write after they left: a held message is stored when the
   *  agent takes it up, and a client can send without showing the session. */
  personAt: number
  /** The newest message of the agent that the service saw stored. */
  newest: number
  /** The person was at the session up to this store position, or the written catch-up still held there. */
  seen: number
  /** The store can hold messages of the agent that no decision covers and that the service did not see. */
  unseen: boolean
  written?: CatchUpWritten & { readonly position: number; readonly at: number }
  declined?: { readonly through: number; readonly position: number }
  /** When the last attempt failed, also one whose failure the store refused. */
  failedAt: number
  dismissed?: { readonly position: number; readonly at: number }
  /** The one look at what the store got after the last decision while no service followed the session. */
  following?: Promise<void>
  /** The look at whether the written catch-up still holds. */
  reviewing?: Promise<void>
  /** A catch-up is being decided or written. */
  busy: boolean
  writing?: Writing
}

type ChangedFact = { [Type in CatchUpFact["type"]]: Pick<Extract<CatchUpFact, { type: Type }>, "type" | "actor" | "payload"> }[CatchUpFact["type"]]

export interface CatchUpService {
  /** Starts after the account's clients can connect. */
  start(): void
  /** The session's catch-up for its clients, and the position of its cursor that the view covers. */
  snapshot(sessionId: string, position: () => number): Promise<{ readonly view: CatchUpView | null; readonly snapshotPosition: number }>
  /** The person dismissed the catch-up `id` of the session. One that is gone already changes nothing. */
  dismiss(sessionId: string, id: string): Promise<void>
  dispose(): Promise<void>
}

export const catchUpService = moduleServiceHandle<CatchUpService>("catch-up")

/** The one owner of the project's catch-ups (PI-INTERACTION-333). It runs in the account service, which knows where the
 *  person is, and a project task does the model's part. One timer serves every session: a catch-up is due one hour after
 *  the person left, then at most once an hour, and only after new messages. What it did is in the store, so a restart
 *  goes on from there. The next due time is left with the account when the project closes, which opens the project for it. */
export function createCatchUpService(services: Services, clock: WallClock = systemWallClock): CatchUpService {
  const { projectionReader: reader, eventWriter: writer, enabled } = services
  const absences = new Map<string, Absence>()
  const due = new Map<string, number>()
  const disposal = new AbortController()
  const tasks = new Set<Promise<void>>()
  // Several sessions can be due at once after a restart. Their catch-ups are written one after another, and a person who
  // arrives waits for none of them.
  const unattended = createBackgroundLane(log, "catch-up")
  const unsubscribes: (() => void | Promise<void>)[] = []
  let present: ReadonlySet<string> = new Set()
  let loading: Promise<void> | undefined
  let heldWhileLoading: StoredFact[] = []
  let loaded = false
  let alarm: { readonly at: number; readonly stop: AbortController } | undefined

  const absenceOf = (sessionId: string): Absence => {
    const held = absences.get(sessionId)
    if (held) return held
    const absence: Absence = { person: -1, personAt: 0, newest: -1, seen: -1, unseen: true, failedAt: 0, busy: false }
    absences.set(sessionId, absence)
    return absence
  }
  const own = (work: Promise<void>, sessionId: string): void => {
    const task = work.catch((error: unknown) => {
      if (!disposal.signal.aborted) log.warn("catch-up step failed", { sessionId, error: errorMessage(error) })
    }).finally(() => { tasks.delete(task) })
    tasks.add(task)
  }

  /** The written catch-up that still stands: no dismissal, no newer decision and no message of the person came after it. */
  const standing = ({ written, declined, dismissed, person }: Absence) =>
    written !== undefined && written.position > Math.max(declined?.position ?? -1, dismissed?.position ?? -1) && person <= written.through ? written : undefined
  const viewOf = (absence: Absence): CatchUpView | null => {
    if (!enabled()) return null
    const written = standing(absence)
    if (written) return { id: written.id, since: written.since, anchor: written.anchor, content: written.content }
    return absence.writing?.view ?? null
  }
  const publish = (sessionId: string): void => {
    const absence = absences.get(sessionId)
    services.publish({ cursor: sessionDomainCursor(catchUpDomain.domain, sessionId), payload: { kind: "catch-up.changed", view: absence ? viewOf(absence) : null } })
  }

  /** The store position that the last decision covers, or -1 before the first one. */
  const decidedThrough = ({ written, declined, dismissed }: Absence): number =>
    Math.max(written?.through ?? -1, declined?.through ?? -1, dismissed?.position ?? -1)
  /** When the next catch-up can be written, or undefined while the agent wrote nothing that a decision does not cover. */
  const eligibleAt = (absence: Absence): number | undefined => {
    if (!absence.unseen && absence.newest <= Math.max(absence.person, decidedThrough(absence))) return undefined
    return Math.max(absence.leftAt ?? 0, absence.personAt, absence.written?.at ?? 0, absence.failedAt) + AWAY_MS
  }
  const isEligible = (absence: Absence, at: number): boolean => (eligibleAt(absence) ?? Infinity) <= at
  const dueAt = (sessionId: string, absence: Absence): number | undefined =>
    !enabled() || absence.leftAt === undefined || absence.busy || present.has(sessionId) ? undefined : eligibleAt(absence)

  function schedule(sessionId: string): void {
    const absence = absences.get(sessionId)
    const at = absence && dueAt(sessionId, absence)
    if (at === undefined) {
      due.delete(sessionId)
      return
    }
    due.set(sessionId, at)
    // An alarm that is too early wakes once for nothing, so a change never looks at the other sessions.
    if (alarm === undefined || at < alarm.at) setAlarm(at)
  }

  function setAlarm(at: number | undefined): void {
    alarm?.stop.abort()
    alarm = undefined
    if (at === undefined || disposal.signal.aborted) return
    const stop = new AbortController()
    alarm = { at, stop }
    const signal = AbortSignal.any([stop.signal, disposal.signal])
    void sleepUntil(at, signal, clock).then(() => {
      if (signal.aborted) return
      const now = clock.now()
      let later: number | undefined
      for (const [sessionId, time] of due) {
        if (time > now) later = Math.min(later ?? time, time)
        else {
          due.delete(sessionId)
          unattended.runInBackground("write", async () => {
            const absence = absences.get(sessionId)
            const current = absence && dueAt(sessionId, absence)
            if (absence && current !== undefined && current <= clock.now()) await write(sessionId, absence, clock.now())
          })
        }
      }
      setAlarm(later)
    })
  }

  /** Folds one of the module's own facts. */
  function fold(fact: StoredFact): void {
    const sessionId = fact.sessionId
    let decoded: CatchUpFact
    try {
      decoded = parseProjectionFact(fact, parseCatchUpFact)
    } catch (error) {
      log.warn("catch-up fact unreadable; the session goes on without it", { sessionId, type: fact.type, version: fact.version, kind: error instanceof Error ? error.name : typeof error })
      return
    }
    const absence = absenceOf(sessionId)
    switch (decoded.type) {
      case "catch_up.left":
        absence.leftAt = fact.timestamp
        absence.seen = fact.position
        break
      case "catch_up.written":
        absence.written = { ...decoded.payload, position: fact.position, at: fact.timestamp }
        absence.unseen = false
        break
      case "catch_up.declined":
        absence.declined = { through: decoded.payload.through, position: fact.position }
        if (decoded.payload.reason === "failed") absence.failedAt = fact.timestamp
        absence.unseen = false
        break
      case "catch_up.dismissed":
        absence.dismissed = { position: fact.position, at: fact.timestamp }
        break
    }
  }
  async function record(sessionId: string, fact: ChangedFact): Promise<void> {
    fold(await writer.append(prepareSessionFactAppend(sessionId, { ...fact, version: 1 })))
  }

  /** Advances the sessions by what the store committed. A session that no person was at is not followed: its first
   *  visit reads what it needs. */
  function advance(facts: readonly StoredFact[]): void {
    for (const fact of facts) {
      const { sessionId } = fact
      const absence = absences.get(sessionId)
      if (absence === undefined) continue
      if (fact.type === DELETED_FACT_TYPE && fact.aggregateId === `${SESSION_PREFIX}${sessionId}`) {
        absence.writing?.stop.abort()
        absences.delete(sessionId)
        due.delete(sessionId)
        continue
      }
      if (fact.type !== ENTRIES_FACT_TYPE) continue
      note(absence, fact)
      if (present.has(sessionId)) absence.seen = fact.position
      schedule(sessionId)
    }
  }

  /** Takes the messages of one stored batch. */
  function note(absence: Absence, fact: StoredFact): void {
    for (const entry of entriesOf(fact)) {
      if (isPersonMessage(entry)) personWrote(fact.sessionId, absence, fact)
      else if (agentMessage(entry)) absence.newest = Math.max(absence.newest, fact.position)
    }
  }

  function personWrote(sessionId: string, absence: Absence, { position, timestamp }: StoredFact): void {
    const shown = viewOf(absence) !== null
    absence.person = Math.max(absence.person, position)
    absence.personAt = Math.max(absence.personAt, timestamp)
    absence.writing?.stop.abort()
    delete absence.writing
    if (shown) publish(sessionId)
  }

  /** The runtime took a message of the person. One that it holds reaches the conversation later, or after a restart, so
   *  the end of a catch-up is stored now. */
  async function personSent(sessionId: string): Promise<void> {
    const sentAt = clock.now()
    await load()
    const absence = absences.get(sessionId)
    if (!absence) return
    absence.personAt = Math.max(absence.personAt, sentAt)
    const ended = standing(absence) ?? absence.writing?.view
    if (ended) await end(sessionId, absence, ended.id, "message")
    else schedule(sessionId)
  }

  async function end(sessionId: string, absence: Absence, id: string, cause: "dismissal" | "message"): Promise<void> {
    absence.writing?.stop.abort()
    await record(sessionId, { type: "catch_up.dismissed", actor: "user", payload: { id } })
    delete absence.writing
    log.info("catch-up dismissed", { sessionId, catchUpId: id, cause })
    publish(sessionId)
    schedule(sessionId)
  }

  /** Reads the module's facts and the turns of the chats once. Each of them is one of a few for each chat. */
  function load(): Promise<void> {
    loading ??= (async () => {
      const upper = await reader.capturePosition()
      const turns = new Map<string, { readonly position: number; readonly working: boolean }>()
      for (let position = 0; position < upper;) {
        const page = await reader.readPage({ aggregatePrefix: SESSION_PREFIX, types: [...CATCH_UP_FACT_TYPES, DELETED_FACT_TYPE, TURN_STARTED_FACT_TYPE, TURN_STOPPED_FACT_TYPE] }, upper, position, true, "deferred")
        for (const fact of page.facts) {
          if (fact instanceof CorruptEventRowError) continue
          if (fact.type === DELETED_FACT_TYPE) absences.delete(fact.sessionId)
          else if (fact.type === TURN_STARTED_FACT_TYPE || fact.type === TURN_STOPPED_FACT_TYPE) turns.set(fact.sessionId, { position: fact.position, working: fact.type === TURN_STARTED_FACT_TYPE })
          else fold(fact)
        }
        if (page.continuationPosition === null) break
        position = page.continuationPosition
        await yieldToNextTask()
      }
      for (const [sessionId, absence] of absences) {
        // Only a turn that still worked at the last decision, or a later one, can have written what it does not cover.
        // That says only that a look is worth its read: `follow` finds the messages when the catch-up is due.
        const turn = turns.get(sessionId)
        const decided = decidedThrough(absence)
        absence.unseen = decided < 0 || turn !== undefined && (turn.working || turn.position > decided)
      }
      loaded = true
      advance(heldWhileLoading)
      heldWhileLoading = []
      for (const sessionId of absences.keys()) schedule(sessionId)
    })().catch((error: unknown) => {
      // The next request reads again, and that read covers what this one missed.
      loading = undefined
      absences.clear()
      heldWhileLoading = []
      throw error
    })
    return loading
  }

  /** Takes once what the store got after the last decision while no service followed the session. Before the first
   *  decision there is nothing to compare with, and the catch-up itself reads back to the person's message. */
  function follow(absence: Absence, sessionId: string): Promise<void> {
    absence.following ??= (async () => {
      const decided = decidedThrough(absence)
      if (decided < 0) return
      const upper = await reader.capturePosition()
      for (let position = decided; position < upper;) {
        const page = await reader.readPage({ sessionId, types: [ENTRIES_FACT_TYPE] }, upper, position, true, "deferred")
        for (const fact of page.facts) if (!(fact instanceof CorruptEventRowError)) note(absence, fact)
        if (page.continuationPosition === null) break
        position = page.continuationPosition
        await yieldToNextTask()
      }
      absence.unseen = false
    })().catch((error: unknown) => {
      delete absence.following
      throw error
    })
    return absence.following
  }

  /** Ends a written catch-up that the agent's later messages cover. It reads only after the agent wrote while the person was
   *  away, so a box that the person looks at never goes because of new messages. */
  function review(absence: Absence, sessionId: string): Promise<void> {
    absence.reviewing ??= (async () => {
      const written = standing(absence)
      if (!enabled() || !written || absence.newest <= Math.max(absence.seen, written.through)) return
      const through = await reader.capturePosition()
      const evidence = await readAbsence(reader, sessionId, through, absence.dismissed?.position)
      if (standing(absence) !== written) return
      if (evidence?.covered) await cover(sessionId, absence, through, evidence.messages)
      else absence.seen = Math.max(absence.seen, through)
    })().finally(() => { delete absence.reviewing })
    return absence.reviewing
  }

  /** Records that the agent's own messages through `through` need no catch-up, which also ends an older one. */
  async function cover(sessionId: string, absence: Absence, through: number, messages: number): Promise<void> {
    const shown = viewOf(absence) !== null
    absence.writing?.stop.abort()
    await record(sessionId, { type: "catch_up.declined", actor: "flywheel", payload: { through, reason: "covered" } })
    delete absence.writing
    log.info("no catch-up needed", { sessionId, through, messages })
    if (shown) publish(sessionId)
  }

  /** The session's state once a person is at it for the first time, or undefined for a session of an agent. */
  async function admit(sessionId: string): Promise<Absence | undefined> {
    await load()
    return absences.get(sessionId) ?? (await isChat(reader, sessionId) ? absenceOf(sessionId) : undefined)
  }

  async function arrive(sessionId: string, at: number): Promise<void> {
    const absence = await admit(sessionId)
    if (!absence || !enabled()) return
    await follow(absence, sessionId)
    await review(absence, sessionId)
    if (standing(absence)) {
      // The box that the person sees now stays as it is. A newer one would move it.
      absence.writing?.stop.abort()
      return
    }
    if (present.has(sessionId) && isEligible(absence, at)) await write(sessionId, absence, at)
  }

  async function leave(sessionId: string, at: number): Promise<void> {
    const absence = await admit(sessionId)
    if (!absence) return
    absence.leftAt = Math.max(absence.leftAt ?? 0, at)
    // A person who came back meanwhile needs no record of this moment, and a module that is off keeps none.
    if (present.has(sessionId) || !enabled()) return
    await record(sessionId, { type: "catch_up.left", actor: "user", payload: {} })
    schedule(sessionId)
  }

  /** Decides whether the absence that ends at `at`, or lasts until then, needs a catch-up, and writes it. */
  async function write(sessionId: string, absence: Absence, at: number): Promise<void> {
    if (!enabled() || disposal.signal.aborted || absence.busy) return
    absence.busy = true
    try {
      await follow(absence, sessionId)
      absence.leftAt ??= await lastRead(sessionId)
      if (!isEligible(absence, at)) return
      const through = await reader.capturePosition()
      const evidence = await readAbsence(reader, sessionId, through, absence.dismissed?.position)
      if (absences.get(sessionId) !== absence || disposal.signal.aborted) return
      if (evidence) {
        absence.person = Math.max(absence.person, evidence.person.position)
        absence.personAt = Math.max(absence.personAt, evidence.person.at)
      } else if (present.has(sessionId)) {
        // A visit to a chat with no news decides nothing. The service sees each message that comes from here on.
        absence.unseen = false
        return
      }
      // A message of the person, also one that came since the evidence was read, can make the absence too short.
      if (!isEligible(absence, at)) return
      if (evidence === undefined || evidence.messages < 2 || evidence.covered) await cover(sessionId, absence, through, evidence?.messages ?? 0)
      else await request(sessionId, absence, evidence, through)
    } catch (error) {
      // No fact can say so when the store refuses it, and without the time the next attempt would follow at once.
      absence.failedAt = clock.now()
      throw error
    } finally {
      absence.busy = false
      schedule(sessionId)
    }
  }

  /** When the person last read a session that they left before catch-ups were recorded. */
  async function lastRead(sessionId: string): Promise<number> {
    const [receipt] = await reader.readLatestByAggregateAndTypes(`${SESSION_PREFIX}${sessionId}`, ["chat.read.recorded"])
    return receipt?.timestamp ?? 0
  }

  async function request(sessionId: string, absence: Absence, evidence: AbsenceEvidence, through: number): Promise<void> {
    // The person came back to an older catch-up while this one was decided.
    if (standing(absence) && present.has(sessionId)) return
    const started = performance.now()
    const { dismissed } = absence
    const writing: Writing = {
      view: { id: randomUUID(), since: dismissed && dismissed.position > evidence.person.position ? dismissed.at : evidence.person.at, anchor: evidence.anchor },
      stop: new AbortController(),
    }
    absence.writing = writing
    const signal = AbortSignal.any([writing.stop.signal, disposal.signal, AbortSignal.timeout(WRITE_LIMIT_MS)])
    publish(sessionId)
    const fields = { sessionId, catchUpId: writing.view.id, through, messages: evidence.messages }
    try {
      const agents = await readEndedAgents(reader, sessionId, through, Math.max(evidence.person.position, dismissed?.position ?? 0))
      const { text, sources } = catchUpRequest(evidence, agents)
      const outcome = await services.runTask({ module: "catch-up", task: WRITE_CATCH_UP_TASK, input: { sessionId, evidence: text } satisfies WriteRequest }, signal).then(decodeWriteAnswer, (error: unknown) => {
        if (error instanceof ProjectExecutionStopping) return undefined
        if (!withdrawn(writing)) log.warn("catch-up request failed", { ...fields, error: errorMessage(error) })
        return { kind: "failed", reason: "task" } as const
      })
      // The person wrote or came back to an older catch-up, or the project closes: nothing was decided about this range.
      if (outcome === undefined || withdrawn(writing) || absences.get(sessionId) !== absence) return
      const content = outcome.kind === "answered" ? readCatchUp(outcome.text, sources) : undefined
      if (content) await record(sessionId, { type: "catch_up.written", actor: "flywheel", payload: { ...writing.view, through, content } })
      else await record(sessionId, { type: "catch_up.declined", actor: "flywheel", payload: { through, reason: "failed" } })
      log.info(content ? "catch-up written" : "catch-up failed", {
        ...fields, agents: agents.length, evidenceChars: text.length, durationMs: durationMs(started),
        ...(content ? { lines: content.needsYou.length + content.done.length + content.open.length } : { reason: outcome.kind === "failed" ? outcome.reason : "unreadable answer" }),
      })
    } finally {
      if (absence.writing === writing) delete absence.writing
      if (absences.get(sessionId) === absence) publish(sessionId)
    }
  }
  const withdrawn = (writing: Writing): boolean => writing.stop.signal.aborted || disposal.signal.aborted

  function placesChanged(): void {
    const now = services.clientPlaces().present()
    const before = present
    present = now
    for (const sessionId of now) {
      if (before.has(sessionId)) continue
      due.delete(sessionId)
      own(arrive(sessionId, clock.now()), sessionId)
    }
    for (const sessionId of before) if (!now.has(sessionId)) own(leave(sessionId, clock.now()), sessionId)
  }

  return {
    start() {
      unsubscribes.push(
        services.onStored((facts) => { if (loaded) advance(facts); else if (loading) heldWhileLoading.push(...facts) }),
        // A request that runs settles when the module turns off, and its catch-up stays hidden (ARCH-RUNTIME-068).
        services.onSelectionChanged(() => {
          for (const [sessionId, absence] of absences) {
            if (absence.written || absence.writing) publish(sessionId)
            schedule(sessionId)
          }
        }),
        services.onPersonMessage((sessionId) => { own(personSent(sessionId), sessionId) }),
        services.clientPlaces().subscribe(placesChanged),
      )
      placesChanged()
      void load().catch((error: unknown) => { if (!disposal.signal.aborted) log.warn("catch-ups not loaded; the next visit loads them", { error: errorMessage(error) }) })
    },
    async snapshot(sessionId, position) {
      await load()
      const absence = absences.get(sessionId)
      if (absence) {
        await follow(absence, sessionId)
        await review(absence, sessionId)
      }
      return { view: absence ? viewOf(absence) : null, snapshotPosition: position() }
    },
    async dismiss(sessionId, id) {
      await load()
      const absence = absences.get(sessionId)
      if (absence && viewOf(absence)?.id === id) await end(sessionId, absence, id, "dismissal")
    },
    async dispose() {
      for (const unsubscribe of unsubscribes) await unsubscribe()
      // The person leaves every session with the project. A crash leaves the time of the visit before.
      const left = [...present]
      present = new Set()
      if (loaded) for (const sessionId of left) await leave(sessionId, clock.now()).catch((error: unknown) => { log.warn("the end of a visit was not recorded", { sessionId, error: errorMessage(error) }) })
      const times = [...absences].flatMap(([sessionId, absence]) => dueAt(sessionId, { ...absence, busy: false }) ?? [])
      disposal.abort()
      setAlarm(undefined)
      await Promise.all([...tasks, unattended.settled()])
      await services.reportDeadline("catch-up", times.length === 0 ? null : Math.min(...times)).catch((error: unknown) => {
        log.warn("the next catch-up was not left with the account; the project's next open writes it", { error: errorMessage(error) })
      })
    },
  }
}
