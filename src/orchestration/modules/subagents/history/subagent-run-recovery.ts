import { randomUUID } from "node:crypto"
import type { SessionHistoryRecoveryInput } from "../../../module-contract/module-seams.js"
import { isSessionOwnerGone } from "../../../session/pid-lock.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../session/persistence/session-fact-writer.js"
import { recordSubagentInterrupted, buildSubagentCompleted } from "./subagent-run-fact-writers.js"
import { readSubagentRuns } from "./subagent-run-projection.js"
import { tryOpenConversationTree } from "../../../session/conversation/tree/conversation-tree-handle.js"
import { readOwesContinuation } from "../../../session/control/chat-session-run-evidence.js"
import { readCapacityWait } from "../../../session/control/capacity-wait-cell.js"
import { returnUnreadHumanInput } from "../../../session/control/messaging/composer-returns.js"
import { readUnreadMessages } from "../../../session/conversation/queued-user-inputs.js"

/** Cold-runtime boundary for subagent history. Current child-owned runs become
 * crash-paused and retain their binding for explicit resume. */
export async function recoverStaleSubagentRuns(input: SessionHistoryRecoveryInput): Promise<void> {
  if (!(input.mayRecover?.() ?? isSessionOwnerGone(input.sessionId, input.projectRoot))) return

  const initialRuns = await readSubagentRuns(input.projectionReader, input.sessionId)
  const latest = initialRuns.at(-1)
  const cells = latest?.childSessionId === input.sessionId && (latest.status === "created" || latest.status === "completed")
    ? (await readUnreadMessages(input.projectionReader, input.sessionId)).filter((cell) => cell.origin === "human" || cell.producer?.kind === "human") : []
  if (latest?.childSessionId === input.sessionId && (latest.status === "created" || (latest.status === "completed" && cells.length > 0))) {
    const tree = await tryOpenConversationTree({ sessionId: input.sessionId, conversationId: latest.conversationId, store: input.projectionReader, writer: input.writer })
    if (tree) {
      try {
        // The walk below stops at the newest user message, and each result it
        // reads follows its call, so the tail up to that message holds the call.
        const branch = await tree.getBranchTail((chunk) => chunk.some((entry) => entry.kind === "message" && !entry.displayOnly && entry.message.kind === "user"))
        const calls = new Map(branch.flatMap((entry) => entry.kind === "message" && entry.message.kind === "assistant" && Array.isArray(entry.message.content) ? entry.message.content.flatMap((part) => part.type === "tool_use" && part.name === "handoff" ? [[part.id, part.input] as const] : []) : []))
        for (const entry of branch.toReversed()) {
          if (entry.kind !== "message" || entry.displayOnly) continue
          if (entry.message.kind === "user") break
          if (entry.message.kind !== "toolResult" || entry.message.isError || entry.message.interrupted || entry.message.blocked || !calls.has(entry.message.toolUseId)) continue
          // Remove after 2027-04-22: older successful handoffs can retain
          // explicitly human queued cells instead of returning them.
          await returnUnreadHumanInput({ reader: input.projectionReader, writer: input.writer }, { sessionId: input.sessionId, name: latest.description }, cells)
          if (latest.status === "created") await input.writer.append(prepareSessionFactAppend(input.sessionId, buildSubagentCompleted({
            childRunId: latest.childRunId, status: "completed", isError: false, content: JSON.stringify(calls.get(entry.message.toolUseId)), durationMs: 0,
          })))
          return
        }
      } finally { tree.dispose() }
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
