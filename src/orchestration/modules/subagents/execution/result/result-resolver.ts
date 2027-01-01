/**
 * Resolves a subagent's terminal outcome into the status and content the
 * parent agent reads, with recent tool outcomes when the run left no result.
 *
 * The dispatcher hands off everything captured during the run (turnLog,
 * textState, stats, budget) and the resolver decides the status and the
 * content source of every path. Every content it produces passes through
 * `result-budget.ts`, the one module that bounds a subagent result.
 */

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { FAILED_ATTEMPT_TEXT } from "../../../../../infra/substrate/output/output-formatter.js";
import { unlandedText, type UnlandedWork } from "../../../../../infra/substrate/file-mutations/unlanded-work.js";
import { formatAgentFailure } from "../../../../agent-runtime/runner/failure-message.js";
import { failureTerminal, type AgentFailureReason, type AgentRunResult } from "../../../../agent-runtime/types.js";
import type { BackgroundWorkResult, EndedWorkResult } from "../../../../session/control/background-work/background-work-types.js";
import type { SubagentStats, SubagentTextState } from "./stream-filter.js";
import type { SubagentTurnLog } from "./work-log.js";
import type { TurnBudget } from "../../../../../infra/definitions/turn-budget.js";
import { boundHandoff, boundText, type ResultBudget } from "./result-budget.js";
import type { RunEnd } from "./run-end.js";
import { describeOutputIssues } from "../../../../../workflows/output-contract/accept.js";
import type { DeliveredHandoff } from "../../../../agent-runtime/tools/sessions/handoff-tool-schema.js";
import { AGENT_CANCEL_FINAL_TEXT, PERSON_CANCEL_FINAL_TEXT } from "../../../../agent-runtime/tools/sessions/process.js";

interface CapturedHandoff {
  [key: string]: unknown;
}

const log = Log.create({ service: "subagent-result-resolver" });

export interface SubagentResultContext {
  agentType: string;
  childRunId: string;
  childSessionId: string;
  toolUseId: string | undefined;
  descriptionText: string;
  maxTurns: TurnBudget;
  /** Child model identity, used to attribute a degraded-provider failure to
   *  the model the child was dispatched on. */
  model?: string;
  /** How the run ended, which its owner decided once. */
  end: RunEnd;
  textState: SubagentTextState;
  modelRequestId: string | undefined;
  /** Tool-use id the dispatching runner nests under; echoed on the child's
   *  terminal result fact so it matches the input fact's identity. */
  parentToolUseId: string | undefined;
  stats: SubagentStats;
  turnLog: SubagentTurnLog;
  /** The bound of the parent-facing content, sized when the run settles. */
  budget: ResultBudget;
}

export async function resolveSubagentResult(
  result: AgentRunResult,
  ctx: SubagentResultContext,
): Promise<EndedWorkResult> {
  const { agentType, descriptionText, textState, stats } = ctx;
  const durationMs = result.durationMs;
  const usage = usageFromStats(stats, durationMs);
  const label = subagentLabel(agentType, descriptionText);

  const budgetExhausted = result.terminal.kind === "budget_exhausted";
  // A handoff decides the result over an abort that landed before the loop
  // saw it written. A handoff stands only when the loop then returns
  // completed, its budget's end, or an abort; any other failure fails the
  // run first, so its end is no longer `handed_off` here.
  if (ctx.end.kind === "handed_off") return await handoffSubagentResult(ctx, usage, budgetExhausted, ctx.end.payload);

  const failure = subagentFailure(result);
  if (failure) {
    // A Stop is terminal: the parent's call fails with who stopped it, not
    // with a runner failure to diagnose. The loop's return decides the end
    // too, so a later Stop leaves the loop's own failure.
    if (failure.kind === "aborted" && ctx.end.kind === "stopped") {
      return ctx.end.by === "agent"
        ? cancelledSubagentResult(ctx, usage, label)
        : { status: "stopped", content: stoppedSubagentContent(agentType, descriptionText), usage };
    }
    return await failedSubagentResult(result, failure, ctx, usage, label);
  }

  const resultText = textState.finalAssistantText;
  if (resultText) {
    return await textSubagentResult(ctx, usage, budgetExhausted, resultText);
  }

  if (budgetExhausted) {
    return await budgetExhaustedSubagentResult(ctx, usage, label);
  }

  return await emptySubagentResult(ctx, usage, label);
}

function cancelledSubagentResult(
  _ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  label: string,
): EndedWorkResult {
  return { status: "cancelled", content: `${label} ${CANCELLED_TEXT}`, usage };
}

const CANCELLED_TEXT = `was canceled by the requesting agent. ${AGENT_CANCEL_FINAL_TEXT}`;


/** The parent-facing result of its own Stop, whether it cut a live run or
 *  ended a run that waited. */
export function cancelledSubagentContent(agentType: string, descriptionText: string): string {
  return `${subagentLabel(agentType, descriptionText)} ${CANCELLED_TEXT}`;
}

/** Subagents have no park loop, so `interrupted` and `input_closed` are run
 *  kill signals here, folded into the aborted failure the parent reports. */
function subagentFailure(result: AgentRunResult): AgentFailureReason | null {
  if (result.terminal.kind === "interrupted" || result.terminal.kind === "input_closed") return { kind: "aborted" };
  return failureTerminal(result.terminal);
}

async function failedSubagentResult(
  result: AgentRunResult,
  failure: AgentFailureReason,
  ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  label: string,
): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId } = ctx;
  const failureDetail = formatAgentFailure(failure);
  const interrupted = failure.kind === "aborted";
  // An abort is an outcome, not a fault. The stall watchdog, the one abort
  // that is not owner-initiated, warns at its own decision point.
  if (interrupted) {
    log.info("subagent runner aborted", { agentType, toolUseId, childSessionId, runEnd: ctx.end.kind, durationMs: result.durationMs });
  } else {
    log.error("subagent runner failed", {
      agentType, toolUseId, childSessionId,
      failureKind: failure.kind, failureDetail, durationMs: result.durationMs,
    });
  }
  const detailSentence = failureDetail.endsWith(".") ? failureDetail : `${failureDetail}.`;
  const baseMessage = interrupted
    ? `${label} was interrupted: ${detailSentence} The runner exited before producing a result. ${FAILED_ATTEMPT_TEXT}`
    : `${label} failed: ${detailSentence} ${FAILED_ATTEMPT_TEXT}`;
  const content = await boundText(interrupted ? baseMessage : ctx.turnLog.appendTo(baseMessage), ctx.budget);
  return { status: "failed", content, usage, ...(!interrupted && failure.kind !== "local_persistence_error" ? { modelFailure: true as const } : {}) };
}

async function handoffSubagentResult(
  ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  budgetExhausted: boolean,
  handoff: CapturedHandoff,
): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId } = ctx;
  const content = await boundHandoff(handoff, ctx.budget);
  const status = budgetExhausted ? "partial" : "completed";
  // The one completion record of a dispatch. The handoff itself is in the
  // child session and the parent's durable tool result.
  log.info("subagent completed with handoff", {
    agentType, toolUseId, childSessionId, status,
    durationMs: usage.durationMs, handoffBytes: Buffer.byteLength(content), budgetExhausted,
  });
  return { status, content, usage };
}

async function textSubagentResult(
  ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  budgetExhausted: boolean,
  resultText: string,
): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId } = ctx;
  // A genuine provider/API failure surfaces as a typed `result.failure` and is
  // handled above. Reaching here means the run succeeded structurally, so the
  // status derives from that typed outcome - never from scanning the assistant's
  // prose, which false-flags legitimate text (e.g. "fixed the 404 handler").
  // A run cut by its turn budget is `partial`: the status says so, and the
  // content stays the model's own text.
  const status = budgetExhausted ? "partial" : "completed";
  log.info("subagent completed with text", {
    agentType, toolUseId, childSessionId, status,
    durationMs: usage.durationMs, textBytes: Buffer.byteLength(resultText), budgetExhausted,
  });
  // Text is not an accepted handoff, even if it looks exactly like a publication receipt.
  const text = agentType === "ship" ? `No publication check: Ship ended without a handoff.\n${resultText}` : resultText;
  return { status, content: await boundText(text, ctx.budget), usage };
}

async function budgetExhaustedSubagentResult(
  ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  label: string,
): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId, maxTurns } = ctx;
  // The run did not break: its turn budget cut it, so its work so far is a
  // partial result (PI-AGENT-019). The partial status handling gives the
  // parent its choices, so the content carries no retry advice.
  log.info("subagent reached budget without result", {
    agentType, toolUseId, childSessionId, maxTurns, durationMs: usage.durationMs,
  });
  const baseMessage = `${label} reached its turn budget (${maxTurns} LLM calls) before it wrote a result.`;
  return { status: "partial", content: await boundText(ctx.turnLog.appendTo(baseMessage), ctx.budget), usage };
}

async function emptySubagentResult(
  ctx: SubagentResultContext,
  usage: NonNullable<BackgroundWorkResult["usage"]>,
  label: string,
): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId, stats } = ctx;
  log.warn("subagent produced no output", {
    agentType, toolUseId, childSessionId, durationMs: usage.durationMs,
    costUsd: stats.totalCostUsd,
    inputTokens: stats.totalInputTokens,
    outputTokens: stats.totalOutputTokens,
  });
  const baseMessage = `${label} ended without producing text output or a handoff. The attempt failed; if its work is still needed, resume the child or do the work directly.`;
  return { status: "failed", content: await boundText(ctx.turnLog.appendTo(baseMessage), ctx.budget), usage };
}

/** The parent-facing result of a run whose handoff correction ran out after
 *  it handed off at least once: its last refused handoff, led by a note that
 *  lists the problems that remain. The work is finished, so the run
 *  completes; a formatting error never throws it away (PI-AGENT-129). */
export async function deliveredHandoffResult(delivered: DeliveredHandoff, ctx: SubagentResultContext): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId, stats } = ctx;
  log.info("subagent handoff delivered after its correction ran out", { agentType, toolUseId, childSessionId, issues: delivered.issues.length });
  const note = `This handoff did not pass its contract after the subagent's last correction, so it is delivered as the subagent last sent it. Problems that remain:\n${describeOutputIssues(delivered.issues).map((issue) => `- ${issue}`).join("\n")}`;
  return { status: "completed", content: `${note}\n\n${await boundHandoff(delivered.payload, ctx.budget)}`, usage: usageFromStats(stats, 0) };
}

/** The parent-facing result of a runner that rejected, or of a settlement
 *  that itself threw: the parent still needs a terminal answer. */
export async function failedRunResult(err: unknown, phase: "run" | "settlement", ctx: SubagentResultContext): Promise<EndedWorkResult> {
  const { agentType, toolUseId, childSessionId, descriptionText, stats } = ctx;
  log.error(phase === "run" ? "subagent promise rejected" : "subagent settlement failed", { agentType, toolUseId, childSessionId, error: errorMessage(err) });
  const label = subagentLabel(agentType, descriptionText);
  const baseMessage = phase === "run"
    ? `${label} failed mid-run: ${errorMessage(err)}. The subagent did not produce a final result. ${FAILED_ATTEMPT_TEXT}`
    : `${label} ended, but its result could not be settled: ${errorMessage(err)}. ${FAILED_ATTEMPT_TEXT}`;
  return { status: "failed", content: await boundText(ctx.turnLog.appendTo(baseMessage), ctx.budget), usage: usageFromStats(stats, 0) };
}

/** The parent-facing result of a run whose file changes did not land. It failed, whatever its agent reported, unless a
 *  Cancel had made it final (ARCH-SESSIONS-059). */
export async function unlandedRunResult(result: EndedWorkResult, unlanded: UnlandedWork, ctx: SubagentResultContext): Promise<EndedWorkResult> {
  const lost = unlandedText(unlanded);
  if (result.status === "cancelled" || result.status === "stopped") return { ...result, unlanded, content: `${result.content} ${lost}` };
  const lead = `${subagentLabel(ctx.agentType, ctx.descriptionText)} failed, because its work is not in the project. ${lost} ${FAILED_ATTEMPT_TEXT}`;
  return { status: "failed", unlanded, content: await boundText(`${lead}\n\nWhat the run reported:\n${result.content}`, ctx.budget), usage: result.usage };
}

function subagentLabel(agentType: string, descriptionText: string): string {
  return `Subagent '${agentType}' (${descriptionText})`;
}

/** The parent-facing result of a person's Cancel, whether it cut a live run or
 *  ended one that an interrupt or an unexpected exit left waiting. */
export function stoppedSubagentContent(agentType: string, descriptionText: string): string {
  return `${subagentLabel(agentType, descriptionText)} was canceled by the person. ${PERSON_CANCEL_FINAL_TEXT}`;
}

export function usageFromStats(stats: SubagentStats, durationMs: number): NonNullable<BackgroundWorkResult["usage"]> {
  return {
    totalTokens: stats.totalInputTokens + stats.totalOutputTokens,
    inputTokens: stats.totalInputTokens,
    outputTokens: stats.totalOutputTokens,
    cacheReadTokens: stats.totalCacheReadTokens,
    cacheCreateTokens: stats.totalCacheCreateTokens,
    reasoningTokens: stats.totalReasoningTokens,
    totalCostUsd: stats.totalCostUsd,
    toolUses: stats.toolUseCount,
    durationMs,
  };
}
