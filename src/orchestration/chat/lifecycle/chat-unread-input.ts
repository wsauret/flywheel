import { resumeMessage } from "../../agent-runtime/loop/agent-loop-input.js"
import type { ConversationTreeWriterController } from "../tree-writer.js"
import type { ChatTurnMailbox } from "../turn-mailbox.js"

/** Whether one run read the chat's queued input, and what may start the next
 *  run. A run that ended before it read the queue, such as one whose model
 *  route is refused, would end the same way on the same queue. So input that
 *  waited already never starts another run: only input that the person gives
 *  after the stop does. */
export function watchChatRun(mailbox: Pick<ChatTurnMailbox, "drains" | "observeUserInput">) {
  let drainsAtStart: number | undefined
  let laterInput: (() => boolean) | undefined
  const readQueue = (): boolean => drainsAtStart !== undefined && mailbox.drains > drainsAtStart
  return {
    readQueue,
    /** The run has its runner, whose loop is the next reader of the queue. */
    started(): void { drainsAtStart = mailbox.drains },
    interrupted(): void { if (!readQueue()) laterInput = mailbox.observeUserInput() },
    failed(): void { if (!readQueue()) laterInput ??= mailbox.observeUserInput() },
    /** Whether input that waits as the run ends may start the next run. */
    admitsNext: (aborted: boolean): boolean => readQueue() && !aborted || laterInput?.() === true,
  }
}

/** Records each Resume that a refused run did not read, as its loop would
 *  have. The cut it answers is then continued, so the chat rests on the
 *  failure and owes no continuation (ARCH-SESSIONS-039). */
export async function recordUnreadResumes(ports: {
  readonly mailbox: Pick<ChatTurnMailbox, "takeResumes">
  readonly treeWriter: Pick<ConversationTreeWriterController, "commitSystemTurn">
  readonly onTreeFailure: (error: unknown) => void
}): Promise<void> {
  try {
    for (const { recovery } of ports.mailbox.takeResumes()) await ports.treeWriter.commitSystemTurn(resumeMessage(recovery))
  } catch (error) {
    ports.onTreeFailure(error)
  }
}
