import { randomUUID } from "node:crypto"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { SubagentRunEntry } from "./subagent-run-types.js"
import type { SessionHistoryRecoveryInput } from "../../../module-contract/module-seams.js"
import { isSessionOwnerGone } from "../../../session/pid-lock.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../session/persistence/session-fact-writer.js"
import { recordSubagentInterrupted, buildSubagentCompleted } from "./subagent-run-fact-writers.js"
import { readSubagentRuns } from "./subagent-run-projection.js"
import { tryOpenConversationTree } from "../../../session/conversation/tree/conversation-tree-handle.js"
import { currentBranchNewestFirst } from "../../../session/conversation/conversation-projection.js"
import { readOwesContinuation } from "../../../session/control/chat-session-run-evidence.js"
import { readCapacityWait } from "../../../session/control/capacity-wait-cell.js"
import { returnUnreadHumanInput } from "../../../session/control/messaging/composer-returns.js"
import { readUnreadMessages } from "../../../session/conversation/queued-user-inputs.js"

/** The input of the handoff that ended a run, as the run's own conversation holds it. Undefined when the run submitted none
 *  that was accepted. */
export async function acceptedHandoff(
  store: AsyncEventStateReadSurface,
  { childSessionId, conversationId, createPosition, completionPosition }: Pick<SubagentRunEntry, "childSessionId" | "conversationId" | "createPosition" | "completionPosition">,
): Promise<{ readonly [key: string]: unknown } | undefined> {
  const tree = await tryOpenConversationTree({ sessionId: childSessionId, conversationId, store })
  if (!tree) return undefined
  try {
    // A crash can precede the new assignment's first message. A script can also
    // reconnect to the first run after another assignment has handed off.
    const state = await tree.getState()
    const accepted = new Set<string>()
    for (const entry of currentBranchNewestFirst(state)) {
      // SAFETY: the projection commits each accepted entry and its source together.
      const position = state.entrySourcesById[entry.id]!.position
      if (completionPosition !== undefined && position >= completionPosition) continue
      if (createPosition !== undefined && position <= createPosition) break
      if (entry.kind !== "message" || entry.displayOnly) continue
      const { message } = entry
      if (message.kind === "user") break
      if (message.kind === "toolResult" && !message.isError && !message.interrupted && !message.blocked) accepted.add(message.toolUseId)
      if (message.kind === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "tool_use" && part.name === "handoff" && accepted.has(part.id)) return part.input
        }
      }
    }
    return undefined
  } finally { tree.dispose() }
}

/** Cold-runtime boundary for subagent history. Current child-owned runs become
 * crash-paused and retain their binding for explicit resume. */
export async function recoverStaleSubagentRuns(input: SessionHistoryRecoveryInput): Promise<void> {
  if (!(input.mayRecover?.() ?? isSessionOwnerGone(input.sessionId, input.stateDir))) return

  const initialRuns = await readSubagentRuns(input.projectionReader, input.sessionId)
  const latest = initialRuns.at(-1)
  const cells = latest?.childSessionId === input.sessionId && (latest.status === "created" || latest.status === "completed")
    ? (await readUnreadMessages(input.projectionReader, input.sessionId)).filter((cell) => cell.origin === "human" || cell.producer?.kind === "human") : []
  if (latest?.childSessionId === input.sessionId && (latest.status === "created" || (latest.status === "completed" && cells.length > 0))) {
    const handoff = await acceptedHandoff(input.projectionReader, latest)
    if (handoff !== undefined) {
      // A crash between the recorded handoff and the end of its settlement
      // can leave a person's queued messages unreturned.
      await returnUnreadHumanInput({ reader: input.projectionReader, writer: input.writer }, { sessionId: input.sessionId, name: latest.description }, cells)
      if (latest.status === "created") await input.writer.append(prepareSessionFactAppend(input.sessionId, buildSubagentCompleted({
        childRunId: latest.childRunId, status: "completed", isError: false, content: JSON.stringify(handoff), durationMs: 0,
      })))
      return
    }
  }
  // The runtime continues an open run by itself: at the cut that repair
  // recorded, or at the time its agent waits for.
  const continues = latest?.status === "created"
    && (await readOwesContinuation(input.projectionReader, latest.conversationId) || await readCapacityWait(input.projectionReader, input.sessionId) !== undefined)
  const openRuns = initialRuns.filter((run) => run.status === "created" && !(continues && run === latest))
  if (openRuns.length === 0) return
  const recoveryId = randomUUID()
  const writer = createSessionFactWriter({ sessionId: input.sessionId, writer: input.writer })
  try {
    await writer.transaction(() => {
      for (const { childRunId } of openRuns) recordSubagentInterrupted(writer, { childRunId, reason: "runtime_restarted", recoveryId })
    })
  } finally {
    writer.dispose()
  }
}
