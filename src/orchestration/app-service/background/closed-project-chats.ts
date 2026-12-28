import { constants, Database } from "bun:sqlite"
import { entryName, fileIdentity } from "../../../infra/projects/project-records.js"
import { MOVE_NOTE, projectFolders } from "../../../infra/projects/project-place.js"
import { randomUUID } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { Log } from "../../../infra/diagnostics/log.js"
import { loggedOperation } from "../../../infra/diagnostics/operation-log.js"
import { openExistingStateDirectory, type ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { resolveEventStoreDbFile, resolveSessionSummaryDbFile } from "../../../infra/platform/files/paths.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { staleReason, type FoldCacheSlot, type ProjectionFoldCache } from "../../../infra/substrate/projection/projection-fold-cache.js"
import { readEventStoreFile } from "../../../infra/substrate/store/event-store-snapshot.js"
import { CorruptEventRowError, readLocalPage, type FoldEvidence, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { NO_CONTENT } from "../../../infra/substrate/runtime-facts/tool-content.js"
import { isAbortError } from "../../../infra/timing/abort.js"
import type { ClosedChatsAnswer, ClosedChatsNews, ClosedChatsRequest } from "../../../protocol/rpc/closed-chats-schemas.js"
import { holderOnAnotherSystem, isOnAnotherSystem, type ProjectHolder } from "../../../protocol/runtime/project-holder.js"
import { FLYWHEEL_ON_ANOTHER_SYSTEM } from "../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import { startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"
import type { PendingInputState } from "../../session/agent-input/agent-input-projection.js"
import { AGENT_INPUT_FACT_TYPES } from "../../session/agent-input/agent-input-facts.js"
import { DIFF_STAT_FACT_TYPES } from "../../session/metadata/catalog/diff-stat-summary.js"
import { readCommittedDiffStats, type CommittedDiffStats } from "../../session/metadata/catalog/summary-index/session-summary-fold.js"
import { AGGREGATES_PER_READ, createChatDiffStats, createChatTitles, TITLE_FACT_TYPES, type ClosedStoreReader } from "./closed-chat-rows.js"
import { ownsProjectState, readStoreUnowned } from "../../workspace-state/project-state-lease.js"
import { epochRefusal, hasEventStore } from "../../workspace-state/workspace-state-generation.js"
import { readNewestPerAggregate } from "../project-state/project-state-newest-reads.js"
import { createListedChats, type ListedChats } from "../projections/catalog/listed-chats.js"
import { createUnreadChatsProjection, UNREAD_CHATS_FACT_TYPES, type UnreadBaseline } from "../projections/unread-chats-projection.js"
import { createWaitingSessionsProjection } from "../projections/waiting-sessions-projection.js"
import { projectOpenFailure } from "../project-state/project-state-errors.js"
import { projectHolder } from "../runtime/project-serving-lane.js"

const log = Log.create({ service: "closed-project-chats" })

const LIST_FACT_TYPES = [...new Set(["session.created", ...TITLE_FACT_TYPES, ...UNREAD_CHATS_FACT_TYPES, ...AGENT_INPUT_FACT_TYPES, ...DIFF_STAT_FACT_TYPES])]
/** The rows of one page. The rows of a list lie far apart in a large store, so
 *  a page that is not in the file cache costs one disk read for each row. */
const ROWS_PER_READ = 64
// A Linux file stamp can lag the clock by a tick and stay fixed for the
// next tick. The 100 Hz kernel has a 10 ms tick.
const FILE_TICK_MS = 10
/** Bump for a change to any of the four reducers or their state. */
const CLOSED_CHATS_VERSION = 1
/** A wait for a lock holds the Worker's thread, so a reader waits for one
 *  only this long, gives up the thread, and tries again. */
const BUSY_TIMEOUT_MS = 20
const BUSY_RETRY_MS = 20
const BUSY_TRIES = 5
/** A store that no read could open for this many checks in a row is unreadable. */
const BUSY_CHECKS = 10
const BUSY_REASON = "Another process is changing the stored sessions of this project, or stopped in the middle of a change. Open the project to repair it."
const ELSEWHERE_REASON = `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have the project open.`
/** How long one request waits for the reads that it started. */
const READ_SLICE_MS = 50
const SLOW_READ_MS = 1_000
/** The version of the list of a project that has no store. */
const NO_STORE_VERSION = "no-store"

/** The projections alone, without the caller's position, announcements or rows. */
interface ClosedState {
  readonly position: number
  readonly identity: string
  readonly titles: ReturnType<typeof createChatTitles>["chats"]
  readonly diffs: ReturnType<typeof createChatDiffStats>["states"]
  readonly unread: UnreadBaseline
  readonly waiting: PendingInputState
}

/** The list of one closed project, folded from its store through `position`. */
interface ClosedFold {
  readonly listed: ListedChats
  /** The chats whose row can have changed since the last answer. */
  readonly changed: Set<string>
  readonly identity: string
  readonly evidence: FoldEvidence
  checkpoint(): ClosedState
  readonly position: number
  advance(facts: readonly StoredFact[], evidence: FoldEvidence): void
}

/** The last read that came to an end, and the store files as they were before
 *  it. `failed` is a fault of the store itself, which only a change ends. */
interface SettledRead {
  readonly files: string
  readonly failed?: { readonly error: unknown }
}

/** A closed project, with where its data is at the moment of the call. */
interface ClosedProject {
  readonly projectRoot: string
  readonly place: () => ProjectStateDir
}

/** Reads the listed chats of one project that this service does not have
 *  open (ARCH-RUNTIME-092). It opens the store read-only for one statement at
 *  a time and holds no lease. A store that this process owns is read only
 *  while it is at rest, so an open, a close, or a Reclaim storage beside the
 *  read goes on as if no one read. Another system sees the reader for as long
 *  as it reads, and a store that one there may have open is never opened
 *  (ARCH-RUNTIME-094).
 *
 *  A check first compares the store files with those of the last read, and
 *  opens and writes nothing when no one changed them. It then compares the
 *  store's evidence and folds only the facts stored since; a store whose
 *  listed facts were rewritten in place is read again from the start. Between
 *  two statements it gives up the thread, and it stops there once `signal`
 *  aborts. */
export function createClosedProjectChats({ projectRoot, place }: ClosedProject, signal: AbortSignal, readStore = readEventStoreFile, cache?: ProjectionFoldCache) {
  // An open can move the store between two checks. It stays the same store, so the list goes on from there.
  let stateDir = place()
  let dbFile = resolveEventStoreDbFile(stateDir)
  let slot: FoldCacheSlot | undefined
  const lists = randomUUID()
  let listCount = 0
  let version: string | undefined
  let fold: ClosedFold | undefined
  let settled: SettledRead | undefined
  let busyChecks = 0
  const ownedHere = (): boolean => ownsProjectState(stateDir)

  async function withStore<A>(read: Parameters<typeof readEventStoreFile<A>>[1]): Promise<A> {
    for (let tries = 1; ; tries += 1) {
      await yieldToNextTask()
      signal.throwIfAborted()
      try {
        return readStore(dbFile, read, { busyTimeoutMs: BUSY_TIMEOUT_MS, mayLock: () => !ownedHere() })
      } catch (error) {
        if (!canPass(error) || tries >= BUSY_TRIES || ownedHere()) throw error
      }
      await Bun.sleep(BUSY_RETRY_MS)
    }
  }

  /** A new caller judges every stop through the current head as a baseline,
   *  including the stops from the tail of a restored index. */
  async function readWhole(initial: FoldEvidence, identity: string, announceAfter: number | undefined, useSummary: boolean,
    restored?: { readonly state: ClosedState; readonly tail: readonly StoredFact[] }): Promise<ClosedFold> {
    let evidence = initial
    let position = evidence.head
    let facts = restored?.tail.length ?? 0
    const counted = async <Read extends { readonly facts: readonly unknown[] }>(read: Promise<Read>): Promise<Read> => {
      const result = await read
      facts += result.facts.length
      return result
    }
    // Use the local page cap until a statement takes half a response slice.
    // Sparse rows on a cold disk can each cost a separate disk read.
    let smallPages = false
    const reader: ClosedStoreReader = {
      // Every fold reads through the one position that the list covers.
      capturePosition: async () => position,
      readPage: (query, ...args) => counted(withStore((store) => {
        const start = performance.now()
        const page = readLocalPage(store, smallPages ? { ...query, limit: ROWS_PER_READ } : query, ...args)
        if (performance.now() - start >= READ_SLICE_MS / 2) smallPages = true
        return page
      })),
      readSlice: (query, tolerant) => counted(withStore((store) => {
        const covered = { ...query, beforePosition: Math.min(query.beforePosition ?? Number.POSITIVE_INFINITY, position + 1) }
        return { facts: tolerant ? store.readTolerant(covered) : store.read(covered), toolContent: NO_CONTENT }
      })),
    }
    const listeners = new Set<(facts: readonly StoredFact[]) => void>()
    const onStored = (listener: (facts: readonly StoredFact[]) => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    const bus = { publish() {}, snapshotPosition: () => 0 }
    const waiting = createWaitingSessionsProjection({ reader, onStored, bus, restored: restored && { state: restored.state.waiting, tail: restored.tail } })
    const titles = createChatTitles(restored?.state.titles)
    const unread = createUnreadChatsProjection<never>({
      onBaselineCreation: titles.fold,
      reader, onStored, bus, movingBaseline: true,
      restored: restored && { state: restored.state.unread, tail: restored.tail },
      async readNewest(aggregateIds, types, perAggregate, afterPosition) {
        const reads: Awaited<ReturnType<typeof readNewestPerAggregate>>[] = []
        for (let at = 0; at < aggregateIds.length; at += AGGREGATES_PER_READ) reads.push(await readNewestPerAggregate(reader, aggregateIds.slice(at, at + AGGREGATES_PER_READ), types, perAggregate, afterPosition))
        return { facts: reads.flatMap((read) => read.facts), unserved: reads.flatMap((read) => read.unserved) }
      },
      writer: { append: () => Promise.reject(new Error("A read of a closed project writes nothing")) },
    })
    // The summary has a watermark but no proof of store identity or rewrites.
    // Once a proof fails it cannot seed the replacement fold.
    const committed = useSummary ? await withStore(() => {
      const indexed = indexedDiffStats(resolveSessionSummaryDbFile(stateDir))
      return indexed && indexed.position <= position ? indexed : undefined
    }) : undefined
    const diffStats = createChatDiffStats(committed, restored?.state.diffs)
    const apply = (fact: StoredFact) => {
      if (fact.type === "session.deleted") diffStats.states.delete(fact.sessionId)
      return titles.fold(fact) || (titles.has(fact.sessionId) && diffStats.fold(fact))
    }
    if (restored) for (const fact of restored.tail) apply(fact)
    const resumed = restored !== undefined
    const changed = new Set<string>()
    const listed = createListedChats({
      titles: {
        async load() {
          if (resumed) return
          await unread.load()
          await titles.readUpdates(reader)
          await diffStats.read(reader, titles.chats)
        },
        ids: titles.ids,
        of(sessionId) {
          const title = titles.of(sessionId)
          const stats = diffStats.of(sessionId)
          return title && stats ? { ...title, diffStats: stats } : title
        },
      },
      waiting, unread, working: () => false,
    }, { announceAfter, changed: (sessionIds) => { for (const sessionId of sessionIds) changed.add(sessionId) } })
    await loggedOperation({
      log, operation: "closed project chats read", slowMs: SLOW_READ_MS, fields: { projectRoot },
      summarize: () => ({ facts, chats: titles.chats.size }),
      // A damaged store fails at every check. The feed records once that the chats are unreadable, and why.
      onFailure: () => {},
    }, listed.load)
    return {
      listed, changed, identity,
      checkpoint: () => ({ position, identity, titles: titles.chats, diffs: diffStats.states, unread: unread.checkpoint(), waiting: waiting.checkpoint() }),
      get position() { return position },
      get evidence() { return evidence },
      advance(stored, next) {
        position = next.head
        evidence = next
        for (const fact of stored) if (apply(fact)) changed.add(fact.sessionId)
        for (const listener of listeners) listener(stored)
      },
    }
  }

  /** The list facts stored after `fold` through `upper`, or nothing when one
   *  of them cannot be parsed: only a read from the start decides past it. */
  async function factsAfter(from: number, upper: number): Promise<readonly StoredFact[] | undefined> {
    const facts: StoredFact[] = []
    for (let position = from; position < upper;) {
      const page = await withStore((store) => readLocalPage(store, { types: LIST_FACT_TYPES, limit: ROWS_PER_READ }, upper, position, true, "deferred"))
      for (const fact of page.facts) {
        if (fact instanceof CorruptEventRowError) return undefined
        facts.push(fact)
      }
      if (page.continuationPosition === null) return facts
      position = page.continuationPosition
    }
    return facts
  }

  /** The two reads bracket all the pages. A later append is for the next
   *  check, but a rewrite or replacement invalidates the entire result. */
  async function advance(request: ClosedChatsRequest, identity: string) {
    slot ??= cache?.slot("closed-chats", request.id, CLOSED_CHATS_VERSION)
    const cached = fold ? undefined : slot?.load()
    const from = fold?.position ?? cached?.readPosition ?? 0
    const scope = { types: LIST_FACT_TYPES }
    const { evidence, next } = await withStore((store) => {
      const refusal = epochRefusal(store.userVersion())
      if (refusal) throw refusal
      const seen = store.foldEvidence(scope, from)
      return { evidence: seen, next: seen.head === from ? seen : { ...seen, anchor: store.foldEvidence(scope, seen.head).anchor } }
    })
    const current = fold
    let restored: ClosedState | undefined
    if (slot && cached && slot.proves(cached, evidence)) {
      const units = slot.restore<ClosedState>(cached, (state) => state.identity === identity && state.position === from && cached.position === from)
      for (;;) {
        const unit = units.next()
        if (unit.done) { restored = unit.value; break }
        await yieldToNextTask()
        signal.throwIfAborted()
      }
    }
    const held = current && current.identity === identity && !staleReason({ ...current.evidence, readPosition: from }, evidence) ? current : undefined
    if (held && evidence.head === from && storeIdentity(dbFile) === identity) return { fold: held, again: false }
    const tail = held || restored ? await factsAfter(from, next.head) : undefined
    const baseline = held && tail ? held : await readWhole(next, identity, current?.position ?? request.position,
      !current && !cached, restored && tail ? { state: restored, tail } : undefined)
    const proof = await withStore((store) => {
      const refusal = epochRefusal(store.userVersion())
      if (refusal) throw refusal
      return store.foldEvidence(scope, next.head)
    })
    if (storeIdentity(dbFile) !== identity || staleReason({ ...next, readPosition: next.head }, proof)) {
      throw Object.assign(new Error("The store changed during the read"), { code: "SQLITE_BUSY" })
    }
    if (held && tail) {
      // Never retain a partly applied change if one reducer throws.
      fold = undefined
      held.advance(tail, next)
    }
    return { fold: baseline, again: baseline !== current, rebuild: !tail, newFacts: tail?.length }
  }

  /** Save the first full read once. Later saves need enough new work and a
   *  quiet period. No project hold outlives the proof above. */
  async function save(current: ClosedFold): Promise<void> {
    if (!slot || !slot.accepts() || signal.aborted || !current.position) return
    const { position, evidence } = current
    await slot.save({
      state: current.checkpoint(), position, readPosition: position, generation: evidence.generation, evidence,
      contended: () => signal.aborted || current.position !== position,
    })
  }

  /** Brings the fold to the store as it is now, or answers nothing for a
   *  project without chats. Opens nothing while the store files stand. */
  async function currentFold(request: ClosedChatsRequest): Promise<Awaited<ReturnType<typeof advance>> | undefined> {
    if (!hasStore(stateDir)) return undefined
    const { fingerprint: files, recent } = storeFiles(dbFile)
    if (settled?.files === files) {
      if (settled.failed) throw settled.failed.error
      return fold && { fold, again: false }
    }
    try {
      // On Linux two commits in one kernel tick can have identical stat
      // fields. Read a just-written file after that tick, before remembering
      // the fingerprint. No holder or database is open during this wait.
      if (recent) {
        await Bun.sleep(FILE_TICK_MS + 1)
        signal.throwIfAborted()
        if (!hasStore(stateDir)) return undefined
      }
      const identity = storeIdentity(dbFile)
      const advanced = await readStoreUnowned(stateDir, () => advance(request, identity))
      if (advanced.rebuild) await save(advanced.fold)
      else if (advanced.newFacts) slot?.folded(advanced.newFacts, 0, () => { if (fold) void save(fold) })
      settled = { files }
      return advanced
    } catch (error) {
      if (isUnwrittenStore(error)) {
        settled = { files }
        return undefined
      }
      if (isStoreFault(error)) settled = { files, failed: { error } }
      throw error
    }
  }

  async function readNews(request: ClosedChatsRequest): Promise<ClosedChatsNews> {
    const advanced = await currentFold(request)
    if (advanced === undefined) {
      fold = undefined
      version = undefined
      if (!existsSync(projectRoot)) return { kind: "project-gone" }
      return request.version === NO_STORE_VERSION ? { kind: "same" } : { kind: "whole", version: NO_STORE_VERSION, position: 0, rows: [] }
    }
    fold = advanced.fold
    const { listed, changed, position } = fold
    const before = version
    if (advanced.again || version === undefined || changed.size > 0) version = `${lists}:${++listCount}`
    const moved = [...changed]
    changed.clear()
    if (request.version === version) return { kind: "same" }
    if (advanced.again || request.version === undefined || request.version !== before) return { kind: "whole", version, position, rows: listed.rows() }
    const rows = moved.flatMap((sessionId) => listed.row(sessionId) ?? [])
    const kept = new Set(rows.map((row) => row.id))
    return { kind: "changed", version, position, rows, removed: moved.filter((sessionId) => !kept.has(sessionId)) }
  }

  /** What is new since `request`, or nothing. Never rejects. */
  return async (request: ClosedChatsRequest): Promise<ClosedChatsAnswer | undefined> => {
    let holder: ProjectHolder | undefined
    let chats: ClosedChatsNews
    try {
      stateDir = place()
      dbFile = resolveEventStoreDbFile(stateDir)
      holder = projectHolder(stateDir)
      chats = isOnAnotherSystem(holder) ? unreadElsewhere(request) : await readNews(request)
      busyChecks = 0
    } catch (error) {
      if (isAbortError(error)) return undefined
      const refusal = startRefusalOf(error)
      if (refusal?.kind === "open-on-another-system") {
        // The other system came between the look and the read.
        holder ??= holderOnAnotherSystem(refusal)
        chats = unreadElsewhere(request)
      } else {
        // An open or a Reclaim storage of this process can own the store for
        // minutes. Nothing is wrong meanwhile, and the rows stand until it ends.
        if (!canPass(error)) busyChecks = BUSY_CHECKS
        else if (!ownedHere()) busyChecks += 1
        chats = busyChecks < BUSY_CHECKS ? { kind: "deferred" } : { kind: "unreadable", reason: isStoreBusy(error) ? BUSY_REASON : projectOpenFailure(error) }
      }
    }
    if (chats.kind === "same" && holder === request.holder) return undefined
    return { projectRoot, ...(holder === undefined ? {} : { holder }), chats }
  }
}

/** The answer for a store that another system may have open: the rows that the
 *  caller holds stand, whichever owner gave them, and a caller that never had
 *  any is told why. */
function unreadElsewhere(request: ClosedChatsRequest): ClosedChatsNews {
  return request.position === undefined ? { kind: "unreadable", reason: ELSEWHERE_REASON } : { kind: "deferred" }
}

/** A replacement can retain every position and event id of the original. */
function storeIdentity(file: string): string {
  const { dev, ino, birthtimeNs } = statSync(file, { bigint: true })
  return [dev, ino, birthtimeNs].join(":")
}

/** The identity, size, and last write of the store and of its log. Every
 *  commit changes the log or the store, and a read changes neither. */
function storeFiles(dbFile: string) {
  let recent = false
  const fingerprint = ["", "-wal"].map((suffix) => {
    const found = statSync(`${dbFile}${suffix}`, { bigint: true, throwIfNoEntry: false })
    if (process.platform === "linux" && found && Date.now() - Number(found.mtimeMs) <= 2 * FILE_TICK_MS + 1) recent = true
    return found && [found.dev, found.ino, found.birthtimeNs, found.size, found.mtimeNs, found.ctimeNs].join(":")
  }).join("|")
  return { fingerprint, recent }
}

/** The store is on its way into the project's entry and has no name there yet. */
class StoreBetweenPlacesError extends Error {
  override readonly name = "StoreBetweenPlacesError"
}

/** Whether the project has an event store. Throws for one that is a link, and
 *  for one that a move has not named yet, so that nobody takes the project for
 *  one without chats. */
function hasStore(stateDir: ProjectStateDir): boolean {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return false
  try {
    // A move names the store before it deletes its note, so the look at the note comes first.
    const moving = flywheel.hasEntry(MOVE_NOTE)
    if (hasEventStore(flywheel)) return true
    if (moving) throw new StoreBetweenPlacesError()
    return false
  } finally {
    flywheel.close()
  }
}

/** The diff stats that the project's summary index holds, or nothing when no
 *  index can say. The index, which any open of the project keeps current, saves
 *  the first read the fold of every file change. It is read as the event store
 *  is: a file at rest with no lock and no write. */
function indexedDiffStats(file: string): CommittedDiffStats | undefined {
  const atRest = !existsSync(`${file}-wal`)
  const before = storeFiles(file).fingerprint
  if (!existsSync(file)) return undefined
  let db: Database | undefined
  try {
    db = atRest ? new Database(`${pathToFileURL(file).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI) : new Database(file, { readonly: true })
    db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`)
    const committed = readCommittedDiffStats(db)
    return atRest && storeFiles(file).fingerprint !== before ? undefined : committed
  } catch (error) {
    // The index is derived, so the store answers for one that cannot be read.
    if (!sqliteCode(error).startsWith("SQLITE_")) throw error
    return undefined
  } finally {
    db?.close()
  }
}

/** Whether the store file exists and its first open has not written the tables
 *  yet, so the project has no chats. */
function isUnwrittenStore(error: unknown): boolean {
  return error instanceof Error && error.message === "no such table: event"
}

/** Whether the read failed on what another process does to the store, which
 *  can be over at the next try: it opens, closes, or rewrites the store, or
 *  Windows still maps the shared memory of an owner that was killed. */
function canPass(error: unknown): boolean {
  return /^SQLITE_(?:CANTOPEN|IOERR)/.test(sqliteCode(error)) || isStoreBusy(error)
}

/** Whether the store itself is why the read failed, so that only a change of
 *  its files ends it: SQLite cannot read it, or this release does not read its
 *  format. A full disk, for example, fails the read's record and not the store. */
function isStoreFault(error: unknown): boolean {
  const refusal = startRefusalOf(error)
  return !canPass(error) && (sqliteCode(error).startsWith("SQLITE_") || (refusal !== undefined && refusal.kind !== "open-on-another-system"))
}

/** Whether another connection holds the store, or a move does. The other errors
 *  that can pass can also be a fault of the disk or of a permission, so they
 *  keep their own reason when they last. */
function isStoreBusy(error: unknown): boolean {
  return error instanceof StoreBetweenPlacesError || /^SQLITE_(?:BUSY|LOCKED|PROTOCOL)/.test(sqliteCode(error))
}

function sqliteCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : ""
}

/** The closed projects that the account feed follows, in the history Worker.
 *  One request names every project to check, so the feed uses one call of the
 *  Worker at a time whatever the number of projects. */
export interface ClosedProjects {
  /** What is new of each project of `requests`. A project with nothing new is
   *  absent. A read that takes long answers `reading` and goes on, so no
   *  project waits for the read of a larger one. */
  read(requests: readonly ClosedChatsRequest[]): Promise<ClosedChatsAnswer[]>
  /** Stops the read of a project and lets its list go. */
  release(projectRoot: string): void
  dispose(): void
}

interface FollowedProject {
  /** What the request said of the store that `check` reads. */
  readonly id: string
  readonly folder: string
  readonly storeTracked: boolean
  readonly stop: AbortController
  readonly check: ReturnType<typeof createClosedProjectChats>
  /** The check that runs, and its result once it has ended. */
  running?: { readonly ended: Promise<void>; answer?: { readonly value: ClosedChatsAnswer | undefined } }
}

export function createClosedProjects(userDataRoot: string, open = createClosedProjectChats, cache?: ProjectionFoldCache): ClosedProjects {
  const followed = new Map<string, FollowedProject>()
  /** The project of the request. A checkout can replace a store by one that the
   *  repository brought, or the other way round, and then a new list begins. */
  const follow = (request: ClosedChatsRequest): FollowedProject | undefined => {
    const { id, projectRoot } = request
    const storeTracked = request.storeTracked === true
    const held = followed.get(projectRoot)
    // The account store can stand unchanged while another folder takes this path.
    let folder: string | undefined
    try { folder = fileIdentity(projectRoot) } catch { /* The registry locates inaccessible folders. */ }
    if (!folder || (held && held.folder !== folder)) {
      release(projectRoot)
      return undefined
    }
    if (held?.id === id && held.storeTracked === storeTracked) return held
    release(projectRoot)
    const stop = new AbortController()
    const placed = { id: entryName(id), root: projectRoot, checkedStore: { file: "", tracked: storeTracked } }
    const project: FollowedProject = { id, folder, storeTracked, stop, check: open({ projectRoot, place: () => projectFolders(userDataRoot, placed).stateDir }, stop.signal, undefined, cache) }
    followed.set(projectRoot, project)
    return project
  }
  const release = (projectRoot: string): void => {
    followed.get(projectRoot)?.stop.abort()
    followed.delete(projectRoot)
  }
  return {
    async read(requests) {
      const asked = requests.map((request) => {
        const project = follow(request)
        const check = project && { project, running: project.running ?? startCheck(project, request) }
        return { projectRoot: request.projectRoot, check }
      })
      await settledWithin(asked.flatMap(({ check }) => check ? [check.running.ended] : []), READ_SLICE_MS)
      return asked.flatMap(({ projectRoot, check }): readonly ClosedChatsAnswer[] => {
        if (!check) return [{ projectRoot, chats: { kind: "project-gone" } }]
        const { project, running } = check
        if (project.stop.signal.aborted) return []
        if (running.answer === undefined) return [{ projectRoot, chats: { kind: "reading" } }]
        project.running = undefined
        const { value } = running.answer
        return value === undefined ? [] : [value]
      })
    },
    release,
    dispose() { for (const projectRoot of followed.keys()) release(projectRoot) },
  }
}

function startCheck(project: FollowedProject, request: ClosedChatsRequest): NonNullable<FollowedProject["running"]> {
  const running: NonNullable<FollowedProject["running"]> = {
    ended: project.check(request).then((value) => { running.answer = { value } }),
  }
  project.running = running
  return running
}

/** Waits until every task has ended, for at most `ms`. */
async function settledWithin(tasks: readonly Promise<void>[], ms: number): Promise<void> {
  const elapsed = Promise.withResolvers<void>()
  const timer = setTimeout(elapsed.resolve, ms)
  try {
    await Promise.race([Promise.all(tasks), elapsed.promise])
  } finally {
    clearTimeout(timer)
  }
}
