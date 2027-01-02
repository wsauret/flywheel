/**
 * Bounded handoff correction loop. Handoff failures come back to the model as
 * correction tool_results (collapsed-payload coaching, schema issues,
 * mechanical validation), but workflow workers run without a maxLLMCalls cap,
 * so a model that cannot produce a valid handoff would otherwise retry
 * forever. After admission, every response without a valid handoff consumes a
 * correction attempt. At MAX_CONSECUTIVE_FAILURES the tracker throws
 * HandoffCorrectionExhausted: the agent broke its handoff contract. It is
 * deliberately outside AgentRuntimeError, so the run rejects with it instead
 * of mapping it to a provider failure, and the workflow host reports it as an
 * invalid handoff for the attempt.
 *
 * Before admission, stream-start refusals are wait states and do not count.
 * Interrupted handoffs neither count nor reset.
 *
 * An agent that works in a copy of its work tree closes later than its handoff
 * is admitted: the admission only holds new background work and the other calls
 * of the response, and the agent closes when its changes landed. Its input
 * waits meanwhile, because the loop reads none while the handoff call runs. A
 * landing that is refused opens the agent again, also when an earlier landing
 * closed it (ARCH-SESSIONS-024). It is no broken contract, so it does not
 * count. Work that cannot land ends the run with WorkNotLanded.
 */

import type { ToolResultEntry } from "../turn/agent-state.js";
import type { TurnOutcome } from "../turn/assistant-turn-result.js";
import { HandoffCorrectionExhausted, WorkNotLanded } from "../../handoff-failures.js";
import { unlandedText, type UnlandedWork } from "../../../../infra/substrate/file-mutations/unlanded-work.js";
import type { WorkCopy } from "../../tools/environment/execution-environment.js";
import { landWork } from "../../tools/environment/work-landing.js";
import type { ToolCall } from "../../llm/types.js";
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import type { HandoffBlock } from "../../../session/control/background-work/background-work-readiness.js";
import type { ToolResult } from "../../tools/types.js";
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js";

const MAX_CONSECUTIVE_FAILURES = 3;

const ERROR_EXCERPT_MAX = 400;

/** What an agent that started its handoff is told about every other call and
 *  every response without a handoff: only a corrected handoff can follow. */
export const HANDOFF_OWED_NOTICE = "The session ended when handoff started. Only a corrected handoff in the next response can run.";

/** What an agent whose handoff lands its changes is told about every other call of the same response. */
const LANDING_NOTICE = "This call did not run, because the handoff of the same response came first.";

interface HandoffTracker {
  readonly isHandingOff: boolean;
  /** One stream's decisions survive argument assembly and execution unchanged. Without `admits` no handoff of the
   *  stream is decided here, because another policy refuses every one. */
  request(admits?: boolean): {
    start(call: Pick<ToolCall, "id" | "modelRequestId">): void;
    refuse(call: ToolCall): ToolResult | undefined;
    /** Lands the agent's changes for the admitted handoff of this stream, before its output is checked. Undefined closes
     *  the agent, and a result is the refusal of the handoff. Rejects when `signal` aborts, with the agent open. Absent
     *  for an agent with no work copy of its own. */
    readonly land?: (signal?: AbortSignal) => Promise<ToolResult | undefined>;
  };
  /** Records a settled response, including responses without tool calls.
   * Returns true for a successful handoff write. Throws HandoffCorrectionExhausted
   * when failed handoffs or admitted responses without a handoff exhaust the bound.
   * Only a response the provider served (`outcome` `ok`) counts toward the bound:
   * a failed request is a provider fault, not a broken handoff contract.
   * Throws WorkNotLanded when the handoff's work cannot land. */
  recordBatch(
    toolCalls: ReadonlyArray<ToolCall>,
    toolResults: ReadonlyArray<ToolResultEntry>,
    outcome: TurnOutcome["kind"],
  ): boolean;
}

export function createHandoffTracker(options?: {
  background?: Pick<BackgroundWorkRegistry, "assertHandoffReady" | "stopAdmission">;
  /** A reminder that refuses this handoff, such as the cleanup reminder, which does not name a worktree or a scratch entry again for the same reason; undefined admits it. */
  reminder?(): string | undefined;
  /** The agent closed for input: its handoff was admitted and nothing is left to land. */
  onStarted?(): void;
  /** The work copy that the agent's own launch opened, whose changes its handoff lands. */
  landing?: {
    readonly copy: WorkCopy;
    readonly sessionId: string;
    /** A conflict refused the landing of the handoff, so the agent works on. `reopened` when an earlier landing closed it.
     *  A reminder of what the landing would leave behind is no conflict: nothing bounds how often one comes. */
    onRefused(reopened: boolean): void;
  };
}): HandoffTracker {
  let consecutiveFailures = 0;
  // Null admits a call. Input closure derives from these decisions and the pending landing, not another terminal flag.
  const requests: Map<string, ToolResult | null>[] = [];
  // From the admission of a handoff until its changes landed.
  let landingPending = false;
  // Holds background admission from there on, so that a refused landing can open it again.
  let admissionHold: AbortController | undefined;
  let unlanded: UnlandedWork | undefined;
  const isAdmitted = (): boolean => requests.some((calls) => [...calls.values()].includes(null));
  const isHandingOff = (): boolean => !landingPending && isAdmitted();
  const ended = (): ToolResult => ({ content: HANDOFF_OWED_NOTICE, outcome: "blocked" });
  const reopen = (): void => {
    requests.length = 0;
    landingPending = false;
    admissionHold?.abort();
  };
  const landing = options?.landing;
  /** Why the handoff goes back to the agent, which is open again unless its work cannot land, or undefined when its
   *  changes landed. `closed` when an earlier landing closed the agent. */
  const refusalOf = async ({ copy, sessionId, onRefused }: NonNullable<typeof landing>, closed: boolean, signal: AbortSignal | undefined): Promise<ToolResult | undefined> => {
    // A closed agent had its answer to this already and can change nothing.
    const left = closed ? undefined : await copy.leftBehind(signal);
    if (left !== undefined) {
      reopen();
      return { content: blockedByReminder(left), outcome: "blocked" };
    }
    const landed = await landWork(copy, "handoff", sessionId, signal);
    if (landed.kind === "refused") {
      reopen();
      onRefused(closed);
      return { content: `handoff refused: your changes conflict with newer changes in your directory.\n${landed.text}\nYour other tools work again. Resolve this, then call handoff again.`, outcome: "blocked" };
    }
    if (landed.kind === "landed") return undefined;
    unlanded = landed.work;
    return { content: unlandedText(landed.work), outcome: "error" };
  };

  return {
    get isHandingOff() { return isHandingOff(); },
    request(admits = true) {
      // The stream of the last handoff ended before the call ran, so its landing never started.
      if (landingPending) reopen();
      const calls = new Map<string, ToolResult | null>();
      // A reminder does not name what it named again, so it refuses every handoff of
      // the request it reached: the model must read it before a handoff runs.
      let reminded: ToolResult | undefined;
      const key = (call: Pick<ToolCall, "id" | "modelRequestId">) => JSON.stringify([call.modelRequestId, call.id]);
      const start = (call: Pick<ToolCall, "id" | "modelRequestId">): void => {
        const id = key(call);
        if (!admits || calls.has(id)) return;
        if (calls.size === 0) requests.push(calls);
        if ([...calls.values()].includes(null)) { calls.set(id, ended()); return; }
        if (reminded) { calls.set(id, reminded); return; }
        const alreadyAdmitted = isAdmitted();
        const block = alreadyAdmitted ? null : options?.background?.assertHandoffReady();
        const reminder = alreadyAdmitted || block ? undefined : options?.reminder?.();
        if (reminder) reminded = { content: blockedByReminder(reminder), outcome: "blocked" };
        calls.set(id, block ? { content: blockedHandoffMessage(block), outcome: "blocked" } : reminded ?? null);
        if (block || reminder || alreadyAdmitted) return;
        if (landing) {
          landingPending = true;
          admissionHold = new AbortController();
          options?.background?.stopAdmission(admissionHold.signal);
          return;
        }
        options?.background?.stopAdmission();
        options?.onStarted?.();
      };
      const land = async (work: NonNullable<typeof landing>, signal: AbortSignal | undefined): Promise<ToolResult | undefined> => {
        const closed = isHandingOff();
        let refusal: ToolResult | undefined;
        try {
          refusal = await refusalOf(work, closed, signal);
        } catch (error) {
          if (!closed) reopen();
          throw error;
        }
        if (refusal === undefined) {
          landingPending = false;
          if (!closed) options?.onStarted?.();
        }
        return refusal;
      };
      return {
        start,
        refuse(call) {
          if (call.name !== "handoff") return isHandingOff() ? ended() : landingPending ? { content: LANDING_NOTICE, outcome: "blocked" } : undefined;
          start(call);
          return calls.get(key(call)) ?? undefined;
        },
        ...(landing ? { land: (signal) => land(landing, signal) } : {}),
      };
    },
    recordBatch(toolCalls, toolResults, outcome) {
      if (unlanded) throw new WorkNotLanded(unlanded);
      const handoffIds = new Set(toolCalls.filter((tc) => tc.name === "handoff").map((tc) => tc.id));
      const results = toolResults.filter((r) => handoffIds.has(r.toolUseId));
      if (results.some((r) => r.outcome === "ok")) {
        consecutiveFailures = 0;
        return true;
      }
      if (outcome !== "ok") return false;
      const failed = results.find((r) => r.outcome === "error");
      if (!failed && (!isHandingOff() || results.some((r) => r.outcome === "interrupted"))) return false;
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw new HandoffCorrectionExhausted({
          message: `handoff failed ${consecutiveFailures} consecutive attempts; last error: ${failed ? errorExcerpt(failed.content) : "no valid handoff was recorded"}`,
        });
      }
      return false;
    },
  };
}

const blockedByReminder = (reminder: string): string => `handoff blocked.\n${reminder}\nThen call handoff again.`;

function blockedHandoffMessage(block: HandoffBlock): string {
  const lines = ["handoff blocked: owned background work is still running or its result has not reached this conversation."];
  if (block.pending > 0) lines.push(`Results still owed: ${block.pendingDescriptions.join("; ")}. Wait for their delivery before handoff.`);
  if (block.active > 0) lines.push(`Still running: ${block.activeDescriptions.join("; ")}. Wait for each child whose result you need. Cancel a child with process action stop only when you no longer need its work, because a canceled child is final. Wait for a command that ends on its own; stop one that does not.`);
  lines.push("Then call handoff again.");
  return lines.join("\n");
}

function errorExcerpt(parts: ReadonlyArray<LlmToolOutputPart>): string {
  const text = parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join(" ")
    .trim();
  if (text.length === 0) return "(no error detail)";
  return text.length > ERROR_EXCERPT_MAX ? `${text.slice(0, ERROR_EXCERPT_MAX)}…` : text;
}
