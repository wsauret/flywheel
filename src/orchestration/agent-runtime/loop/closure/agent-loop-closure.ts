import type { AgentLoopOptions, AgentLoopTerminal } from "../../agent-loop-types.js";
import { agentTasksFromComposition } from "../../../module-contract/module-agent-tasks.js";
import type { openRequestPreparation } from "../turn/request-preparation.js";
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js";
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import { handoffNudge } from "../../../../workflows/shared/handoff-observer.js";
import { MESSAGE_SESSION_TOOL_NAME } from "../../../session/conversation/reply-wait-cells.js";

export type AgentLoopClosureMode = "handoff" | "park" | "oneshot";

export function resolveAgentLoopClosureMode(handoffRequired: boolean, completeOnIdle: boolean | undefined, canWaitForInput: boolean): AgentLoopClosureMode {
  if (handoffRequired) return "handoff";
  return completeOnIdle || !canWaitForInput ? "oneshot" : "park";
}

/** Decides the reminder for an agent that owes a handoff and ended a turn without one, with no input queued. It is
 *  reminded at every such end, unless work it owns still runs and the loop can wait for it. Undefined means park. */
export function missingHandoffReminder(mode: AgentLoopClosureMode, canWaitForInput: boolean, liveWork: boolean, tools: { has(name: string): boolean }): string | undefined {
  if (mode !== "handoff") return undefined;
  return liveWork && canWaitForInput ? undefined : handoffNudge(tools.has(MESSAGE_SESSION_TOOL_NAME));
}

/** The text of the latest assistant message: the result of a run that completes on idle, as `claude -p` returns
 *  its final message. Thinking and tool calls are not part of it. */
export function finalReplyText(messages: readonly ConversationMessage[]): string {
  const reply = messages.findLast((message) => message.kind === "assistant");
  if (reply?.kind !== "assistant") return "";
  if (typeof reply.content === "string") return reply.content;
  return reply.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n");
}

/** Awaited work owes a result notification; reply waits retain reply ownership. */
export function hasLiveBackgroundWork(tasks: BackgroundWorkRegistry | undefined): boolean {
  return (tasks?.awaitedTaskCount() ?? 0) > 0;
}

/** After managed work settles, a task can still owe an outcome. Keep its reminder in this turn, or
 *  record the remaining decision for the person when the same recovery has made no progress. */
export async function remindUnfinishedTasks(options: AgentLoopOptions, turn: Awaited<ReturnType<typeof openRequestPreparation>>) {
  const { sessionId, sessionEventReader, handoff, background } = options;
  if (handoff || !sessionId || !sessionEventReader || hasLiveBackgroundWork(background?.tasks)) return undefined;
  const tasks = agentTasksFromComposition(options.tools.current().moduleSnapshot);
  const reminder = await tasks?.completionReminder?.(sessionEventReader, sessionId, turn.messages, options.conversationId);
  if (reminder?.kind === "decision") await turn.pushMessage({ kind: "system", content: reminder.text });
  if (reminder?.kind === "retry") await turn.pushUser(reminder.text);
  return reminder;
}

/** A closed input source is an abort only when teardown requested it. */
export function inputClosedTerminal(aborted: boolean | undefined): AgentLoopTerminal {
  return aborted ? { kind: "aborted" } : { kind: "input_closed" };
}
