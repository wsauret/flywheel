import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { MessageEntry } from "../../../session/conversation/conversation-entry-types.js"
import type { ModuleAgentTasks } from "../../../module-contract/module-agent-tasks.js"
import { createConversationTreeProjection, currentBranchNewestFirst } from "../../../session/conversation/conversation-projection.js"
import { readSubagentParentRuns } from "../history/subagent-history.js"
import { publicationScope, repositoryId } from "./publication.js"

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

/** A compacted prompt is not the ledger. Read the latest run of each publication call, then consult the
 *  parent branch for recovery instructions that have already been given, including before a context reset.
 *  A failure is pending per repository and file, so a later verified run of a file clears it from any checkout, under any
 *  selection and destination.
 *  The reminder steers the agent only (PI-AGENT-009): a failure gets one reminder until a retry makes progress,
 *  and the agent reports a blocker to the person itself. */
export const publicationReminder: NonNullable<ModuleAgentTasks["completionReminder"]> = async (reader, sessionId, messages, conversationId, has = () => true) => {
  const runs = await readSubagentParentRuns(reader, sessionId)
  const pending = new Map<string, Pending>()
  for (const toolUseId of runs.callsOf("ship")) {
    const run = runs.call(toolUseId)
    if (run?.agentType !== "ship" || !run.prompt || run.parentConversationId !== conversationId) continue
    for (const item of publicationScope(run.prompt) ?? []) {
      const repository = repositoryId(item)
      const receipt = run.status === "completed" ? run.publications?.find((entry) => entry.repository === item.repository) : undefined
      const settled = run.status === "stopped" || (receipt?.verified && receipt.commit && receipt.tip)
      const reason = receipt?.detail && receipt.recovery ? `${receipt.detail}. ${receipt.recovery}` : `Publication attempt ${run.childSessionId} has no verified handoff (${run.status}). Check the destination before retrying an interrupted push.`
      for (const file of item.files) {
        const request = JSON.stringify([run.executionCwd, item.repository, file])
        const key = repository ? JSON.stringify([repository, file]) : request
        // A dispatch that found no repository is pending under its request, which a later run of the same request replaces.
        const previous = pending.get(key) ?? pending.get(request)
        pending.delete(request)
        if (settled) {
          pending.delete(key)
          continue
        }
        pending.set(key, {
          runId: run.childRunId, createdAt: run.createdAt ?? 0, reason: `${item.repository}: ${reason}`,
          progress: receipt?.commit, repeated: previous !== undefined && previous.progress === receipt?.commit,
        })
      }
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
  const tree = await createConversationTreeProjection(reader, conversationId).replay()
  const oldest = Math.min(...Array.from(pending.values(), (item) => item.createdAt))
  for (const entry of currentBranchNewestFirst(tree)) {
    const timestamp = Date.parse(entry.timestamp)
    if (timestamp < oldest) break
    if (entry.kind === "message") observe(entry.message, timestamp)
  }
  // The current turn's writes need not have reached the tree yet.
  for (const message of messages.toReversed()) {
    if (message.kind === "assistant" && typeof message.content !== "string" && message.content.some((block) => block.type === "tool_use" && runs.call(block.id) !== undefined)) break
    observe(message, Infinity)
  }
  const fresh = [...pending.values()].filter((entry) => !entry.repeated && !reminded.has(entry.runId))
  if (!fresh.length) return undefined
  const ids = [...new Set(fresh.map(({ runId }) => runId))].join(",")
  const problems = [...new Set(fresh.map(({ reason }) => reason))].join("\n")
  // A chat that lost the shell or the Ship agent cannot retry, so it reports the state that the person must know.
  const next = has("persona:ship")
    ? "Do not finish. Follow each recovery below, and delegate publication again where it is still needed, before reporting completion. Do not repeat a failed action without progress. If no permitted recovery remains, ask for the exact decision needed."
    : "You cannot publish now. Tell the person that these files are not published, and why."
  return `[publication recovery: ${ids}] Publication is unverified. ${next}\n${problems}`
}
