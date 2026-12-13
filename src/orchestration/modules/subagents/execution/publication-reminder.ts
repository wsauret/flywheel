import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { MessageEntry } from "../../../session/conversation/conversation-entry-types.js"
import type { ModuleAgentTasks } from "../../../module-contract/module-agent-tasks.js"
import { createConversationTreeProjection, currentBranchNewestFirst } from "../../../session/conversation/conversation-projection.js"
import { createSubagentRunsByToolUseIdCursorReader } from "../history/subagent-history.js"
import { publicationScope } from "./publication.js"

interface Pending {
  runId: string
  createdAt: number
  reason: string
  progress?: string
  repeated: boolean
}

function cancelled(message: ConversationMessage | MessageEntry["message"]): boolean {
  if (message.kind !== "user" || message.origin !== "human") return false
  const text = typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "").join("")
  return /^cancel publication[.!]?$/i.test(text.trim())
}

/** A compacted prompt is not the ledger. Read each call's latest run, then consult the parent branch
 *  for recovery instructions that have already been given, including before a context reset. */
export const publicationReminder: NonNullable<ModuleAgentTasks["completionReminder"]> = async (reader, sessionId, messages, conversationId) => {
  const { runsByToolUseId } = await createSubagentRunsByToolUseIdCursorReader(reader, sessionId).replay()
  const pending = new Map<string, Pending>()
  for (const run of runsByToolUseId.values()) {
    if (run.agentType !== "ship" || !run.prompt || (conversationId && run.parentConversationId !== conversationId)) continue
    for (const item of publicationScope(run.prompt) ?? []) {
      const target = item.destination
      const selection = [item.files.toSorted(), item.pull_request === true, item.remote, item.branch]
      const request = JSON.stringify([run.executionCwd, item.repository, ...selection])
      const key = target ? JSON.stringify([target.repositoryId, target.urlHash, ...selection]) : request
      // Only an unbound request can be superseded by a newly configured destination.
      const previous = pending.get(key) ?? pending.get(request)
      pending.delete(request)
      const receipt = run.status === "completed" ? run.publications?.find((entry) => entry.repository === item.repository) : undefined
      if (run.status === "stopped" || (receipt?.verified && receipt.commit && receipt.tip)) {
        pending.delete(key)
        continue
      }
      const reason = receipt?.detail && receipt.recovery ? `${receipt.detail}. ${receipt.recovery}` : `Publication attempt ${run.childSessionId} has no verified handoff (${run.status}). Check the destination before retrying an interrupted push.`
      pending.set(key, {
        runId: run.childRunId, createdAt: run.createdAt ?? 0, reason: `${item.repository}: ${reason}`,
        progress: receipt?.commit, repeated: previous !== undefined && previous.progress === receipt?.commit,
      })
    }
  }
  if (!pending.size) return undefined
  const reminded = new Set<string>()
  const observe = (message: ConversationMessage | MessageEntry["message"], timestamp: number) => {
    if (cancelled(message)) {
      for (const [key, item] of pending) if (item.createdAt <= timestamp) pending.delete(key)
    }
    if (message.kind !== "user" || message.origin !== "system" || typeof message.content !== "string") return
    const marker = /^\[publication recovery: ([^\]]+)\]/.exec(message.content)
    for (const id of marker?.[1]?.split(",") ?? []) reminded.add(id)
  }
  if (conversationId) {
    const tree = await createConversationTreeProjection(reader, conversationId).replay()
    const oldest = Math.min(...Array.from(pending.values(), (item) => item.createdAt))
    for (const entry of currentBranchNewestFirst(tree)) {
      const timestamp = Date.parse(entry.timestamp)
      if (timestamp < oldest) break
      if (entry.kind === "message") observe(entry.message, timestamp)
    }
  }
  // The current turn's writes need not have reached the tree yet.
  for (const message of messages.toReversed()) {
    if (message.kind === "assistant" && typeof message.content !== "string" && message.content.some((block) => block.type === "tool_use" && runsByToolUseId.has(block.id))) break
    observe(message, Infinity)
  }
  if (!pending.size) return undefined
  const outstanding = [...pending.values()]
  const problems = outstanding.map(({ reason }) => reason).join("\n")
  if (outstanding.some((entry) => entry.repeated || reminded.has(entry.runId))) {
    return { kind: "decision", text: `Publication is still unverified. Decide whether to retry or cancel.\n${problems}` }
  }
  const ids = [...new Set(outstanding.map(({ runId }) => runId))].join(",")
  return { kind: "retry", text: `[publication recovery: ${ids}] Publication is unverified. Do not finish. Resolve the problem and delegate publication again before reporting completion. Include concurrent edits in whole selected files. Do not repeat a failed action without progress. If no permitted recovery remains, ask for the exact decision needed.\n${problems}` }
}
