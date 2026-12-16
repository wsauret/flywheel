import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { ConversationTreeStorage } from "./conversation-tree-storage.js"

const log = Log.create({ service: "conversation-history-correction" })

/** The pass's name in its `workspace.facts.checked` watermark. It names the
 *  newest set of damage marks, so a workspace that an earlier set settled is
 *  scanned again once: the legacy memory curation notices were added on
 *  2026-12-06. */
export const HISTORY_CORRECTION_PASS_ID = "conversation-history-correction-v2"
const WORKSPACE_AGGREGATE_ID = "workspace"
const CONVERSATION_PREFIX = "conversation:"

/** What correcting one conversation decided. `failed` is a read or a write
 *  that did not complete, which a later start retries; every other outcome
 *  is final for the history the conversation holds. */
export type HistoryCorrectionOutcome = "clean" | "corrected" | "unclassified" | "failed"

/** The state authority's barrier for one conversation (ARCH-SUBSTRATE-048):
 *  `corrected` resolves once the conversation reads corrected, so a reader
 *  that copies or sends its history never reads the damage. */
export interface HistoryCorrection {
  corrected(conversationId: string, sessionId: string): Promise<HistoryCorrectionOutcome>
}

// Keyed by reader identity, as held projections are: every composition
// registers the barrier of the reader it opens conversations through (the
// state Worker and the headless kernel their own, the state client one that
// asks the state Worker), so each reader of a conversation reaches the one
// owner that corrects it.
const barriers = new WeakMap<AsyncEventStateReadSurface, HistoryCorrection>()

/** Makes `barrier` the history correction of the conversations that `reader` opens. */
export function registerHistoryCorrection(reader: AsyncEventStateReadSurface, barrier: HistoryCorrection): void {
  barriers.set(reader, barrier)
}

/** Waits until `conversationId` reads corrected through `reader`. The turn
 *  context, a fork, and a child seed call this before they read the
 *  conversation (ARCH-SUBSTRATE-012). A reader that no composition
 *  registered, such as a read-only history reader, waits for nothing. */
export async function historyCorrected(reader: AsyncEventStateReadSurface, conversationId: string, sessionId: string): Promise<void> {
  await barriers.get(reader)?.corrected(conversationId, sessionId)
}

/** The state authority's owner of corrections over the event store
 *  `dbFile`: it folds through `store` and writes through `writer`. It
 *  decides each conversation once per process. A conversation that holds no
 *  damage mark above the pass watermark is clean without a fold, read
 *  through the aggregate index of its facts and of its session's questions. */
export function createHistoryCorrection(input: {
  readonly dbFile: string
  readonly store: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}): HistoryCorrection {
  const decided = new Map<string, Promise<HistoryCorrectionOutcome>>()
  return {
    corrected(conversationId, sessionId) {
      let running = decided.get(conversationId)
      if (!running) {
        const candidate = { conversationId, sessionId }
        running = candidateRead(input.dbFile, candidate).then((found) => found === "failed" ? found : found === undefined ? "clean" : correctConversation(input, candidate, found))
        decided.set(conversationId, running)
        // A failure is decided again by the next reader that waits.
        void running.then((outcome) => { if (outcome === "failed") decided.delete(conversationId) })
      }
      return running
    },
  }
}

/** Corrects every candidate conversation above the pass watermark through
 *  `correct`, then moves the watermark (ARCH-SUBSTRATE-048). It reads the
 *  store on its own read-only connection, one page of positions at a time,
 *  so it belongs on a loop that serves nothing else (the maintenance Worker)
 *  or yields between pages. Candidates are conversations whose appended
 *  entries hold an interrupted result or a legacy gap, and conversations
 *  that asked a question, which an earlier build could leave without its
 *  result behind a later entry: every known damage shape leaves one of
 *  these marks. Facts that land during the scan are scanned again until the
 *  head stands; the watermark moves only when every candidate settled, so a
 *  failed one is selected again at the next start. One INFO record when the
 *  pass finishes. */
export async function runHistoryCorrectionScan(input: {
  readonly dbFile: string
  readonly correct: (candidate: Candidate) => Promise<HistoryCorrectionOutcome>
  readonly writer: Pick<AsyncEventWriter, "append" | "pruneSupersededKeyedEvents">
  readonly signal: AbortSignal
}): Promise<void> {
  if (!fs.existsSync(input.dbFile)) return
  const startedAt = performance.now()
  const counts = new Map<HistoryCorrectionOutcome, number>()
  const seen = new Set<string>()
  const checked = readOnly(input.dbFile, watermark)
  let scannedThrough = checked
  for (;;) {
    const head = readOnly(input.dbFile, headPosition)
    if (head <= scannedThrough) break
    for (const candidate of await selectCandidates(input.dbFile, scannedThrough, head, input.signal)) {
      if (seen.has(candidate.conversationId)) continue
      seen.add(candidate.conversationId)
      input.signal.throwIfAborted()
      const outcome = await input.correct(candidate)
      counts.set(outcome, (counts.get(outcome) ?? 0) + 1)
    }
    scannedThrough = head
  }
  if (scannedThrough === checked) return
  const failed = counts.get("failed") ?? 0
  if (failed === 0) await recordChecked(input.writer)
  log.info("conversation history correction pass finished", {
    candidates: seen.size,
    corrected: counts.get("corrected") ?? 0,
    unclassified: counts.get("unclassified") ?? 0,
    failed,
    watermarkMoved: failed === 0,
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/** A background pass that its owner stops on close. */
interface HistoryCorrectionPass {
  /** Settles when the pass finished, stopped, or failed. */
  readonly done: Promise<void>
  /** Stops the pass before its next candidate; the watermark stays. */
  stop(): void
}

/** The pass for a composition that is its own state authority and runs no
 *  maintenance Worker, such as a headless run: it registers the barrier for
 *  `store` and scans in the background on this loop, yielding between pages. */
export function startHistoryCorrectionPass(input: {
  readonly dbFile: string
  readonly store: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}): HistoryCorrectionPass {
  const correction = createHistoryCorrection(input)
  registerHistoryCorrection(input.store, correction)
  const stopped = new AbortController()
  const done = (async () => {
    // Off the startup path: the first page waits for the loop to turn.
    await yieldToLoop()
    await runHistoryCorrectionScan({ dbFile: input.dbFile, correct: (candidate) => correction.corrected(candidate.conversationId, candidate.sessionId), writer: input.writer, signal: stopped.signal })
  })().catch((error: unknown) => {
    if (!stopped.signal.aborted) log.warn("conversation history correction pass failed", { error: errorMessage(error) })
  })
  return { done, stop: () => { stopped.abort() } }
}

interface Candidate {
  readonly conversationId: string
  readonly sessionId: string
}

/** Positions one candidate page spans. A page is one indexed range read
 *  whose payload text filter costs about 4 ms per 100 positions on a cold
 *  large store, so the loop turns about every 40 ms. */
const PAGE_POSITIONS = 1_000

async function selectCandidates(dbFile: string, after: number, head: number, signal: AbortSignal): Promise<readonly Candidate[]> {
  const db = new Database(dbFile, { readonly: true })
  try {
    // The type-position index bounds each range; the text marks filter it.
    const page = db.query<{ conversation_id: string; session_id: string }, { $after: number; $through: number }>(`
      select conversation_id, session_id from (
        select substr(aggregate_id, ${CONVERSATION_PREFIX.length + 1}) as conversation_id, session_id from event
        where type = 'chat.entries.appended' and position > $after and position <= $through
          and ${DAMAGE_MARKS}
        union all
        select json_extract(payload, '$.conversationId') as conversation_id, session_id from event
        where type = 'agent_input.requested' and position > $after and position <= $through
          and json_valid(payload) and json_type(payload, '$.conversationId') = 'text'
      ) as candidate
      where ${NOT_DELETED}
    `)
    const candidates = new Map<string, Candidate>()
    for (let from = after; from < head; from += PAGE_POSITIONS) {
      signal.throwIfAborted()
      for (const row of page.all({ $after: from, $through: Math.min(head, from + PAGE_POSITIONS) })) {
        if (!candidates.has(row.conversation_id)) candidates.set(row.conversation_id, { conversationId: row.conversation_id, sessionId: row.session_id })
      }
      await yieldToLoop()
    }
    return [...candidates.values()]
  } finally {
    db.close()
  }
}

/** The text marks of damage that select a candidate: an interrupted result,
 *  each gap reason that a writer before 2026-11-30 lowered an exchange into,
 *  and the envelope of a memory curation notice of 2026-12-06. */
const DAMAGE_MARKS = `(payload like '%"interrupted":true%' or payload like '%conversationHistoryGap reason=%orphan tool results%' or payload like '%conversationHistoryGap reason=%mismatched tool exchange%' or payload like '%<memory_curation>%')`

/** A deleted session's history is never read again (delete is an action,
 *  ARCH-SESSIONS-003), and the store refuses its writes, so it is never a
 *  candidate. */
const NOT_DELETED = `not exists (select 1 from event deleted where deleted.session_id = candidate.session_id and deleted.type = 'session.deleted')`

function readOnly<T>(dbFile: string, read: (db: Database) => T): T {
  const db = new Database(dbFile, { readonly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function headPosition(db: Database): number {
  return db.query<{ position: number }, []>("select coalesce(max(position), 0) as position from event").get()?.position ?? 0
}

/** The pass watermark of the migration engine (ARCH-SUBSTRATE-028): the
 *  position of this pass's one live `workspace.facts.checked` row. */
function watermark(db: Database): number {
  return db.query<{ position: number }, { $id: string }>(`
    select position from event indexed by event_aggregate_type_position_idx
    where aggregate_id = '${WORKSPACE_AGGREGATE_ID}' and type = 'workspace.facts.checked'
      and json_valid(payload) and json_extract(payload, '$.migrationId') = $id
    order by position desc limit 1
  `).get({ $id: HISTORY_CORRECTION_PASS_ID })?.position ?? 0
}

/** The watermark when one conversation is a candidate above it, read
 *  through the aggregate index of its own facts and of its session's
 *  questions, or undefined when it is not one. */
function candidateWatermark(dbFile: string, conversationId: string, sessionId: string): number | undefined {
  if (!fs.existsSync(dbFile)) return undefined
  return readOnly(dbFile, (db) => {
    const after = watermark(db)
    const found = db.query<{ found: number }, { $aggregate: string; $session: string; $sessionId: string; $conversationId: string; $after: number }>(`
    select 1 as found from (select $sessionId as session_id) as candidate where ${NOT_DELETED} and exists (
    select 1 from event where aggregate_id = $aggregate and type = 'chat.entries.appended' and position > $after and ${DAMAGE_MARKS}
    union all
    select 1 as found from event where aggregate_id = $session and type = 'agent_input.requested' and position > $after
      and json_valid(payload) and json_extract(payload, '$.conversationId') = $conversationId
    )
  `).get({ $aggregate: `${CONVERSATION_PREFIX}${conversationId}`, $session: `session:${sessionId}`, $sessionId: sessionId, $conversationId: conversationId, $after: after })
    return found === null ? undefined : after
  })
}

/** `candidateWatermark` as a settled promise: a read that fails is a `failed`
 *  outcome for the caller, never a thrown barrier. */
async function candidateRead(dbFile: string, candidate: Candidate): Promise<number | undefined | "failed"> {
  try {
    return candidateWatermark(dbFile, candidate.conversationId, candidate.sessionId)
  } catch (error) {
    log.warn("conversation history correction failed", { ...candidate, error: errorMessage(error) })
    return "failed"
  }
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/** Corrects one candidate. The pass checked its history through
 *  `checkedThrough`, so only the exchanges of later entries are read. */
async function correctConversation(
  input: { readonly store: AsyncEventStateReadSurface; readonly writer: AsyncEventWriter },
  candidate: Candidate,
  checkedThrough: number,
): Promise<HistoryCorrectionOutcome> {
  try {
    const storage = await ConversationTreeStorage.tryOpen({ ...candidate, store: input.store, writer: input.writer })
    if (!storage) return "clean"
    try {
      const plan = await storage.correctHistory(checkedThrough)
      if (plan.kind === "correct") {
        log.info("conversation history corrected", {
          conversationId: candidate.conversationId,
          sessionId: candidate.sessionId,
          corrections: plan.corrections.map((correction) => ({
            cause: correction.cause,
            entries: correction.entries.length,
            repaired: correction.cause === "unmatched-tool-results" ? correction.exchanges : correction.notices,
          })),
        })
        return "corrected"
      }
      if (plan.kind === "unclassified") {
        log.info("conversation history damage left uncorrected", { conversationId: candidate.conversationId, sessionId: candidate.sessionId, reason: plan.reason })
        return "unclassified"
      }
      return "clean"
    } finally {
      storage.dispose()
    }
  } catch (error) {
    log.warn("conversation history correction failed", { conversationId: candidate.conversationId, sessionId: candidate.sessionId, error: errorMessage(error) })
    return "failed"
  }
}

/** Moves the watermark: appends the new row and drops the superseded one,
 *  so the family keeps one live row per pass (replace-latest-keyed). */
async function recordChecked(writer: Pick<AsyncEventWriter, "append" | "pruneSupersededKeyedEvents">): Promise<void> {
  await writer.append({
    aggregateId: WORKSPACE_AGGREGATE_ID,
    sessionId: WORKSPACE_AGGREGATE_ID,
    type: "workspace.facts.checked",
    version: 1,
    actor: "flywheel",
    timestamp: Date.now(),
    payload: { migrationId: HISTORY_CORRECTION_PASS_ID },
  })
  await writer.pruneSupersededKeyedEvents(WORKSPACE_AGGREGATE_ID, "workspace.facts.checked", "$.migrationId")
}
