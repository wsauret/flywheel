import type { WorkCopy } from "../../tools/environment/execution-environment.js";
import { WorkNotLanded } from "../../handoff-failures.js";
import { landWork } from "../../tools/environment/work-landing.js";
import type { AgentLoopOptions, AgentLoopTerminal } from "../../agent-loop-types.js";
import { agentTasksFromComposition } from "../../../module-contract/module-agent-tasks.js";
import type { openRequestPreparation } from "../turn/preparation/request-preparation.js";
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js";
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import { handoffNudge } from "../../../../workflows/shared/handoff-observer.js";
import { MESSAGE_SESSION_TOOL_NAME } from "../../../session/conversation/reply-wait-cells.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { createRunEndProcessNotice } from "../nudges/run-end-process-notice.js";
import type { AgentLoopState } from "../agent-loop-state.js";

const log = Log.create({ service: "agent-loop" });

type TurnEndResult = "continue" | AgentLoopTerminal;

/** After a request settles, the run ends, waits, or continues under its input and work owners. */
export function createTurnEndResolution(input: {
  readonly options: AgentLoopOptions;
  readonly mode: AgentLoopClosureMode;
  readonly turn: () => Pick<AgentLoopState, "turn" | "wait" | "personWait">;
  readonly drain: () => Promise<"empty" | "continue">;
  readonly closeSpentWait: () => void;
  readonly openRuntimeWait: () => Promise<boolean>;
  readonly park: (work: boolean, signal: AbortSignal | undefined) => Promise<TurnEndResult>;
  readonly parkForPerson: (record?: "record") => Promise<TurnEndResult>;
  readonly admitPersistentProcess: () => boolean | Promise<boolean> | undefined;
  readonly messages: () => readonly ConversationMessage[];
  readonly tools: () => { has(name: string): boolean };
  readonly pushUser: (text: string) => void | Promise<void>;
}): (signal: AbortSignal | undefined) => Promise<TurnEndResult> {
  const { options, mode } = input;
  const noticeAtEnd = createRunEndProcessNotice();
  const canWait = () => options.inputSource?.prepareWaitForInput !== undefined;
  const liveWork = () => hasLiveBackgroundWork(options.background?.tasks);
  return async (waitSignal) => {
    const interruption = () => options.signal?.aborted ? { kind: "aborted" } as const : waitSignal?.aborted ? input.parkForPerson("record") : null;
    let interrupted = interruption();
    if (interrupted) return await interrupted;
    if (input.turn().personWait) return input.parkForPerson();
    const pending = await input.drain();
    interrupted = interruption();
    if (interrupted) return await interrupted;
    if (pending === "continue") return "continue";
    input.closeSpentWait();
    if (!input.turn().wait && liveWork() && canWait() && !await input.openRuntimeWait()) return "continue";
    if (mode === "oneshot") {
      if (liveWork() && canWait()) return input.park(true, waitSignal);
      // A task can settle between the first drain and the count.
      const finalPending = await input.drain();
      interrupted = interruption();
      if (interrupted) return await interrupted;
      if (finalPending === "continue") return "continue";
      const persistable = await Promise.resolve(input.admitPersistentProcess()).catch(() => false) === true;
      const notice = persistable ? noticeAtEnd(options.background?.tasks.processRecords() ?? [], options.providerSessionKey) : undefined;
      if (notice) { await input.pushUser(notice); return "continue"; }
      if (options.completeOnIdle?.seal?.(finalReplyText(input.messages())) === false) return input.park(false, waitSignal);
      return { kind: "completed" };
    }
    const reminder = missingHandoffReminder(mode, canWait(), liveWork(), input.tools());
    if (reminder) {
      log.warn("turn ended without a handoff; injecting a reminder instead of parking", { turnCount: input.turn().turn, providerSessionKey: options.providerSessionKey });
      await input.pushUser(reminder);
      return "continue";
    }
    return input.park(input.turn().wait !== undefined, waitSignal);
  };
}

export type AgentLoopClosureMode = "handoff" | "park" | "oneshot";

export function resolveAgentLoopClosureMode(handoffRequired: boolean, completeOnIdle: boolean | undefined, canWaitForInput: boolean): AgentLoopClosureMode {
  if (handoffRequired) return "handoff";
  return completeOnIdle || !canWaitForInput ? "oneshot" : "park";
}

/** Decides the reminder for an agent that owes a handoff and ended a turn without one, with no input queued. It is
 *  reminded at every such end, unless work it owns still runs and the loop can wait for it. Undefined means park. */
function missingHandoffReminder(mode: AgentLoopClosureMode, canWaitForInput: boolean, liveWork: boolean, tools: { has(name: string): boolean }): string | undefined {
  if (mode !== "handoff") return undefined;
  return liveWork && canWaitForInput ? undefined : handoffNudge(tools.has(MESSAGE_SESSION_TOOL_NAME));
}

/** The text of the latest assistant message: the result of a run that completes on idle, as `claude -p` returns
 *  its final message. Thinking and tool calls are not part of it. */
function finalReplyText(messages: readonly ConversationMessage[]): string {
  const reply = messages.findLast((message) => message.kind === "assistant");
  if (reply?.kind !== "assistant") return "";
  if (typeof reply.content === "string") return reply.content;
  return reply.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n");
}

/** Awaited work owes a result notification; reply waits retain reply ownership. */
export function hasLiveBackgroundWork(tasks: BackgroundWorkRegistry | undefined): boolean {
  return (tasks?.awaitedTaskCount() ?? 0) > 0;
}

/** Land the chat's changes before its turn ends. Return true if a reminder requires another request.
 * Throws WorkNotLanded if the changes must be kept for a later attempt. */
export async function landChatWork(copy: WorkCopy, sessionId: string, signal: AbortSignal, pushUser: (text: string) => void | Promise<void>): Promise<boolean> {
  const left = await copy.leftBehind(signal);
  if (left) { await pushUser(left); return true; }
  const result = await landWork(copy, "handoff", sessionId, signal);
  if (result.kind === "unlanded") throw new WorkNotLanded(result.work);
  if (result.kind === "landed") return false;
  await pushUser(result.text);
  return true;
}

/** After managed work settles, a task can still owe an outcome. Keep its reminder in this turn and report true. Only the
 *  run that owns the conversation owes it: a learning review and its audits run beside it, under the same session. */
export async function remindUnfinishedTasks(options: AgentLoopOptions, turn: Awaited<ReturnType<typeof openRequestPreparation>>): Promise<boolean> {
  const { sessionId, conversationId, sessionEventReader, handoff, background } = options;
  if (handoff || !sessionId || !conversationId || !sessionEventReader || hasLiveBackgroundWork(background?.tasks)) return false;
  const surface = options.tools.current();
  const tasks = agentTasksFromComposition(surface.moduleSnapshot);
  const reminder = await tasks?.completionReminder?.(sessionEventReader, sessionId, turn.messages, conversationId, surface.capabilities);
  if (reminder) await turn.pushUser(reminder);
  return reminder !== undefined;
}

/** A closed input source is an abort only when teardown requested it. */
export function inputClosedTerminal(aborted: boolean | undefined): AgentLoopTerminal {
  return aborted ? { kind: "aborted" } : { kind: "input_closed" };
}
