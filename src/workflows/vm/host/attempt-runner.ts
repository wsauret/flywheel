import { workflowRequestAttachments } from "../../context-bundle/workflow-request.js";
import { assertNever } from "../../../infra/guards/assert-never.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import { isAbortError } from "../../../infra/timing/abort.js";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { InvariantViolation } from "../../../infra/guards/invariant.js";
import { Result, Schema } from "effect";
import { Log } from "../../../infra/diagnostics/log.js";
import type { UnknownRecord } from "../../../infra/guards/record.js";
import { classifyError, type ErrorType, WorkerFailedError } from "../../context-bundle/error-classifier.js";
import { agentFailureText } from "../../../protocol/client/work/workflow/workflow-progress.js";
import { HandoffError, HandoffNotProducedError } from "../../context-bundle/handoff-errors.js";
import { assembleAgentPrompt } from "../../context-bundle/prompt-assembly.js";
import { describeOutputIssues, schemaIssues } from "../../output-contract/accept.js";
import type { CompiledOutput } from "../../output-contract/compile.js";
import { declaredPayload } from "../../output-contract/leniency.js";
import type { OutputIssue } from "../../output-contract/paths.js";
import { salvageDelivered } from "../../output-contract/salvage.js";
import { commandEvidenceRefusal } from "../../output-contract/envelope.js";
import { buildAttemptContextBundle, fileEditsSection, type ArtifactContextBuilder } from "../../context-bundle/attempt-artifacts.js";
import { contextSections, type ContextFile, type ContextFilesLocation, type ShowSection } from "../../context-bundle/context-files.js";
import type { WorkflowContextStore } from "../../context-bundle/context-store.js";
import type { ContextRecipient, WorkflowRequest } from "../../context-bundle/context.js";
import type { AttemptRow } from "../../view/types.js";
import type { SkillRegistryRevision } from "../../skills/skill-schema.js";
import type { ResolvedAgent } from "../../definitions/agent-resolution.js";
import type { ReassessmentPayload } from "../../definitions/reassessment-contract.js";
import type { AttemptExecutionInput } from "../control/commands.js";
import type {
  AttemptFailure,
  AttemptOutcome,
  ReassessmentProposal,
} from "../../control-facts/events.js";
import { reassessmentIssues, reassessmentProposal, type ReassessmentControl } from "../transitions/reassessment.js";
import type { AgentOutput } from "./agent-outcome.js";
import type { TurnBudget } from "../../../infra/definitions/turn-budget.js";
import type { ChatAttachment } from "../../../infra/substrate/events/chat-input.js";
import { unlandedText, type UnlandedWork } from "../../../infra/substrate/file-mutations/unlanded-work.js";

const log = Log.create({ service: "workflow-attempt" });


interface AttemptRunHost {
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly committedControl: () => ReassessmentControl;
  /** Every conversation in which the tool calls of one attempt ran, oldest
   *  first, from the workflow's committed facts. */
  readonly conversationsOf: (attemptId: string) => Promise<readonly string[]>;
}

/** What an attempt's agent reads first: its user prompt, its task, and the
 *  images of the launch, which follow them as images. An attempt that
 *  reopens a failed one also gives the failure reason that the failed
 *  attempt recorded, which its continued conversation states. `contextFiles`
 *  holds each large section that the user prompt names by file, which the
 *  worker writes before the brief commits; none when the prompt names none. */
interface AttemptBrief {
  readonly userPrompt: string;
  readonly task: string;
  readonly contextFiles?: readonly ContextFile[];
  readonly attachments?: readonly ChatAttachment[];
  readonly reopenedFailure?: string;
}

/** Composes the brief of an attempt for the check of the agent that runs it (ARCH-CONTEXT-033): the tools that its
 *  first request can call and the definitions available to it. The worker plans the agent's run and calls it once
 *  in each run, before the brief commits, with the directory of the files that the brief names (PI-AGENT-152). It records the attempt's invocation, and it rejects when the agent cannot do the
 *  attempt's work, as an output that requires command evidence without a usable `bash`. */
export type ComposeAttemptBrief = (capabilities: CapabilityCheck, contextFiles: ContextFilesLocation) => Promise<AttemptBrief>;

/** What a worker reports beside its result, so that it also counts for a worker that throws. */
export interface AttemptReport {
  /** The operations that the agent's conversation measured so far. */
  toolUses(count: number): void;
  /** The agent's file changes that did not land, for which the attempt fails (ARCH-SESSIONS-059). */
  unlanded(work: UnlandedWork): void;
}

export interface AttemptExecutorDeps {
  /** Resolved agent records of this workflow, keyed by definition id. The
   *  record owns the execution policy of its graph position: its output
   *  contract, writes, and tool scope. */
  readonly resolvedAgents: ReadonlyMap<string, ResolvedAgent>;
  readonly context: Pick<WorkflowContextStore, "getContext">;
  /** Skill revision every attempt of this workflow composes its brief's
   *  dependency closure from, bound once by the host that passed preflight. */
  readonly skills: SkillRegistryRevision;
  readonly worker: (
    attempt: AttemptRow,
    brief: ComposeAttemptBrief,
    signal: AbortSignal,
    conversationId: string,
    report?: AttemptReport,
    /** The request that the brief renders. Its approved intent goes in the workflow-shared system tier, and the agents
     *  that this agent launches inherit that intent and any words it selects from the person. */
    request?: WorkflowRequest,
    /** The budget that control recorded for the attempt, in place of its
     *  record's `max_llm_calls` and its persona's default. */
    turnBudget?: TurnBudget,
  ) => Promise<AgentOutput>;
  readonly recordInvocation: () => Promise<void>;
  readonly buildArtifactContext?: ArtifactContextBuilder;
  /** Why the agent of an attempt may not call the tool of the tool term
   *  `term`, which its check refuses. */
  readonly unavailableToolReason: (term: string) => string;
  /** The latest checkpoint of an earlier conversation of this workflow's
   *  agents, rendered for the agent's check, or null when it recorded none. */
  readonly earlierCheckpoint: (conversationId: string, capabilities: CapabilityCheck) => Promise<string | null>;
}

interface AttemptRunSuccess extends AttemptOutcome {
  readonly kind: "success";
}

type AttemptRunFailure = AttemptFailure;
type ClassifiedAttemptFailure = Extract<AttemptFailure, {
  kind: "handoff" | "transient" | "context_overflow" | "fatal";
}>;

export type AttemptRunOutcome = AttemptRunSuccess | AttemptRunFailure;

export interface AttemptExecutor {
  run(input: AttemptExecutionInput, host: AttemptRunHost): Promise<AttemptRunOutcome>;
}

function attemptRowFor(
  input: AttemptExecutionInput,
  conversationId: string,
  resolvedAgent: ResolvedAgent,
): AttemptRow {
  return {
    id: input.attemptId,
    definitionId: input.definitionId,
    briefId: resolvedAgent.briefId,
    workflowDefinitionId: input.workflowDefinitionId,
    name: resolvedAgent.name,
    status: "running",
    writes: resolvedAgent.writes.map(({ id }) => id),
    resumeRevertCount: 0,
    lastConversationId: conversationId,
    ...(input.priorRetryFeedback !== null
      ? { description: `Retry ${input.iteration}: prior: ${input.priorRetryFeedback}` }
      : resolvedAgent.description === undefined ? {} : { description: resolvedAgent.description }),
    ...(input.item === null ? {} : { item: input.item }),
  };
}

/** Why the failed attempt that the attempt `attemptId` reopens failed. Only a failed attempt is reopened. */
function failureOfReopened(control: ReassessmentControl, attemptId: string): string {
  const parentAttemptId = control.attempts.find(({ id }) => id === attemptId)?.parentAttemptId;
  const state = control.attempts.find(({ id }) => id === parentAttemptId)?.state;
  if (state?._tag !== "failed") throw new Error(`Workflow invariant: attempt "${attemptId}" reopens no failed attempt`);
  return agentFailureText(state);
}

/** Why an attempt failed, in the words that a person reads. An opening
 *  stays only where it adds a fact that the reason does not state. */
function failureReason(errorType: ErrorType, error: unknown, input: AttemptExecutionInput): string {
  const reason = errorMessage(error);
  switch (errorType) {
    case "fatal":
    case "unknown": return reason;
    case "invariant": return `Flywheel error: ${error instanceof InvariantViolation ? `${error.kind}: ${error.detail}` : reason}`;
    case "handoff": {
      const attempts = input.iteration > 1 || input.priorRetryFeedback !== null ? ` after ${input.iteration} of ${input.iteration} attempts` : "";
      return `agent handoff failed${attempts} - ${reason}`;
    }
    case "transient": return `provider not responding - ${reason}`;
    default: return assertNever(errorType);
  }
}

function failure(
  input: AttemptExecutionInput,
  conversationId: string,
  kind: ClassifiedAttemptFailure["kind"],
  reason: string,
  { toolUses, providerDetail }: Pick<ClassifiedAttemptFailure, "toolUses" | "providerDetail"> = {},
): ClassifiedAttemptFailure {
  return {
    attemptId: input.attemptId,
    conversationId,
    kind,
    reason,
    ...(providerDetail === undefined ? {} : { providerDetail }),
    ...(toolUses === undefined ? {} : { toolUses }),
  };
}

/** The outcome of an attempt whose file changes did not land. It never succeeds, and it takes no authored retry, because
 *  its handoff is not what failed: a Resume continues from the kept changes, as the continuation of an overflow does. */
function unlandedOutcome(outcome: AttemptRunOutcome, unlanded: UnlandedWork): AttemptRunFailure {
  const lost = unlandedText(unlanded);
  switch (outcome.kind) {
    case "success":
    case "handoff":
    case "missing_handoff":
    case "invalid_handoff":
      return {
        kind: "work_not_landed",
        attemptId: outcome.attemptId,
        conversationId: outcome.conversationId,
        reason: lost,
        unlanded,
        ...(outcome.toolUses === undefined ? {} : { toolUses: outcome.toolUses }),
        ...("budgetEnded" in outcome && outcome.budgetEnded ? { budgetEnded: true as const } : {}),
      };
    default: return { ...outcome, reason: `${outcome.reason.replace(/\.$/, "")}. ${lost}`, unlanded };
  }
}

/** The context recipient of one attempt: the attempt, its logical node, its
 *  scope, and the outputs that its record reads. A resumed attempt resolves
 *  its record from the same recorded definition, so it reads the same
 *  outputs. */
function attemptContextRecipient(
  input: Pick<AttemptExecutionInput, "logicalNodeId" | "scope">,
  agent: Pick<ResolvedAgent, "reads">,
): ContextRecipient {
  return { nodeId: input.logicalNodeId, scope: input.scope, reads: agent.reads };
}

/** What a reassess attempt's handoff proposes (refer to {@link readReassessment}). */
interface ReassessmentRead {
  readonly refused: boolean;
  readonly proposal: ReassessmentProposal | null;
  readonly issues: readonly OutputIssue[];
}

/** The proposal of a reassess attempt's handoff. An accepted handoff that
 *  cannot become a proposal is `refused`, as before. A delivered handoff
 *  (`delivered`) never fails its attempt: it reads only the reassessment's
 *  own fields, its reason (`summary`) and its changes, so a problem in
 *  another field never hides a valid change. Each change that cannot apply
 *  is left out with its issues, and a handoff from which no valid change
 *  can be read changes nothing, so the workflow runs on with its plan. */
function readReassessment(
  output: CompiledOutput<ReassessmentPayload>,
  handoff: UnknownRecord,
  input: AttemptExecutionInput,
  control: ReassessmentControl,
  delivered: boolean,
): ReassessmentRead {
  // The boundary decoded the declared keys of this payload with the same
  // schema; decoding again here gives the VM its typed view of the proposal.
  const decode = (payload: UnknownRecord): Result.Result<ReassessmentPayload, readonly OutputIssue[]> => {
    const decoded = Schema.decodeUnknownResult(output.schema, { errors: "all" })(declaredPayload(output.payloadFields, payload).payload);
    return Result.mapError(decoded, ({ issue }) => schemaIssues(issue));
  };
  if (!delivered) {
    const decoded = decode(handoff);
    if (Result.isFailure(decoded)) throw new Error(`Workflow invariant rejected the accepted reassessment handoff of attempt "${input.attemptId}"`);
    const issues = reassessmentIssues(decoded.success, input, control);
    return issues.length === 0
      ? { refused: false, proposal: reassessmentProposal(decoded.success, input, control), issues: [] }
      : { refused: true, proposal: null, issues };
  }
  const left: OutputIssue[] = [];
  // Each remaining change keeps the place the agent gave it, so an issue of a
  // later pass names the change as the agent sent it.
  let remaining: { readonly change: unknown; readonly sent: number }[] | undefined = Array.isArray(handoff.changes)
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: one change of an agent's delivered handoff, which `decode` reads
    ? handoff.changes.map((change: unknown, sent) => ({ change, sent }))
    : undefined;
  // Each pass leaves out every change that cannot apply. Leaving one out can
  // break a later change anchored on it, so the read repeats until every
  // remaining change applies; each pass removes at least one change.
  for (;;) {
    const decoded = decode({ summary: handoff.summary, changes: remaining?.map(({ change }) => change) ?? handoff.changes });
    if (Result.isFailure(decoded)) {
      const because = decoded.failure.map(({ path, message }) => `${path}: ${message}`).join("; ");
      return { refused: false, proposal: null, issues: [...left, { path: "changes", message: `no change was applied, so the remaining items stay as they are, because ${because}` }] };
    }
    const issues = reassessmentIssues(decoded.success, input, control);
    if (issues.length === 0) return { refused: false, proposal: reassessmentProposal(decoded.success, input, control), issues: left };
    const failing = new Set<number>();
    for (const issue of issues) {
      const match = /^changes\.(\d+)(\..*)?$/.exec(issue.path);
      const failed = match === null ? undefined : remaining?.[Number(match[1])];
      if (match === null || failed === undefined) throw new Error(`Workflow invariant rejected a reassessment issue at "${issue.path}", which names no change of attempt "${input.attemptId}"`);
      failing.add(Number(match[1]));
      left.push({ ...issue, path: `changes.${failed.sent}${match[2] ?? ""}`, message: `${issue.message}; this change was left out`, hint: `change: ${JSON.stringify(failed.change)}` });
    }
    remaining = remaining?.filter((_change, index) => !failing.has(index));
  }
}

/** Execute one already-committed worker attempt without persistence or routing authority. */
export function createAttemptExecutor(deps: AttemptExecutorDeps): AttemptExecutor {
  /** What the conversations before this one recorded: the latest one's
   *  checkpoint, and the file edits of all of them, which stay on disk and
   *  reach the agent as `show` decides. */
  async function readEarlierAttempt(attemptId: string, agentName: string, capabilities: CapabilityCheck, show: ShowSection, host: AttemptRunHost) {
    const earlier = (await host.conversationsOf(attemptId)).filter((conversationId) => conversationId !== host.conversationId);
    const latest = earlier.at(-1);
    const checkpoint = latest === undefined ? null : await deps.earlierCheckpoint(latest, capabilities);
    const evidence = await deps.buildArtifactContext?.([{ agentName, conversationIds: earlier, handoffs: [] }], host.signal);
    const fileEdits = evidence?.fileEdits;
    const fileEvidence = [fileEdits ? show("earlier-file-edits", fileEditsSection(fileEdits)) : null, evidence?.currentFiles].filter((part) => part !== null && part !== undefined);
    return { checkpoint, fileEvidence: fileEvidence.length === 0 ? null : fileEvidence.join("\n\n") };
  }

  async function runWorker(input: AttemptExecutionInput, host: AttemptRunHost, onUnlanded: AttemptReport["unlanded"]): Promise<AttemptRunOutcome> {
    host.signal.throwIfAborted();
    const resolvedAgent = deps.resolvedAgents.get(input.definitionId);
    // Compilation resolves every graph position to a resolved record, so an
    // attempt that names none is a corrupted control record, not a record
    // to improvise.
    if (!resolvedAgent) return failure(input, host.conversationId, "fatal", `Flywheel error: the attempt names the unknown agent record "${input.definitionId}".`);
    const attempt = attemptRowFor(input, host.conversationId, resolvedAgent);
    let toolUses: number | undefined;
    try {
      const context = await deps.context.getContext(attemptContextRecipient(input, resolvedAgent));
      if (context.request === null) throw new Error("Workflow context has no seeded user request");
      const contextBundle = await buildAttemptContextBundle(attempt, context, {
        signal: host.signal,
        resolvedAgents: deps.resolvedAgents,
        buildArtifactContext: deps.buildArtifactContext,
        conversationsOf: host.conversationsOf,
      });

      const reopenedFailure = input.provenance._tag === "continuation" && input.provenance.reason === "reopen"
        ? failureOfReopened(host.committedControl(), input.attemptId)
        : undefined;
      // The refusal that the brief raised, which the attempt reports as its failure.
      let refusal: string | undefined;
      const brief: ComposeAttemptBrief = async (capabilities, contextFiles) => {
        if (resolvedAgent.output.requiresCommandEvidence && !capabilities("bash")) {
          refusal = commandEvidenceRefusal(`Workflow "${input.workflowDefinitionId}" agent "${resolvedAgent.definitionId}"`, deps.unavailableToolReason("bash"));
          throw new Error(refusal);
        }
        const sections = contextSections(contextFiles, capabilities);
        const earlierAttempt = input.provenance._tag === "continuation" && input.provenance.reason === "overflow"
          ? await readEarlierAttempt(input.attemptId, resolvedAgent.name, capabilities, sections.show, host)
          : undefined;
        const { task, userPrompt } = assembleAgentPrompt({
          attempt,
          agent: resolvedAgent,
          contextBundle: contextBundle(sections.show),
          skills: deps.skills,
          capabilities,
          ...(input.vote === undefined ? {} : { vote: input.vote }),
          ...(earlierAttempt === undefined ? {} : { earlierAttempt }),
        });
        host.signal.throwIfAborted();
        await deps.recordInvocation();
        host.signal.throwIfAborted();
        const attachments = context.request === null ? [] : workflowRequestAttachments(context.request);
        return { task, userPrompt, contextFiles: sections.files(), ...(attachments.length === 0 ? {} : { attachments }), ...(reopenedFailure === undefined ? {} : { reopenedFailure }) };
      };

      host.signal.throwIfAborted();
      let workerOutput: AgentOutput;
      try {
        workerOutput = await deps.worker(attempt, brief, host.signal, host.conversationId, { toolUses: (count) => { toolUses = count; }, unlanded: onUnlanded }, context.request, input.turnBudget);
      } catch (error) {
        if (refusal === undefined) throw error;
        return failure(input, host.conversationId, "fatal", refusal);
      }
      toolUses = workerOutput.toolUses ?? toolUses;
      host.signal.throwIfAborted();
      if (workerOutput.output === "context_overflow") {
        return failure(
          input,
          host.conversationId,
          "context_overflow",
          "context overflow - the agent's conversation outgrew the model's context window",
          toolUses === undefined ? {} : { toolUses },
        );
      }
      if (workerOutput.output === "failed") {
        throw new WorkerFailedError(
          workerOutput.failureKind,
          workerOutput.failureMessage,
          workerOutput.failureDetail,
          workerOutput.providerDetail,
        );
      }
      const content = workerOutput.handoffContent;
      if (!content) {
        const error = new HandoffNotProducedError(attempt.id);
        return {
          attemptId: input.attemptId,
          conversationId: host.conversationId,
          kind: "missing_handoff",
          reason: failureReason("handoff", error, input),
          ...(toolUses === undefined ? {} : { toolUses }),
          // A Resume runs an agent whose run ended at its budget again with no budget (PI-AGENT-019).
          ...(workerOutput.output === "completed" && workerOutput.budgetEnded ? { budgetEnded: true as const } : {}),
        };
      }
      // A handoff that the tool refused until its correction ran out is
      // delivered, with the lists that later phases and joins need salvaged
      // and every remaining problem recorded, so its work is kept.
      const refusedIssues = workerOutput.handoffIssues;
      const salvaged = refusedIssues === undefined ? undefined : salvageDelivered(resolvedAgent.output, content, { counted: resolvedAgent.countedLists, admitted: resolvedAgent.admittedLists });
      const handoff = salvaged?.payload ?? content;
      const issues: OutputIssue[] = refusedIssues === undefined || salvaged === undefined ? [] : [...refusedIssues, ...salvaged.issues];
      let reassessment: ReassessmentProposal | null = null;
      if (resolvedAgent.reassesses) {
        const read = readReassessment(resolvedAgent.output, handoff, input, host.committedControl(), refusedIssues !== undefined);
        if (read.refused) {
          return {
            attemptId: input.attemptId,
            conversationId: host.conversationId,
            kind: "invalid_handoff",
            reason: describeOutputIssues(read.issues).join("; "),
            content: handoff,
            issues: read.issues,
            ...(toolUses === undefined ? {} : { toolUses }),
          };
        }
        reassessment = read.proposal;
        issues.push(...read.issues);
      }
      if (refusedIssues !== undefined) {
        log.info("workflow agent handoff delivered after its correction ran out", {
          attemptId: input.attemptId,
          issues: issues.length,
          leftOutItems: salvaged?.issues.length ?? 0,
          reassessment: resolvedAgent.reassesses ? (reassessment === null ? "no_change" : "applied") : "none",
        });
      }
      return {
        kind: "success",
        attemptId: input.attemptId,
        conversationId: host.conversationId,
        handoff,
        reassessment,
        ...(refusedIssues === undefined ? {} : { issues }),
        ...(toolUses === undefined ? {} : { toolUses }),
      };
    } catch (error) {
      if (host.signal.aborted || isAbortError(error)) throw error;
      const errorType = error instanceof HandoffError ? "handoff" : classifyError(error);
      return failure(
        input,
        host.conversationId,
        errorType === "transient" ? "transient" : error instanceof HandoffError ? "handoff" : "fatal",
        failureReason(errorType, error, input),
        {
          ...(toolUses === undefined ? {} : { toolUses }),
          ...(error instanceof WorkerFailedError && error.providerDetail !== undefined ? { providerDetail: error.providerDetail } : {}),
        },
      );
    }
  }

  return {
    async run(input, host) {
      let unlanded: UnlandedWork | undefined;
      const outcome = await runWorker(input, host, (work) => { unlanded = work; });
      return unlanded === undefined ? outcome : unlandedOutcome(outcome, unlanded);
    },
  };
}
