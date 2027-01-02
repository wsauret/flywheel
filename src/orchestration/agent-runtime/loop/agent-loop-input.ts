import type { AgentLoopOptions } from "../agent-loop-types.js";
import type { AgentLoopClosureMode } from "./closure/agent-loop-closure.js";
import type { AgentLoopInput } from "../../../infra/substrate/events/agent-loop-events.js";
import { chatInputContent } from "../../../infra/substrate/events/chat-input.js";
import { trailingAlternatingMessage, type ContentBlock } from "../../../infra/providers/llm/conversation/conversation-message.js";
import type { LoopUserMetadata } from "./turn/agent-loop-history.js";
import { CONTINUATION_MESSAGES } from "../../session/conversation/turn-end-record.js";
import { completionWorkIds } from "../../session/control/background-work/background-work-notifications.js";
import type { ReplyOwed } from "./reply-nudge.js";
import { textChars } from "../tools/results/truncation.js";

type MessageInput = Extract<AgentLoopInput, { kind: "message" }>;

interface MessageInputEffects {
  clearRequestContext(): void;
  logicalTurnStarted(origin: "user" | "background"): void;
  pushUser(content: string | ContentBlock[], humanTyped: boolean, metadata?: LoopUserMetadata): void | Promise<void>;
  /** Charges the loop's context admission budget (ContextAdmission.admit). */
  admit(chars: number, delivered?: readonly string[]): void;
  visibleReplyRequired(owed: ReplyOwed): void;
}

/** Applies one message input's provenance and logical-turn side effects. */
export async function consumeAgentLoopMessageInput(
  input: MessageInput,
  startLogicalTurn: boolean,
  preserveRequestContext: boolean,
  effects: MessageInputEffects,
): Promise<"continue"> {
  const visible = input.origin !== "silent-system";
  // A message from another session is visible, but it is never the intent
  // of the person: it keeps the request context and the output-limit
  // allowance, as a background notification does. It requires no reply
  // either: most messages need none, and a forced reply becomes an
  // acknowledgement that wakes the sender again. The envelope tells the
  // recipient when an answer is due.
  const personTurn = visible && input.origin !== "session";
  if (startLogicalTurn) {
    if (personTurn && !preserveRequestContext) effects.clearRequestContext();
    effects.logicalTurnStarted(personTurn ? "user" : "background");
  }
  const content = chatInputContent(input);
  await effects.pushUser(content, visible, {
    ...(input.invocation ? { invocation: input.invocation } : {}),
    ...(input.review ? { review: input.review } : {}),
    ...(input.dispatchIds ? { dispatchIds: input.dispatchIds } : {}),
    ...(input.backgroundNotificationIds ? { backgroundNotificationIds: input.backgroundNotificationIds } : {}),
    ...(input.origin === "human" ? { origin: "human" as const } : {}),
    ...(input.submissionIds ? { submissionIds: input.submissionIds } : {}),
    ...(input.producer ? { producer: input.producer } : {}),
    ...(input.runtimeNotice ? { runtimeNotice: true as const } : {}),
  });
  // Every input enters the history here, live and reconciled completions
  // alike, so here it draws from the admission budget and releases the holds
  // of the results that it delivers.
  effects.admit(typeof content === "string" ? content.length : textChars(content), input.backgroundNotificationIds?.flatMap(completionWorkIds));
  if (personTurn) effects.visibleReplyRequired("person");
  else if ((input.backgroundNotificationIds?.length ?? 0) > 0) effects.visibleReplyRequired("result");
  return "continue";
}

/** What a consumed Resume records. Only automatic crash recovery uses the unexpected-exit message. */
export function resumeMessage(recovery = false): string {
  return recovery ? CONTINUATION_MESSAGES.unexpected_exit : CONTINUATION_MESSAGES.resumed;
}

/** Start a resumed turn and record the continuation before its request. */
export async function consumeAgentLoopResumeInput(startLogicalTurn: boolean, effects: MessageInputEffects, recovery = false): Promise<"continue"> {
  if (startLogicalTurn) effects.logicalTurnStarted("user");
  await effects.pushUser(resumeMessage(recovery), false);
  effects.visibleReplyRequired("person");
  return "continue";
}

/** Whether a start with no request owed and no new message returns to a wait.
 *  A person can recall every queued message while the client opens. A wake
 *  on an answered chat then has nothing to send, just like a hold. */
export function waitsOnEmptyStart({ lifecycle, instruction, seed }: AgentLoopOptions, input: AgentLoopInput | null | undefined, mode: AgentLoopClosureMode): boolean {
  if (lifecycle?.restoredWait) return true;
  if (input) return (input.kind === "compact" || input.kind === "hold") && !!lifecycle?.maintenance;
  if (mode !== "park" || instruction !== null || seed.kind !== "resume") return false;
  const tail = trailingAlternatingMessage(seed.priorMessages);
  return tail?.kind === "assistant" && !tail.incomplete;
}
