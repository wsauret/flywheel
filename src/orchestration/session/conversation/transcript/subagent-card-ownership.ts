import { canonicalize } from "../../../../infra/providers/canonical-name.js";
import type { AgentGroupBlock } from "../../../../infra/substrate/events/output-blocks.js";
import type { ToolHistorySummaries, ToolHistorySummary } from "../../../module-contract/module-seams.js";

/** A call that addresses a child session: the parent's dispatch, or its
 *  `process` control of the child. `target` is the session link of the child
 *  that a control names. */
export interface ChildCall {
  readonly kind: "dispatch" | "resume" | "interrupt" | "stop";
  readonly target?: string;
}

/** The child call that a tool call makes, if any. A dispatch and a resume
 *  own subagent cards; an interrupt and a stop settle with them. */
export function childCall(part: { readonly name: string; readonly input: { readonly [key: string]: unknown } }): ChildCall | undefined {
  const name = canonicalize(part.name);
  const input = part.input;
  if (name === "subagent") return { kind: "dispatch" };
  if (name !== "process" || typeof input.process_id !== "string") return undefined;
  const action = input.action;
  return action === "resume" || action === "interrupt" || action === "stop"
    ? { kind: action, target: `flywheel://session/${input.process_id}` }
    : undefined;
}

/** Whether a child call owns a subagent card: a dispatch, or a resume. */
export function ownsSubagentCard(call: ChildCall | undefined): boolean {
  return call !== undefined && call.kind !== "interrupt" && call.kind !== "stop";
}

export interface SubagentCardCall {
  readonly cardId: string;
  readonly toolUseId: string;
  readonly kind: unknown;
  readonly target?: string;
  readonly accepted: boolean;
}

export interface SubagentCardAssignment {
  readonly run: ToolHistorySummary;
  readonly ownsRun: boolean;
}

/** The calls of one transcript that can own subagent cards, as the
 *  assignment of one card reads them. */
export interface SubagentCardCalls {
  /** The cards of provider call `toolUseId`, which can repeat in a damaged
   *  branch. `known`, a card of that call, need not be read again. */
  cardsOf(toolUseId: string, known?: SubagentCardCall): readonly SubagentCardCall[];
  /** The calls whose input names the session that `linkUri` links. */
  targeting(linkUri: string): readonly SubagentCardCall[];
}

/** A retained row reads the same assignment as a live one. Without a run's
 * attempt records, the transcript itself names the last accepted call. */
export function assignSubagentCard(call: SubagentCardCall, calls: SubagentCardCalls, summaries: ToolHistorySummaries): SubagentCardAssignment | undefined {
  const run = summaries.get(call.toolUseId) ?? (call.target && call.kind === "resume" ? summaries.linking(call.target).first : undefined);
  if (!run) return undefined;
  if (run.attempts) return subagentCardAssignment(run, call.toolUseId);
  // Transcripts without recorded attempts have only the accepted calls of
  // this branch. Repeated provider ids in damaged history keep one owner.
  if (call.kind === "resume" && !call.accepted) return undefined;
  const latest = run.linkUri && calls.targeting(run.linkUri).findLast(candidate => candidate.accepted);
  const owner = latest || calls.cardsOf(run.toolUseId, call).at(-1);
  return { run, ownsRun: owner?.cardId === call.cardId };
}

/** Accepted parent calls are recorded on the attempts, including a continuation
 * of the same run. The row before a new attempt keeps its own figures. Only
 * the last row follows later attempts started by a person. */
export function subagentCardAssignment(run: ToolHistorySummary, callId: string): SubagentCardAssignment | undefined {
  const attempts = run.attempts;
  if (!attempts) return callId === run.toolUseId ? { run, ownsRun: true } : undefined;
  // A child publishes its newest row on each step. Read it directly.
  if (attempts.at(-1)?.resumes.at(-1)?.toolUseId === callId) return { run, ownsRun: true };
  let current = run.toolUseId;
  for (const [index, attempt] of attempts.entries()) {
    for (const resume of attempt.resumes) {
      if (current === callId) {
        const previous = resume.sameRun ? attempt : attempts[index - 1];
        return { run: (previous ?? attempt).summary, ownsRun: false };
      }
      current = resume.toolUseId;
    }
  }
  return current === callId ? { run, ownsRun: true } : undefined;
}

/** A superseded card shows why it stopped, not the result of the later row. */
export function ownSubagentCard(card: AgentGroupBlock, assignment: SubagentCardAssignment | undefined): AgentGroupBlock {
  if (!assignment || assignment.ownsRun) return card;
  const { summary: _summary, ...held } = card;
  if (held.status === "error") {
    const { failure: _failure, ...rest } = held;
    return { ...rest, status: "interrupted", interruption: "resumed" };
  }
  if (held.status === "paused") {
    const { pausedBy: _pausedBy, ...rest } = held;
    return { ...rest, status: "interrupted", interruption: "resumed" };
  }
  return { ...held, status: "interrupted", interruption: "resumed" };
}
