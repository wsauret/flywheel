import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError, StateRequestNotServedError, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseConversationCheckpointFact } from "../persistence/conversation-checkpoint-facts.js"
import { parseConversationTreeFact } from "../conversation/conversation-facts.js"

/** The entry batches of a chat that one read takes, newest first, while its final message is looked for. */
const TAIL_BATCHES = 8
const EXCERPT_CHARS = 300

interface DescribedChat {
  readonly id: string
  readonly conversationId: string
}

/** Where a chat stands: the time of its newest entry, and an excerpt of its newest checkpoint's current state or else
 *  of its newest final model message. */
export interface ChatDescription {
  readonly lastActivityAt?: number
  readonly excerpt?: { readonly source: "checkpoint" | "final"; readonly text: string }
}

/** Describe `chats` in their order. Work is bounded by the chats: two reads of their newest facts, and for a chat with
 *  no checkpoint state and no final message in its newest batches, a page-by-page read back to its newest one.
 *  `checkpoints: false` never reads a checkpoint, for a reader that does not own the chat (PI-AGENT-010). Once
 *  `signal` aborts, the next page read rejects with the abort. */
export async function describeChats(
  source: AsyncEventStateReadSurface,
  chats: readonly DescribedChat[],
  options: { readonly checkpoints: boolean },
  signal?: AbortSignal,
): Promise<ChatDescription[]> {
  if (chats.length === 0) return []
  const [checkpoints, batches] = await Promise.all([
    options.checkpoints
      ? source.readSlice({ aggregateIds: chats.map((chat) => `session:${chat.id}`), types: ["conversation.checkpoint.updated"], order: "desc", limitPerAggregate: 1, limit: chats.length }, true)
      : undefined,
    newestBatchesOfEach(source, chats.map((chat) => `conversation:${chat.conversationId}`)),
  ])
  const states = checkpointStates(checkpoints?.facts ?? [])
  return Promise.all(chats.map(async (chat): Promise<ChatDescription> => {
    const aggregateId = `conversation:${chat.conversationId}`
    const newest = batches.get(aggregateId) ?? []
    const lastActivityAt = newest.find((fact): fact is StoredFact => !(fact instanceof CorruptEventRowError))?.timestamp
    const state = states.get(chat.conversationId)
    const final = state === undefined ? newestFinalText(newest) ?? await olderFinalText(source, aggregateId, newest, signal) : undefined
    const excerpt = state !== undefined ? { source: "checkpoint" as const, text: excerptOf(state) } : final !== undefined ? { source: "final" as const, text: excerptOf(final) } : undefined
    return { ...(lastActivityAt === undefined ? {} : { lastActivityAt }), ...(excerpt ? { excerpt } : {}) }
  }))
}

/** The newest final message before `newest`, the chat's newest batches, read one bounded page at a time until one
 *  is found or the history ends. */
async function olderFinalText(source: AsyncEventStateReadSurface, aggregateId: string, newest: readonly (StoredFact | CorruptEventRowError)[], signal: AbortSignal | undefined): Promise<string | undefined> {
  let page = newest
  while (page.length === TAIL_BATCHES) {
    signal?.throwIfAborted()
    // SAFETY: the loop guard holds the page length at TAIL_BATCHES, which is positive, so the last fact exists.
    const beforePosition = page[page.length - 1]!.position
    page = await newestBatches(source, aggregateId, beforePosition)
    const final = newestFinalText(page)
    if (final !== undefined) return final
  }
  return undefined
}

type Batch = StoredFact | CorruptEventRowError

/** The newest `TAIL_BATCHES` entry batches of each conversation aggregate, newest first, in one read. When the state
 *  Worker does not serve that read, such as when the batches of several chats together pass its response budget, each
 *  chat is read alone (`newestBatches`). */
async function newestBatchesOfEach(source: AsyncEventStateReadSurface, aggregateIds: readonly string[]): Promise<ReadonlyMap<string, readonly Batch[]>> {
  try {
    const { facts } = await source.readSlice({ aggregateIds, types: ["chat.entries.appended"], order: "desc", limitPerAggregate: TAIL_BATCHES, limit: aggregateIds.length * TAIL_BATCHES }, true)
    return Map.groupBy(facts, (fact) => fact instanceof CorruptEventRowError ? fact.row.aggregateId : fact.aggregateId)
  } catch (error) {
    if (!(error instanceof StateRequestNotServedError)) throw error
    return new Map(await Promise.all(aggregateIds.map(async (aggregateId) => [aggregateId, await newestBatches(source, aggregateId)] as const)))
  }
}

/** The newest `TAIL_BATCHES` entry batches of one conversation aggregate before `beforePosition`, newest first. When
 *  the state Worker does not serve that read, the batches are read one at a time, because a read of one fact is always
 *  served (ARCH-SUBSTRATE-049). */
async function newestBatches(source: AsyncEventStateReadSurface, aggregateId: string, beforePosition?: number): Promise<readonly Batch[]> {
  const query = { aggregateId, types: ["chat.entries.appended"], order: "desc" } as const
  try {
    return (await source.readSlice({ ...query, ...(beforePosition === undefined ? {} : { beforePosition }), limit: TAIL_BATCHES }, true)).facts
  } catch (error) {
    if (!(error instanceof StateRequestNotServedError)) throw error
  }
  const batches: Batch[] = []
  let before = beforePosition
  while (batches.length < TAIL_BATCHES) {
    const [batch] = (await source.readSlice({ ...query, ...(before === undefined ? {} : { beforePosition: before }), limit: 1 }, true)).facts
    if (batch === undefined) break
    batches.push(batch)
    before = batch.position
  }
  return batches
}

/** The current state of each conversation's newest checkpoint that states one. A fact that this release cannot read
 *  gives no excerpt. */
function checkpointStates(facts: readonly (StoredFact | CorruptEventRowError)[]): ReadonlyMap<string, string> {
  const states = new Map<string, string>()
  for (const fact of facts) {
    if (fact instanceof CorruptEventRowError) continue
    try {
      const { payload } = parseProjectionFact(fact, parseConversationCheckpointFact)
      if (payload.checkpoint.currentState.trim()) states.set(payload.conversationId, payload.checkpoint.currentState)
    } catch {
      continue
    }
  }
  return states
}

/** The text of the newest model message that calls no tool in these batches, newest batch first. A batch that this
 *  release cannot read is skipped. */
function newestFinalText(newestFirst: readonly (StoredFact | CorruptEventRowError)[]): string | undefined {
  for (const batch of newestFirst) {
    if (batch instanceof CorruptEventRowError) continue
    let fact
    try {
      fact = parseProjectionFact(batch, parseConversationTreeFact)
    } catch {
      continue
    }
    if (fact.type !== "chat.entries.appended") continue
    for (const entry of fact.payload.entries.toReversed()) {
      if (entry.kind !== "message" || entry.message.kind !== "assistant" || entry.displayOnly === true) continue
      const { content } = entry.message
      if (typeof content === "string") {
        if (content.trim()) return content
        continue
      }
      if (content.some((block) => block.type === "tool_use")) continue
      const text = content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n")
      if (text.trim()) return text
    }
  }
  return undefined
}

function excerptOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= EXCERPT_CHARS ? flat : `${flat.slice(0, EXCERPT_CHARS).trimEnd()}...`
}
