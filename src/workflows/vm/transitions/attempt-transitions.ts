import { continuationAttempt, reopenedConversation } from "./attempt-continuation.js";
import { normalizedSignal } from "../graph/loop-signal.js";
import type { AttemptExecutionInput } from "../control/commands.js";
import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js";
import type { VmLifecycle } from "../control/control-types.js";
import { CURRENT_PROPOSAL_ENCODING, type WorkflowProposalEvent, type WorkflowProposalEncoding } from "../../control-facts/events.js";
import { admitsAnotherAttempt, readyAttempt, refreshFrontier } from "../graph/frontier.js";
import { attemptIdOf, type Attempt } from "../../control-facts/graph-types.js";
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js";
import { replaceNode, withAttemptOrderedAccounting, withNodeState } from "../graph/graph-changes.js";
import { attemptScope, attemptVote, decideConditions, expandReadyList, needsFailedWork, openReadyContainers, settleContainers } from "./list-transitions.js";
import { applyReassessment } from "./reassessment.js";
import { queuedAttempts } from "../graph/structural-admission.js";
import type { WorkflowControlFactDraft } from "../../control-facts/family.js";
import { buildAttemptFailedFact, buildAttemptResumeCapExceededFact, buildAttemptResumeRecoveredFact, buildAttemptRetryInsertedFact, buildAttemptStartedFact, buildAttemptSucceededFact, buildWorkflowCompletedFact, buildWorkflowFailedFact, buildWorkflowReassessedFact } from "./fact-drafts.js";

const RESUME_REVERT_CAP = 3;

export interface ProposedTransition {
  readonly committed: CommittedWorkflowControl;
  readonly nextLifecycle: VmLifecycle;
  readonly facts: readonly WorkflowControlFactDraft[];
  readonly eventKey: string;
}

interface PreparedExecution {
  readonly control: CommittedWorkflowControl;
  readonly facts: readonly WorkflowControlFactDraft[];
}

export function lifecycleFor(control: CommittedWorkflowControl): VmLifecycle {
  switch (control.status) {
    case "ready": return "ready";
    case "executing": return "executing";
    case "paused": return "paused";
    case "completed": return "completed";
    case "failed": return "failed";
  }
}

function replaceAttempt(
  control: CommittedWorkflowControl,
  attemptId: string,
  update: (attempt: Attempt) => Attempt,
): CommittedWorkflowControl {
  const found = control.attempts.some((attempt) => attempt.id === attemptId);
  if (!found) throw new Error(`Workflow invariant rejected unknown attempt "${attemptId}"`);
  return {
    ...control,
    attempts: control.attempts.map((attempt) => attempt.id === attemptId ? update(attempt) : attempt),
  };
}

function nextAttemptSequence(control: CommittedWorkflowControl, logicalNodeId: string): number {
  return control.attempts.reduce(
    (maximum, attempt) => attempt.logicalNodeId === logicalNodeId ? Math.max(maximum, attempt.sequence) : maximum,
    0,
  ) + 1;
}

function insertAttemptsAfter(
  control: CommittedWorkflowControl,
  anchorAttemptId: string,
  attempts: readonly Attempt[],
): CommittedWorkflowControl {
  const index = control.attempts.findIndex(({ id }) => id === anchorAttemptId);
  if (index < 0) throw new Error(`Workflow invariant rejected missing insertion anchor "${anchorAttemptId}"`);
  return withAttemptOrderedAccounting({
    ...control,
    attempts: [
      ...control.attempts.slice(0, index + 1),
      ...attempts,
      ...control.attempts.slice(index + 1),
    ],
    guardrails: {
      ...control.guardrails,
      attemptMutationsUsed: [
        ...control.guardrails.attemptMutationsUsed,
        ...attempts.map(({ id: attemptId }) => ({ attemptId, used: 0 })),
      ],
    },
  });
}

/** The input of one started attempt. */
export function executionInput(attempt: Attempt, control: CommittedWorkflowControl): AttemptExecutionInput {
  if (!control.graph.nodes.some(({ id }) => id === attempt.logicalNodeId)) {
    throw new Error(`Workflow invariant rejected missing logical node "${attempt.logicalNodeId}"`);
  }
  const vote = attemptVote(control, attempt);
  return {
    attemptId: attempt.id,
    logicalNodeId: attempt.logicalNodeId,
    definitionId: attempt.definitionId,
    workflowDefinitionId: attempt.workflowDefinitionId,
    conversationId: attempt.conversationId ?? reopenedConversation(attempt),
    iteration: attempt.iteration,
    provenance: attempt.provenance,
    priorRetryFeedback: attempt.priorRetryFeedback,
    item: attempt.item,
    ...(vote === undefined ? {} : { vote }),
    ...(attempt.turnBudget === undefined ? {} : { turnBudget: attempt.turnBudget }),
    scope: attemptScope(control, attempt),
  };
}

/** Advance deterministic control until a round changes nothing: decide the
 *  `if` of ready nodes, open ready containers, expand a ready list, settle
 *  finished containers, and derive the frontier again. Then report the
 *  workflow outcome once nothing more can run: the run fails only when a
 *  failure left it without work that it needs (`needsFailedWork`). A refused
 *  expansion ends the preparation with the failed workflow it records. */
export function prepareExecution(input: CommittedWorkflowControl, encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING): PreparedExecution {
  let control = refreshFrontier(input);
  const facts: WorkflowControlFactDraft[] = [];
  // Each pass returns its input unchanged when it has nothing to do, so an
  // unchanged control ends the rounds.
  for (;;) {
    const opened = openReadyContainers(decideConditions(control));
    facts.push(...opened.facts);
    if (opened.rejected) return { control: opened.control, facts };
    const list = expandReadyList(opened.control);
    facts.push(...list.facts);
    if (list.rejected) return { control: list.control, facts };
    const settled = settleContainers(list.control);
    facts.push(...settled.facts);
    if (settled.control === control) break;
    control = refreshFrontier(settled.control);
  }
  if (control.attempts.some(({ state }) => state._tag === "running")) {
    return { control: { ...control, status: "executing" }, facts };
  }
  if (readyAttempt(control)) return { control: { ...control, status: "ready" }, facts };
  const failed = needsFailedWork(control.graph.nodes, encoding);
  return {
    control: { ...control, status: failed ? "failed" : "completed" },
    facts: [...facts, failed ? buildWorkflowFailedFact() : buildWorkflowCompletedFact()],
  };
}

/** Start one ready attempt beside the attempts that run already. It refuses
 *  an attempt that is not ready, an attempt whose node runs another attempt,
 *  and a start past the author's `max_parallel`. */
/** Starts the ready attempt `attemptId` in `conversationId`. The attempt
 *  keeps its own turn budget, such as one that a Resume gave it, and
 *  otherwise records `turnBudget`, the effective budget that its start
 *  resolved (ARCH-RUNTIME-003). */
export function startExecution(
  input: CommittedWorkflowControl,
  attemptId: string,
  conversationId: string,
  encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING,
  turnBudget?: TurnBudget,
): PreparedExecution {
  const prepared = prepareExecution(input, encoding);
  if (!admitsAnotherAttempt(prepared.control)) {
    throw new Error(`Workflow invariant rejected attempt start "${attemptId}": max parallel (${prepared.control.guardrails.maxParallel}) attempts run`);
  }
  const selected = readyAttempt(prepared.control, attemptId);
  if (!selected) throw new Error(`Workflow invariant rejected attempt start "${attemptId}": attempt is not ready`);
  const budget = selected.turnBudget ?? turnBudget;
  let control = replaceAttempt(prepared.control, selected.id, (attempt) => ({ ...attempt, state: { _tag: "running" }, conversationId, ...(budget === undefined ? {} : { turnBudget: budget }) }));
  control = replaceNode(control, selected.logicalNodeId, (node) => withNodeState(node, { _tag: "running" }));
  return { control: { ...control, status: "executing" }, facts: [...prepared.facts, buildAttemptStartedFact(selected.id)] };
}

/** The input of the next attempt that admission may start now, or null
 *  when every ready attempt waits on another or the author's `max_parallel`
 *  admits no more. `startedAgentsOnly` passes over every agent that never
 *  ran. */
export function admissibleExecutionInput(control: CommittedWorkflowControl, startedAgentsOnly = false): AttemptExecutionInput | null {
  const attempt = admitsAnotherAttempt(control) ? readyAttempt(control, undefined, startedAgentsOnly) : undefined;
  return attempt ? executionInput(attempt, control) : null;
}

export function completeAttempt(control: CommittedWorkflowControl, event: Extract<WorkflowProposalEvent, { type: "ATTEMPT_SUCCEEDED" }>, encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING): ProposedTransition {
  const current = control.attempts.find(({ id }) => id === event.outcome.attemptId);
  if (!current || current.state._tag !== "running") {
    throw new Error(`Workflow invariant rejected completion for non-running attempt "${event.outcome.attemptId}"`);
  }
  let proposed = replaceAttempt(control, current.id, (attempt) => ({
    ...attempt,
    state: { _tag: "completed" },
    conversationId: event.outcome.conversationId,
    handoff: event.outcome.handoff,
    ...(event.outcome.issues === undefined ? {} : { handoffIssues: event.outcome.issues }),
  }));
  const node = proposed.graph.nodes.find(({ id }) => id === current.logicalNodeId);
  if (!node) throw new Error(`Workflow invariant rejected missing logical node "${current.logicalNodeId}"`);
  const reassessment = event.outcome.reassessment
    ? applyReassessment(proposed, event.outcome.reassessment, current)
    : null;
  if (reassessment) proposed = reassessment.control;
  proposed = replaceNode(proposed, node.id, (settled) => withNodeState(settled, { _tag: "completed" }));
  proposed = refreshFrontier(proposed);
  const prepared = prepareExecution(proposed, encoding);
  return {
    committed: prepared.control,
    nextLifecycle: lifecycleFor(prepared.control),
    facts: [
      buildAttemptSucceededFact(current.id, event.outcome.toolUses),
      ...(event.outcome.reassessment ? [buildWorkflowReassessedFact(
        event.outcome.reassessment.proposalId,
        reassessment?.acceptedChanges ?? [],
      )] : []),
      ...prepared.facts,
    ],
    eventKey: `attempt-succeeded:${current.id}`,
  };
}

export function failAttempt(control: CommittedWorkflowControl, event: Extract<WorkflowProposalEvent, { type: "ATTEMPT_FAILED" }>, encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING): ProposedTransition {
  const current = control.attempts.find(({ id }) => id === event.failure.attemptId);
  if (!current || current.state._tag !== "running") {
    throw new Error(`Workflow invariant rejected failure for non-running attempt "${event.failure.attemptId}"`);
  }
  const node = control.graph.nodes.find(({ id }) => id === current.logicalNodeId);
  if (!node) throw new Error(`Workflow invariant rejected missing logical node "${current.logicalNodeId}"`);
  const handoffFailure = isAuthoredHandoffFailure(event.failure) ? event.failure : null;
  const signal = normalizedSignal(event.failure.reason);
  if (
    handoffFailure !== null
    && node.kind === "agent"
    && node.retry
    && current.iteration < node.retry.max
    && (!node.retry.stuck || current.priorRetryFeedback === null || current.priorRetryFeedback !== signal)
  ) {
    let proposed = replaceAttempt(control, current.id, (attempt) => ({
      ...attempt,
      state: { _tag: "failed", reason: event.failure.reason },
      conversationId: event.failure.conversationId,
    }));
    if (queuedAttempts(proposed) + 1 > proposed.guardrails.maxAttempts) {
      const refusal = `Workflow control "retry" rejected insert_after: max attempts (${proposed.guardrails.maxAttempts})`;
      // An agent whose retry does not fit has no retry left, so it fails
      // only itself.
      return failStep(control, current, handoffFailure, refusal, encoding);
    }
    const sequence = nextAttemptSequence(proposed, node.id);
    const retry: Attempt = {
      id: attemptIdOf(node.id, sequence),
      logicalNodeId: node.id,
      workflowDefinitionId: node.workflowDefinitionId,
      definitionId: current.definitionId,
      sequence,
      iteration: current.iteration + 1,
      resumeRevertCount: 0,
      provenance: { _tag: "retry" },
      ownership: node.ownership,
      state: { _tag: "pending" },
      parentAttemptId: current.id,
      conversationId: null,
      handoff: null,
      priorRetryFeedback: signal,
      item: current.item,
    };
    proposed = insertAttemptsAfter(proposed, current.id, [retry]);
    const prepared = prepareExecution(proposed, encoding);
    return {
      committed: prepared.control,
      nextLifecycle: lifecycleFor(prepared.control),
      facts: [buildAttemptRetryInsertedFact(current.id, retry.id, signal, event.failure.toolUses), ...prepared.facts],
      eventKey: `attempt-retry:${current.id}:${retry.iteration}`,
    };
  }
  if (encoding >= 14 && event.failure.kind === "context_overflow" && (event.failure.toolUses ?? 0) > 0) {
    return continueOverflowedAttempt(control, current, event.failure, encoding);
  }
  return failStep(control, current, event.failure, null, encoding);
}

type AttemptFailure = Extract<WorkflowProposalEvent, { type: "ATTEMPT_FAILED" }>["failure"];

/** A failure of the handoff that the worker authored, as opposed to an
 *  infrastructure failure. Only this kind retries. */
type AuthoredHandoffFailure = Extract<AttemptFailure, { kind: "handoff" | "missing_handoff" | "invalid_handoff" }>;

function isAuthoredHandoffFailure(failure: AttemptFailure): failure is AuthoredHandoffFailure {
  return failure.kind === "handoff" || failure.kind === "missing_handoff" || failure.kind === "invalid_handoff";
}

/** An attempt whose conversation outgrew the context window after it made
 *  tool calls continues in a new conversation, and its node keeps running.
 *  The continuation keeps the attempt's charge lineage, so it buys no
 *  authored retry, and its prompt carries the earlier attempt's recorded
 *  progress. An overflow with no tool call fails the agent instead
 *  (`failStep`): the same brief in a new conversation would overflow again. */
function continueOverflowedAttempt(
  control: CommittedWorkflowControl,
  current: Attempt,
  failure: AttemptFailure,
  encoding: WorkflowProposalEncoding,
): ProposedTransition {
  const overflowed: Attempt = { ...current, state: { _tag: "failed", reason: failure.reason }, conversationId: null };
  const proposed = insertAttemptsAfter(replaceAttempt(control, current.id, () => overflowed), current.id, [continuationAttempt(control, overflowed)]);
  const prepared = prepareExecution(proposed, encoding);
  return {
    committed: prepared.control,
    nextLifecycle: lifecycleFor(prepared.control),
    facts: [buildAttemptFailedFact(current.id, failure.kind, failure.reason, encoding, failure.toolUses), ...prepared.facts],
    eventKey: `attempt-failed:${current.id}:${failure.kind}`,
  };
}

/** An agent whose attempt failed after its retries fails, and only it fails:
 *  the work that does not need it goes on. Its node fails with it. Each
 *  node that depends on it, by the phase order that hands it the agent's
 *  output or through its container, derives as blocked, and every other node
 *  still runs. An agent of a stream fails its item the same way,
 *  and the join still settles when it folds, so the failure lands in
 *  the settlement summary. A retry that the queue length refused is part of
 *  the recorded reason. Whether the run completes or fails is decided once
 *  nothing more can run (`prepareExecution`). */
function failStep(
  control: CommittedWorkflowControl,
  current: Attempt,
  failure: AttemptFailure,
  refusedRetry: string | null,
  encoding: WorkflowProposalEncoding,
): ProposedTransition {
  const reason = refusedRetry === null ? failure.reason : `${failure.reason}. ${refusedRetry}`;
  let proposed = replaceAttempt(control, current.id, (attempt) => ({
    ...attempt,
    state: { _tag: "failed", reason, ...(failure.budgetEnded ? { budgetEnded: true as const } : {}) },
    // A conversation that outgrew the context window cannot hold the attempt
    // again, so a Resume (`reopenFailedNodes`) starts it in a new one.
    conversationId: failure.kind === "context_overflow" ? null : failure.conversationId,
  }));
  proposed = refreshFrontier(replaceNode(proposed, current.logicalNodeId, (node) => withNodeState(node, { _tag: "failed", reason })));
  const prepared = prepareExecution(proposed, encoding);
  return {
    committed: prepared.control,
    nextLifecycle: lifecycleFor(prepared.control),
    facts: [buildAttemptFailedFact(current.id, failure.kind, reason, encoding, failure.toolUses, failure.budgetEnded), ...prepared.facts],
    eventKey: `attempt-failed:${current.id}:${failure.kind}`,
  };
}

/** Restart the attempts that a crash left in flight. An attempt that
 *  restarted `RESUME_REVERT_CAP` times with no progress pauses the run; an
 *  attempt that the event names as progressed starts its count over. */
export function recover(control: CommittedWorkflowControl, event: Extract<WorkflowProposalEvent, { type: "RECOVER" }>, encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING): ProposedTransition {
  if (control.status === "paused") {
    return { committed: control, nextLifecycle: "paused", facts: [], eventKey: `recover:${control.aggregateSeq + 1}` };
  }
  let capped = false;
  const attempts = control.attempts.map((attempt) => {
    if (attempt.state._tag !== "running") return attempt;
    const restarts = event.progressed.includes(attempt.id) ? 0 : attempt.resumeRevertCount;
    if (restarts >= RESUME_REVERT_CAP) {
      capped = true;
      return { ...attempt, state: { _tag: "pending" } as const };
    }
    return { ...attempt, state: { _tag: "pending" } as const, resumeRevertCount: restarts + 1 };
  });
  const recovered = { ...control, attempts };
  if (capped) {
    return {
      committed: { ...recovered, status: "paused" },
      nextLifecycle: "paused",
      facts: [buildAttemptResumeCapExceededFact()],
      eventKey: `recover:${control.aggregateSeq + 1}`,
    };
  }
  const prepared = prepareExecution(recovered, encoding);
  return {
    committed: { ...prepared.control, status: "executing" },
    nextLifecycle: "executing",
    facts: [buildAttemptResumeRecoveredFact(), ...prepared.facts],
    eventKey: `recover:${control.aggregateSeq + 1}`,
  };
}
