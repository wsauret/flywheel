import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { isAgentInFlight } from "../../../infra/substrate/events/output-blocks.js"
import type { AsyncEventStateReadSurface, EventStoreAppend } from "../../../infra/substrate/store/event-store-types.js"
import { parseSessionLink } from "../../../protocol/client/session/session-links.js"
import type { SessionToolHistorySnapshot, ToolHistorySummary } from "../../module-contract/module-seams.js"
import { buildToolCardCopiedFact, type CopiedCard, type CopiedRun } from "../runtime-facts/copied-tool-cards.js"
import { createSessionToolSummaryReader, settledCardDuration } from "../runtime-facts/module-tool-history.js"
import { readActiveMsAt, readSessionDurationFromReader } from "../runtime-facts/session-duration-projection.js"

const log = Log.create({ service: "session.fork-cards" })

/** The cards that one group measures. A workflow card can take a tenth of a second, and the thread that forks also
 *  saves the work of every other chat, so it gets the thread back between two groups. */
const CARDS_AT_ONCE = 4

interface ForkCardsInput {
  readonly reader: AsyncEventStateReadSurface
  readonly sourceSessionId: string
  /** The fork, which is not published yet. */
  readonly sessionId: string
  /** The calls that the fork copies, in the order of the branch. */
  readonly toolUseIds: Iterable<string>
  /** The time of the fork. */
  readonly at: number
}

/** The records of what the source's cards of the copied calls state at the fork (ARCH-SESSIONS-057). A run that had
 *  not ended reads as interrupted, with its progress and its time until then. A card that cannot be read is left out,
 *  as the copy leaves out a fact that does not read, and one warning counts them. */
export async function forkedCards({ reader, sourceSessionId, sessionId, toolUseIds, at }: ForkCardsInput): Promise<EventStoreAppend[]> {
  const source = createSessionToolSummaryReader(reader, sourceSessionId)
  try {
    const history = await source.replay()
    const runs = [...toolUseIds].flatMap((toolUseId) => history.summaries.get(toolUseId) ?? [])
    const appends: EventStoreAppend[] = []
    let unreadable: { readonly cards: number; readonly firstError: string } | undefined
    for (let offset = 0; offset < runs.length; offset += CARDS_AT_ONCE) {
      if (offset > 0) await yieldToNextTask()
      const group = runs.slice(offset, offset + CARDS_AT_ONCE)
      for (const card of await Promise.allSettled(group.map(async (run) => buildToolCardCopiedFact(await cardAt(reader, history, run, at))))) {
        if (card.status === "fulfilled") appends.push({ aggregateId: `session:${sessionId}`, sessionId, timestamp: at, ...card.value })
        else unreadable = { cards: (unreadable?.cards ?? 0) + 1, firstError: unreadable?.firstError ?? errorMessage(card.reason) }
      }
    }
    if (unreadable) log.warn("fork left out cards that do not read", { sourceSessionId, sessionId, ...unreadable })
    return appends
  } finally {
    source.dispose()
  }
}

async function cardAt(reader: AsyncEventStateReadSurface, history: SessionToolHistorySnapshot, run: ToolHistorySummary, at: number): Promise<CopiedCard> {
  const { attempts = [] } = run
  const [card, ...rows] = await Promise.all([run, ...attempts.map(({ summary }) => summary)].map((summary) => runAt(reader, history, summary, at)))
  // SAFETY: the first summary is the card's own, and one row follows for each attempt.
  return attempts.length === 0 ? card! : { ...card!, attempts: attempts.map(({ resumes }, index) => ({ summary: rows[index]!, resumes })) }
}

/** What the card of `run` states at the moment `at`. No live clock reaches the thread that forks, so a run in flight
 *  counts as at work until then: a restart records its cut before a chat can fork. */
async function runAt(reader: AsyncEventStateReadSurface, history: SessionToolHistorySnapshot, run: ToolHistorySummary, at: number): Promise<CopiedRun> {
  const { attempts: _attempts, copied: _copied, activeStartedAt: _activeStartedAt, memberSessionIds = [], atInterrupt, ...measured } = await history.measure(run)
  if (atInterrupt) {
    const activeMs = new Map(await Promise.all(memberSessionIds.map(async (id) => [id, await readActiveMsAt(reader, id, at)] as const)))
    return ended({ ...measured, ...atInterrupt(at, (id) => activeMs.get(id)) })
  }
  const childSessionId = isAgentInFlight(run.status) ? parseSessionLink(run.linkUri)?.sessionId : undefined
  const duration = childSessionId === undefined
    ? await settledCardDuration(run, history.summaries, async (id) => (await readSessionDurationFromReader(reader, id)).accumulatedActiveMs)
    : await readActiveMsAt(reader, childSessionId, at)
  return ended({ ...measured, ...(duration ? { duration } : {}) })
}

/** `run` with the state that it keeps in the fork: its end, or interrupted when it had none. */
function ended(run: ToolHistorySummary): CopiedRun {
  switch (run.status) {
    case "pending":
    case "queued":
    case "active": return { ...run, status: "interrupted" }
    case "paused": {
      const { pausedBy: _pausedBy, ...held } = run
      return { ...held, status: "interrupted" }
    }
    case "interrupted":
    case "error": return run
    default: return { ...run, status: run.status }
  }
}
