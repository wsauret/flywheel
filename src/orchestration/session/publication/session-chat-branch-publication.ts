import type { AsyncEventStateReadSurface, GuardedEventStoreAppend } from "../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { hydrateToolContentFact } from "../../../infra/substrate/store/tool-content-hydration.js"
import { extractToolContentFact } from "../../../infra/substrate/runtime-facts/tool-content-extraction.js"
import { parseSessionRuntimeFact } from "../runtime-facts/session-runtime-event-types.js"
import { isPersonShellEntry } from "../conversation/tree/conversation-message-entry.js"
import type { ConversationEntry } from "../conversation/conversation-entry-types.js"
import {
  buildSessionAuthProfileSelectedFact,
  buildSessionChildLinkedFact,
  buildSessionCreatedFact,
  buildSessionRolesSnapshottedFact,
} from "../metadata/session-metadata-facts.js"
import { buildSessionMetadataAppend } from "../metadata/catalog/session-metadata-store.js"
import type { ReplayedSession, Session } from "../metadata/schemas.js"
import { forkSessionTitles } from "../metadata/session-title.js"
import { parseConversationCheckpointFact, type ConversationCheckpoint } from "../persistence/conversation-checkpoint-facts.js"
import { conversationPromptFixedFact, type ConversationPromptBaseline } from "../conversation-records/conversation-prompt-baseline.js"

/** Publish only settled commands on the copied branch. A running process belongs
 *  to its original session. Referenced output must resolve in the fork's own
 *  content store, even if the source session is later deleted. */
export async function forkCommandResults(
  reader: AsyncEventStateReadSurface, sourceSessionId: string, sessionId: string, entries: readonly ConversationEntry[],
): Promise<GuardedEventStoreAppend[]> {
  const toolUseIds = entries.filter(isPersonShellEntry).map(entry => entry.id)
  if (!toolUseIds.length) return []
  const { facts, toolContent } = await reader.readSlice({
    aggregateId: `session:${sourceSessionId}`, toolUseIds, types: ["tool.background_command.recorded", "tool.execution_output.recorded"],
  })
  const results: GuardedEventStoreAppend[] = []
  const settled = new Set<string>()
  for (const event of facts) {
    if (event instanceof Error) throw event
    const fact = parseProjectionFact(hydrateToolContentFact(event, toolContent), parseSessionRuntimeFact)
    if (fact.type === "tool.background_command.recorded" && fact.payload.state === "settled") {
      settled.add(fact.payload.toolUseId)
    } else if (fact.type !== "tool.execution_output.recorded" || !settled.has(fact.payload.toolUseId)) continue
    const { fact: stored, contentRows } = extractToolContentFact(fact)
    results.push({ aggregateId: `session:${sessionId}`, sessionId, timestamp: event.timestamp, ...stored, ...(contentRows ? { contentRows } : {}) })
  }
  return results
}

/** Prepares an inactive independent chat and its ancestry links. The caller
 * validates the destination conversation before atomically publishing these
 * facts; no source conversation or lifecycle is changed. The branch starts
 * with the source's `checkpoint` (ARCH-SESSIONS-042); a source without one
 * gives the branch none. It also starts with the source's fixed system prompt
 * (`promptBaseline`, ARCH-CONTEXT-044), so it sends the bytes that its source sent. */
export function prepareChatBranchPublication(input: {
  sourceSessionId: string
  source: Extract<ReplayedSession, { kind: "chat" }>
  checkpoint: ConversationCheckpoint | undefined
  promptBaseline: ConversationPromptBaseline | undefined
  targetSessionId: string
  targetConversationId: string
  /** The directory that the copied history leaves the new chat in: the source's recorded directory when the copy
   *  holds the source's moves, else the source's current directory. */
  executionCwd: string
  now: string
}): GuardedEventStoreAppend[] {
  const { sourceSessionId, source, checkpoint, promptBaseline, targetSessionId, targetConversationId, executionCwd, now } = input
  const titles = forkSessionTitles(source)
  const timestamp = Date.parse(now)
  const target: Session = {
    kind: "chat",
    command: "chat",
    conversationId: targetConversationId,
    label: titles.full,
    shortLabel: titles.short,
    name: titles.full,
    lifecycleState: "inactive",
    executionCwd,
    lastUpdated: now,
    createdAt: now,
    launchedFrom: { parentSessionId: sourceSessionId },
    ...(source.authProfileId !== undefined ? { authProfileId: source.authProfileId } : {}),
  }
  return [
    { ...buildSessionMetadataAppend(targetSessionId, buildSessionCreatedFact(target), timestamp), expectedSeq: 0 },
    ...(source.authProfileId !== undefined
      ? [buildSessionMetadataAppend(targetSessionId, buildSessionAuthProfileSelectedFact(source.authProfileId), timestamp)]
      : []),
    ...(source.roleAssignments
      ? [buildSessionMetadataAppend(
          targetSessionId,
          buildSessionRolesSnapshottedFact(source.roleAssignments.defaults, now, source.roleAssignments.overrides),
          timestamp,
        )]
      : []),
    ...(checkpoint ? [{
      aggregateId: `session:${targetSessionId}`,
      sessionId: targetSessionId,
      timestamp,
      ...parseConversationCheckpointFact({ type: "conversation.checkpoint.updated", version: 1, actor: "flywheel", payload: { conversationId: targetConversationId, checkpoint } }),
    }] : []),
    ...(promptBaseline ? [{
      aggregateId: `session:${targetSessionId}`,
      sessionId: targetSessionId,
      timestamp,
      ...conversationPromptFixedFact(targetConversationId, promptBaseline),
    }] : []),
    buildSessionMetadataAppend(sourceSessionId, buildSessionChildLinkedFact(targetSessionId, now), timestamp),
  ]
}
