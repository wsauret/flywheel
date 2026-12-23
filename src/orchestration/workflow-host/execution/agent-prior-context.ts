import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { ConversationTreeWriterController } from "../../chat/tree-writer.js"
import { readChatTurnEndEvidence } from "../../session/control/chat-session-run-evidence.js"
import { AssistantPrefillSessionContextError } from "../../session/conversation/tree/conversation-tree-context.js"
import { CONTINUATION_MESSAGES } from "../../session/conversation/turn-end-record.js"
import { historicalWorkerTaskRootId } from "../attempt/historical-worker-task.js"

type AgentContext = Awaited<ReturnType<ConversationTreeWriterController["buildContext"]>>

/** Remove after 2027-04-13, with the restatement that uses it. */
const RESTATED_BRIEF = "Your brief follows. It applies to all of the work above and to the rest of your work."

/** One request's view of a workflow agent's conversation. */
interface PriorContextInput {
  readonly tree: ConversationTreeWriterController
  readonly reader: AsyncEventStateReadSurface
  readonly workflowId: string
  readonly attemptId: string
  readonly conversationId: string
  readonly briefEntry: string
  /** Whether the agent's tree was empty before its brief committed. */
  readonly fresh: boolean
  /** Whether this is the first request of this build of the agent. */
  readonly firstRun: boolean
  readonly restoringWait: boolean
  readonly userPrompt: string
  readonly task: string
  readonly reopenedFailure: string | undefined
  /** Whether a person's interrupt waits to be recorded, read after the turn end evidence. */
  readonly interruptPending: () => boolean
  /** The held inputs to adopt in order on the first request; each resolves to whether it committed an entry. */
  readonly adopt: readonly (() => Promise<boolean>)[]
}

/**
 * Builds the context of one request of a workflow agent. The first request of a build commits, once each, what an
 * earlier build's conversation lacks: the recovered task of a historical tree, the reason a reopened agent continues,
 * the restated brief of a tree from before brief entries, the continuation of a paused agent that a restart took down,
 * and the inputs that the agent holds. Later requests read the context as it is.
 */
export async function buildPriorAgentContext(input: PriorContextInput): Promise<AgentContext> {
  const { tree } = input
  if (input.firstRun && !input.fresh) {
    const rootId = await historicalWorkerTaskRootId(input.reader, input.workflowId, input.attemptId, input.conversationId)
    if (rootId) {
      // This append closes an assistant-ended suffix itself, before the
      // ordinary context builder can add an unexpected-exit nudge.
      await tree.commitSystemTurn(
        `Recovered original task context, not a new request. Recorded operator instructions and completed work still apply.\n\n${input.userPrompt}`,
        `workflow-task-recovery:${rootId}:${input.attemptId}`,
      )
    }
    // A reopened agent continues its failed attempt's conversation,
    // which can end on its answer. The continuation says why it
    // continues, before the context builder can add an unexpected-exit
    // nudge, and its entry id commits it once per reopened attempt.
    if (input.reopenedFailure !== undefined) await tree.commitSystemTurn(reopenedContinuation(input.reopenedFailure), `workflow-reopen:${input.attemptId}`)
  }
  let context = await buildContextCommittingContinuation(tree, input.restoringWait)
  if (!input.firstRun) return context
  if (!input.fresh) {
    // An agent that a build before 2026-10-14 started held its brief in
    // the system prompt, so its tree has no brief entry: restate the brief
    // once. A tree that has the entry commits nothing. Remove after
    // 2027-04-13.
    if (input.task) {
      await tree.commitSystemTurn(`${RESTATED_BRIEF}\n\n${input.task}`, input.briefEntry)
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
