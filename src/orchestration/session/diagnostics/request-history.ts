import type { ContentBlock, ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { LlmToolOutputPart } from "../../../infra/providers/llm/tool-output-part-schema.js"
import { resolveSessionContentReference, type ContentResolver } from "../../../infra/substrate/runtime-facts/tool-content.js"
import { planSessionContent, type SessionContentNodeRow } from "../../../infra/substrate/session-content.js"
import type { StoredMessageReference } from "../../../infra/substrate/session-content-schema.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { hydrateStoredImage, planStoredImages, type StoredImagePart } from "../../../infra/substrate/stored-images.js"
import type { ConversationCapture } from "../conversation/tree/conversation-tree-context.js"
import type { PromptMessagePart } from "../runtime-facts/provider-request-audit-types.js"

type MessageRange = Exclude<PromptMessagePart, StoredMessageReference>
type MessageHolder = MessageRange extends infer Range ? Range extends MessageRange ? Omit<Range, "start" | "count"> : never : never

/** What already keeps messages of a request's history: a conversation, or an earlier request of the same run. */
export interface RequestHistorySource {
  readonly holder: MessageHolder
  /** The position of each message in what the holder rebuilds to. A message is the same one only by identity. */
  readonly positions: ReadonlyMap<ConversationMessage, number>
}

/** The conversation that a replay continued from. `sent` holds the messages of `prior` as the replay sends them, one
 *  for one, which a context-only replay does not send as the conversation holds them. Undefined when the conversation
 *  held no entry. */
export function conversationHistorySource(
  { messages, committed }: ConversationCapture,
  prior: readonly ConversationMessage[],
  sent: readonly ConversationMessage[],
  contextOnly: boolean,
): RequestHistorySource | undefined {
  const { conversationId, leafEntryId, count } = committed
  if (leafEntryId === null) return undefined
  const held = new Map(messages.slice(0, count).map((message, at) => [message, at]))
  const positions = new Map<ConversationMessage, number>()
  for (const [index, message] of sent.entries()) {
    const source = prior[index]
    const at = source && held.get(source)
    if (at !== undefined) positions.set(message, at)
  }
  return { holder: { type: "conversation_messages", conversationId, leafEntryId, ...(contextOnly ? { projection: "context-only" } : {}) }, positions }
}

/** A recorded request whose history was `history`. */
export function requestHistorySource(requestId: string, history: readonly ConversationMessage[]): RequestHistorySource {
  return { holder: { type: "request_messages", requestId }, positions: new Map(history.map((message, at) => [message, at])) }
}

/** Where `history` is kept, in its order: each run of messages that `source` holds by its place there, and every other
 *  message by its content. The caller stages `nodes` before it records the parts. */
export function planRequestHistory(history: readonly ConversationMessage[], source: RequestHistorySource | undefined) {
  const parts: PromptMessagePart[] = []
  const nodes: SessionContentNodeRow[] = []
  let run: { readonly holder: MessageHolder; readonly start: number; count: number } | undefined
  const closeRun = (): void => {
    if (run) parts.push({ ...run.holder, start: run.start, count: run.count })
    run = undefined
  }
  for (const message of history) {
    const at = source?.positions.get(message)
    if (run && at === run.start + run.count) {
      run.count += 1
      continue
    }
    closeRun()
    if (source && at !== undefined) run = { holder: source.holder, start: at, count: 1 }
    else parts.push(storeMessage(message, nodes))
  }
  closeRun()
  return { parts, nodes }
}

type MessagePart = ContentBlock | LlmToolOutputPart

/** The stored form of one message. Its images are references to the same content that a conversation stores them as. */
function storeMessage(message: ConversationMessage, nodes: SessionContentNodeRow[]): StoredMessageReference {
  const stored = typeof message.content === "string" ? message : { ...message, content: planStoredImages<MessagePart>(message.content, nodes) }
  const planned = planSessionContent(JSON.stringify(stored))
  nodes.push(...planned.nodes)
  return { type: "message_reference", content: planned.reference }
}

/** The message that `reference` of the fact `event` names, with its content proven.
 *  @throws {InvariantViolation} When its content is missing or does not match. */
export function readStoredMessage(resolver: ContentResolver, event: StoredFact, reference: StoredMessageReference): ConversationMessage {
  const at = { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId }
  // The content is proven against its hash, and only `storeMessage` writes it.
  const message = JSON.parse(resolveSessionContentReference(resolver, event.sessionId, reference.content, at))
  if (typeof message.content === "string") return message
  const content = message.content.map((part: MessagePart | StoredImagePart) => part.type === "image_reference" ? hydrateStoredImage(resolver, event.sessionId, part, at) : part)
  return { ...message, content }
}
