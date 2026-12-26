import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { isRecord, type UnknownRecord } from "../../../infra/guards/record.js"
import { currentToolState } from "../../session/conversation/conversation-projection.js"
import type { ConversationTreeWriterController } from "../../chat/tree-writer.js"
import { readChatTurnEndEvidence } from "../../session/control/chat-session-run-evidence.js"
import { AssistantPrefillSessionContextError } from "../../session/conversation/tree/conversation-tree-context.js"
import { CONTINUATION_MESSAGES } from "../../session/conversation/turn-end-record.js"

/** The handoff that the attempt `attemptId` saved in its conversation before its runtime ended, or undefined. Throws for
 *  one that it cannot read. */
export async function savedAgentHandoff(tree: Parameters<typeof currentToolState>[0], attemptId: string): Promise<UnknownRecord | undefined> {
  const saved = (await currentToolState(tree, "handoff")).find(([id]) => id === attemptId)
  if (!saved) return undefined
  const handoff: unknown = JSON.parse(saved[1])
  if (!isRecord(handoff)) throw new Error("The workflow agent's saved handoff is unreadable")
  return handoff
}

type AgentContext = Awaited<ReturnType<ConversationTreeWriterController["buildContext"]>>

/** One request's view of a workflow agent's conversation. */
interface PriorContextInput {
  readonly tree: ConversationTreeWriterController
  readonly reader: AsyncEventStateReadSurface
  readonly attemptId: string
  readonly conversationId: string
  readonly briefEntry: string
  /** Whether the agent's tree was empty before its brief committed. */
  readonly fresh: boolean
  /** Whether this is the first request of this build of the agent. */
  readonly firstRun: boolean
  readonly restoringWait: boolean
  readonly task: string
  readonly reopenedFailure: string | undefined
  /** Whether a person's interrupt waits to be recorded, read after the turn end evidence. */
  readonly interruptPending: () => boolean
  /** The held inputs to adopt in order on the first request; each resolves to whether it committed an entry. */
  readonly adopt: readonly (() => Promise<boolean>)[]
}

/**
 * Builds the context of one request of a workflow agent. The first request of a build commits, once each, what an
 * earlier build's conversation lacks: the reason a reopened agent continues,
 * the brief of an agent that was cut before it committed one, the continuation of a paused agent that a restart took down,
 * and the inputs that the agent holds. Later requests read the context as it is.
 */
export async function buildPriorAgentContext(input: PriorContextInput): Promise<AgentContext> {
  const { tree } = input
  // A reopened agent continues its failed attempt's conversation,
  // which can end on its answer. The continuation says why it
  // continues, before the context builder can add an unexpected-exit
  // nudge, and its entry id commits it once per reopened attempt.
  if (input.firstRun && !input.fresh && input.reopenedFailure !== undefined) await tree.commitSystemTurn(reopenedContinuation(input.reopenedFailure), `workflow-reopen:${input.attemptId}`)
  let context = await buildContextCommittingContinuation(tree, input.restoringWait)
  if (!input.firstRun) return context
  if (!input.fresh) {
    // An agent accepts a held message before its brief commits, and crash
    // recovery commits that message into the empty tree. Such a tree is not
    // fresh and still lacks the brief. A tree that has the entry commits
    // nothing.
    if (input.task) {
      await tree.commitSystemTurn(input.task, input.briefEntry)
      context = await tree.buildContext()
    }
    // An agent a person interrupted and a restart then took down resumes
    // here, in its own conversation. Its record states only the
    // interrupt, so this resume records the continuation a live Resume
    // records, and the agent goes on without its brief being seeded again.
    const end = !input.restoringWait ? (await readChatTurnEndEvidence(input.reader, input.conversationId))?.turnEnd.end : undefined
    if ((end?.reason === "paused" || (end?.reason === "crash" && end.recovery)) && !input.interruptPending()) {
      await tree.commitSystemTurn(end.reason === "crash" ? CONTINUATION_MESSAGES.unexpected_exit : CONTINUATION_MESSAGES.resumed)
      context = await tree.buildContext()
    }
  }
  for (const adopt of input.adopt) {
    if (await adopt()) context = await tree.buildContext()
  }
  return context
}

async function buildContextCommittingContinuation(tree: ConversationTreeWriterController, allowAssistantTail: boolean): Promise<AgentContext> {
  try {
    return await tree.buildContext({ allowAssistantTail })
  } catch (err) {
    if (!(err instanceof AssistantPrefillSessionContextError)) throw err
    // A resumed worker can be parked after an assistant wait marker, unlike
    // chat paths that commit a fresh user turn before reading context.
    await tree.commitSystemTurn(CONTINUATION_MESSAGES.unexpected_exit)
    return await tree.buildContext()
  }
}

/** The continuation of a failed workflow agent that a person or its parent
 *  resumed, with `failure`, the reason its attempt recorded. */
function reopenedContinuation(failure: string): string {
  return `Your previous attempt at this work failed, and a person or your parent resumed you. The recorded failure: ${failure}\n\nContinue from where you stopped. Do not repeat work that finished. Finish with your handoff.`
}
