import { Result } from "effect";
import { checkAnswer, type AnswerSchema } from "../../../../infra/definitions/answer-schema.js";
import { roleCovers, type AgentDefinition } from "../../../../infra/definitions/agent-definition.js";
import type { HandoffToolSchema } from "../../../agent-runtime/tools/sessions/handoff-tool-schema.js";
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js";
import { formatToolInputProblems } from "../../../agent-runtime/tools/input/validate-input.js";
import { gitDisciplineRule, isReadOnlyPersona } from "../../../agent-runtime/request/prompt/persona-tool-rules.js";
import { joinRuns, runsText, SECTION_TERM, type CapabilityCheck, type SectionRun } from "../../../../infra/definitions/capability-text.js";
import { parseTurnBudgetInput, type TurnBudget } from "../../../../infra/definitions/turn-budget.js";

interface DispatchInput {
  [key: string]: unknown;
}

/** The module's section of the built-in instructions that holds the roster, which is also its fragment's id. */
export const SUBAGENT_ROSTER_SECTION = "subagent-roster";

const inSection = (section: string, text: string): readonly SectionRun[] => [{ section, text }];

/** The subagent catalog: which agent types in `agents` this session may dispatch and when to use them. It varies
 *  with the `subagents` of a brief and a child's granted roles, so it renders in the session tier and the dispatch
 *  tool's own bytes stay the same for every agent that shares the prompt cache. A use case that needs a capability
 *  that the tree check `has` refuses is left out: Ship publishes only through Bash. An unattended tree has no
 *  person who asks for publication, so it gets no publication use case (PI-AGENT-121). Each line names an agent
 *  type only by the name that dispatch accepts, never by its role, which several types can share, and marks a
 *  persona that can change no file (ARCH-TOOLS-011). The publication use case belongs to the Commit and push section
 *  of the built-in instructions, which the person can turn off, and the rest to the module's own section. */
export function subagentRosterRuns(agents: ReadonlyMap<string, AgentDefinition>, has: CapabilityCheck, unattendedTree: boolean): readonly SectionRun[] {
  if (agents.size === 0) return inSection(SUBAGENT_ROSTER_SECTION, "# Subagents\n\nNo agent type is available for you to dispatch here, so do the work directly.");
  const agentList = Array.from(agents.values())
    .map((a) => `- ${a.name}${isReadOnlyPersona(a) ? " (read-only)" : ""}: ${a.description}${routing(a, has)}`)
    .join("\n");
  const personas = Array.from(agents.values()).filter((agent) => agent.kind === "persona");
  const offers = (role: string) => personas.some((agent) => roleCovers(role, agent.role));
  const useCases: (readonly SectionRun[])[] = [];
  if (offers("ship") && has("bash") && !unattendedTree && has(`${SECTION_TERM}publishing`)) {
    useCases.push(inSection("publishing", "- Repository publication: after you complete implementation, review, and verification, use the Ship agent. Send only the files you changed, from your own tracked list, and a short summary of user intent and implemented design. Put the paths in publication, for example [{\"repository\":\".\",\"files\":[\"src/example.ts\"]}], and the summary in prompt. Give nested repositories separate entries with paths from their roots. Do not run Git analysis, prepare a commit message, or send verification evidence, and do not ask Ship to verify, select hunks, or create isolation worktrees. From a detached worktree, put the destination's remote and branch in publication. Add publication instructions only when the user requested a PR or a nondefault destination. For a PR, also send what changed from the approved design, the proof that the change works, and what that proof does not cover, as you wrote them for your reply; Ship puts it in the pull request description as written, without assessing it. A completed child is not publication. Check every verified result. Recover an unsuccessful publication before finishing. If integration changed selected contents, recheck those paths on the integrated commit before returning the same selection to Ship for push. For a detached merge checkout, pass its cwd and the original remote and branch. If the same problem persists without progress, surface the exact decision needed instead of repeating it."));
  }
  if (offers("advisor")) {
    useCases.push(inSection(SUBAGENT_ROSTER_SECTION, `- Advisor consultation: use the advisor when two materially different approaches remain plausible and evidence does not decide between them, a consequential decision depends on an uncertain assumption, a focused attempt failed and the next move is unclear, or an independent second opinion is needed before an expensive, risky, or difficult-to-reverse action. Do not use it for factual lookup, keyword search, or repository discovery, an obvious or reversible local choice, implementation, or routine review of a finished diff or plan; a user-selected pre-approval design review is allowed. Send a concise decision packet: the exact decision, relevant context and project authority, plausible alternatives with the evidence for and against each, prior attempts and what they ruled out, and the uncertainty.${has("type:general") ? " Use fork: true only when accumulated conversation context is material evidence." : ""} Its guidance is private; you own the decision, execution, verification, and user communication. If it fails or is unavailable, continue with the evidence you have; do not retry or respawn it only for consultation.`));
  }

  return joinRuns([
    inSection(SUBAGENT_ROSTER_SECTION, `# Subagents\n\n${agentList}${useCases.length > 0 ? "\n\nWhen to use:" : ""}`),
    ...useCases,
  ], "\n");
}

/** The text of `subagentRosterRuns`, for a reader that keeps no sections. */
export function renderSubagentRoster(agents: ReadonlyMap<string, AgentDefinition>, has: CapabilityCheck, unattendedTree: boolean): string {
  return runsText(subagentRosterRuns(agents, has, unattendedTree));
}

/** The sentence after the general agent's description that routes work to the other types: a description states only
 *  its own type, and the roster names another type only while the tree check `has` offers it (ARCH-CONTEXT-033). */
function routing(agent: AgentDefinition, has: CapabilityCheck): string {
  if (agent.kind !== "general") return "";
  return has("type:explorer") ? " Prefer explorer for cheap read-only searches and a persona agent for a named specialty." : " Prefer a persona agent for a named specialty.";
}

/** The fewest characters of trimmed `rationale` that a dispatch accepts. The
 *  tool schema declares it, and `validateDispatchInput` enforces it, because the
 *  dispatcher's central validator checks only structure. */
export const MIN_DISPATCH_RATIONALE_LENGTH = 30;

/** What the prompt of a dispatch contains, for every model that writes one (PI-AGENT-189). The dispatch tool states it,
 *  and other text points there. Adapted from a tested list (THIRD-PARTY-NOTICES.md): it stays one positive list with no
 *  ban and no exception inside, because a ban made senders repeat more of the design and an exception weakened it. */
export const ASSIGNMENT_POINTS = `(1) which part of the work is the child's, with one line on where it fits; (2) what to read first: the files, or the path of a design file, introduced as "read this first"; (3) interfaces, decisions, and findings that the child cannot find in the design or the code; (4) your resolution of any ambiguity you noticed; (5) what to report, and for a change the narrowest check that proves it and what that check shows on the unchanged code`;

/** How exact the prompt of a dispatch may be about the method (PI-AGENT-189). It asks what the sender has shown, not
 *  whether it has a diagnosis: senders took a cause that they had only read in code for one and ordered its fix. */
export const EVIDENCE_RULE = "Be only as exact as your evidence. Where a run, an experiment, or a measurement showed what works, or the user decided it, give the exact change and that evidence. Where you have only read code or reasoned, give the goal, what you observed, and your idea marked as untested, and leave the method to the child.";

/** The dispatch tool's description for the tree check `has`, so every agent of a tree reads the same bytes. The
 *  catalog it names renders in the session tier (`renderSubagentRoster`). A fork, which copies the dispatcher as the
 *  general agent does, is named only while `has` offers the general agent. An unattended chat has no person who
 *  watches a child stream (PI-AGENT-121). */
export const subagentDescription = (has: CapabilityCheck, unattendedChat: boolean): string => `Launch a subagent for a focused subtask in an isolated context.

Each dispatch returns at once; the result comes to you, not to the user, in a later runtime notification. For another assignment in a completed subagent's conversation, use message_session instead of Resume. Dispatch a new subagent for a fresh start.${has("type:general") && has("workflow") ? " To reuse a completed workflow agent's conversation, find its workflow_agent_session_id with list_sessions and pass it here." : ""}

Steer a running child with message_session; it replies only to a question. Check, interrupt, or resume it with process by its session_id. A child that you or the runtime interrupted never blocks your handoff: continue it, or do its work yourself and cancel it so that it settles.

Writing the prompt: ${has("type:general") ? "unless you fork, " : ""}the child has not seen your conversation. The runtime gives it your approved checkpoint Design intent and Decisions, read-only, so keep the checkpoint current before dispatch. In user_messages, list the numbers from [user message N] for messages and answers relevant to this task, or [] if none apply. Include possible constraints and skip unrelated topics. The child gets your selections word for word, in order. Your prompt should contain: ${ASSIGNMENT_POINTS}.

A scoped task needs only a few sentences. Set a report length only when your context budget needs one. Only the Design intent is fixed: everything else in an implementation brief is implementation design the subagent may revise and must report.

Give one dispatch one phase, fix, or question; run multi-phase work as sequential dispatches. After you collect the result, suite-level or project-wide gates are yours to run${has("bash") ? ", and so is publication: a child leaves its changes uncommitted unless its prompt names publication" : ""}.

${EVIDENCE_RULE}${unattendedChat ? "" : `

The user sees the subagent's output as it streams.`}`;

/** Closure and turn-budget preamble. A function because the budget is the
 *  dispatch's own, not a constant of the template, and because its rules for
 *  running checks and commands hold only for a child that has the shell
 *  (ARCH-CONTEXT-033). A run with no budget states no limit. */
function subagentClosure(maxTurns: TurnBudget, shell: boolean): string {
  return `# Delegated Subtask

## Closure

No TODO tracking, no progress updates, no meta-commentary.

Your parent verifies your work after collecting your result.${shell ? " While working, run the narrowest check that proves each change: one test file, not a suite. Run a suite-level or project-wide gate only when your assignment names it, and only when your work is complete. When one fails because of your change, fix the cause, run that gate again, and repeat the narrow check of each file that the fix changed. Otherwise leave final verification to your parent." : ""}

Before submitting: verify all requested deliverables are present, every claim is grounded in tool output, and no material lookup was skipped.

Stay within your assignment; note anything outside it in your handoff instead of pursuing it.

## Turn Economy

${maxTurns === "none" ? "" : `${turnLimit(maxTurns)} `}Put every independent read, edit, and check that you already know you need in one turn; fixes are batched before one narrow re-verification.`;
}

function turnLimit(maxTurns: number): string {
  return `This run stops after at most ${maxTurns} turns, and unreported work is then lost. Keep the last turn for the handoff.`;
}

/** The notice of a continued run whose budget is not the one that its
 *  conversation last stated: its recorded task holds the old limit, and a
 *  continuation commits that task only once (PI-AGENT-019). */
export function continuedTurnBudgetNotice(maxTurns: TurnBudget): string {
  return maxTurns === "none"
    ? "This continued run has no turn limit. The turn limit that your task states no longer applies."
    : `This continued run has a new turn limit, which replaces the one that your task states. ${turnLimit(maxTurns)}`;
}

/** The one place that tells the child which field holds its report. The tool's own schema shows every agent a bare
 *  `summary` (ARCH-CONTEXT-018), and the name reads as a headline: without this paragraph a model sends one line, or puts
 *  the report under a key of its own, and a script that reads `summary` loses it. */
const SUBAGENT_HANDOFF_CONTRACT = `## Handoff

Call \`handoff\` exactly once. The parent reads only the handoff, not your conversation.

When your instructions name the fields of the handoff, send those. Otherwise put the whole result in \`summary\`. Despite its name, \`summary\` is the full report and not a headline, and a script that started you reads that field alone. Lead with the conclusions, because a long handoff can reach the parent cut to its head and tail. List the files that you created or changed in \`files_modified\`, and add no other key.

Your handoff is the result, not a replay of the run. For exploration, analysis, and review assignments, the report is the deliverable: include every material finding the assignment requested, with one claim per line and its \`file:line\` evidence. For implementation assignments, submit a concise completion record with the outcome, changed files, exact verification results, every material deviation from the assignment's stated approach (what it said, what you did instead, why, and the evidence), any work that is not done, and any parent action still required. Do not paste command output or replay the work log. In every handoff, omit preamble, process narration, repeated points, and restatement of the assignment.

Do not give up due to uncertainty or missing information obtainable via your tools.`;

/** The handoff section of a child whose answer a script reads. The handoff tool's own schema names no field of it, so
 *  every agent shows the same tool bytes (ARCH-CONTEXT-018). The sentence about the reader is adapted from opencode
 *  (THIRD-PARTY-NOTICES.md). */
const answerHandoffContract = (answer: AnswerSchema): string => `## Handoff

A script reads your result as data; no person or agent reads it. Call \`handoff\` exactly once, with one JSON object that this JSON Schema describes. Pass each of its properties as a top-level key, and add no other key, such as a summary:

\`\`\`json
${JSON.stringify(answer.json, null, 2)}
\`\`\`

A handoff that does not match is refused with the problems to fix. Put no part of the result in a text reply.

Do not give up due to uncertainty or missing information obtainable via your tools.`;

/** The handoff of a child whose answer a script reads: a submission that the script's schema refuses goes back to the
 *  child with its problems. */
export function answerHandoff(answer: AnswerSchema): HandoffToolSchema {
  // The child submits the wrapper of a wrapped answer, so its problems name the paths below that wrapper's root.
  const submitted = { ...answer, wrapped: false };
  return {
    input: answer.json,
    async accept(submission) {
      const checked = checkAnswer(submitted, submission);
      if (Result.isSuccess(checked)) return { ok: true, payload: submission, repairs: [], notes: [] };
      const problems = checked.failure.split("\n").map((line) => {
        const [path = "", ...message] = line.slice("- ".length).split(": ");
        return message.length === 0 ? { path: "", message: path } : { path, message: message.join(": ") };
      });
      return {
        ok: false, payload: submission, problems, repairs: [], notes: [],
        issues: problems.map(({ path, message }) => path === "" ? message : `${path}: ${message}`),
        recovery: "Call handoff again with one JSON object that matches the JSON Schema of your task.",
      };
    },
  };
}

/** Build the subagent addendum appended after the persona (or inherited
 *  parent) instructions. The result is the child runner's `task`, which the
 *  child receives as a turn of its conversation, not in its system prompt.
 *  `has` is the child's own agent check (ARCH-CONTEXT-033), so the addendum
 *  states only rules for tools the child's plan lets it call. `maxTurns` is
 *  the dispatch's turn budget, disclosed so the child can plan its turns. Git discipline is included only for a subagent that can mutate
 *  files and run git (its premise is "you know your own changes") and sits
 *  beside the turn-economy rules it extends. Which tools the child may call
 *  and its read-only rule follow in its opening turn from its first tool plan
 *  (`tool-notice.ts`), so they state the set its calls meet. With `answer`, the child's handoff is the answer that a
 *  script asked for. */
export function buildSubagentTask(instructions: string, has: CapabilityCheck, maxTurns: TurnBudget, answer?: AnswerSchema): string {
  const git = gitDisciplineRule(has);
  const sections = [subagentClosure(maxTurns, has("bash")), ...(git === undefined ? [] : [git]), answer ? answerHandoffContract(answer) : SUBAGENT_HANDOFF_CONTRACT];
  const template = sections.join("\n\n");
  return instructions ? `${instructions}\n\n---\n\n${template}` : template;
}

// When the framework manipulates an agent's context, the
// explanation arrives in-band at the manipulation seam, not in the system
// prompt. For a fork the seam is the seeded trailing user turn: the copied
// history sits directly above it, so the disclosure and the assignment land
// together where the confusion would arise.
const FORK_ASSIGNMENT_PREFIX = `The conversation above is a copy of your parent agent's conversation up to the moment it dispatched you. The assistant turns in it are the parent's, not yours; it is included so you can act with the parent's full context. If it ends with an instruction to dispatch or delegate work, that dispatch already happened and produced you, and tools the parent used above (such as subagent or process) may not be available to you.

Your assignment from the parent is below. Work only on this assignment; do not resume or redo the parent's other work.

`;

export function forkAssignment(prompt: string, workflowAgentSessionId?: string): string {
  if (workflowAgentSessionId) return `The conversation above is a copy from completed workflow agent ${workflowAgentSessionId}. Its instructions, tool calls and handoff belong to that earlier assignment. Use them as background only. You are a separate subagent with your own tools. Your assignment is:

${prompt}`;
  return `${FORK_ASSIGNMENT_PREFIX}${prompt}`;
}

/** Checks a subagent's handoff. The model never sees it, so what the fields hold is stated in the handoff contract. */
export const SUBAGENT_HANDOFF_SCHEMA: HandoffToolSchema = {
  input: {
    type: "object",
    properties: {
      summary: { type: "string" },
      files_modified: { type: "array", items: { type: "string" } },
    },
    required: ["summary"],
    additionalProperties: true,
  },
};

interface SubagentValidationError {
  content: string;
  outcome: ToolOutcome;
}

/** The narrowed dispatch arguments, produced once at the validation boundary so
 *  the caller never re-derives them from the untyped `input` record. */
interface ValidatedDispatch {
  agentType: string;
  prompt: string;
  agent: AgentDefinition;
  fork: boolean;
  workflowAgentSessionId?: string;
  /** The dispatch's `max_llm_calls`, else the persona's `maxTurns`. */
  maxTurns: TurnBudget;
}

export type DispatchValidation =
  | { ok: true; dispatch: ValidatedDispatch }
  | { ok: false; error: SubagentValidationError };

function invalidDispatch(problem: string): DispatchValidation {
  return {
    ok: false,
    error: {
      content: formatToolInputProblems("subagent", [problem]),
      outcome: "error",
    },
  };
}

/** Admit one dispatch. The dispatcher has already checked the declared fields
 *  and their types against the tool schema, so these checks hold only what a
 *  schema cannot state: a substantive rationale, a nonempty prompt, a
 *  registered persona, its fork policy, and a turn budget of at least one call. Subagent grants alone decide which
 *  personas the registry holds (PI-AGENT-044). A name the registry does not
 *  hold is refused with `dispatchable`, the names the caller can dispatch, so
 *  the refusal offers no agent that cannot run. */
export function validateDispatchInput(
  input: DispatchInput,
  agentRegistry: ReadonlyMap<string, AgentDefinition>,
  dispatchable: readonly string[],
): DispatchValidation {
  const { persona: agentType, rationale, prompt } = input;
  if (typeof rationale !== "string" || rationale.trim().length < MIN_DISPATCH_RATIONALE_LENGTH) {
    return invalidDispatch(`subagent was called without a substantive 'rationale' string (minimum ${MIN_DISPATCH_RATIONALE_LENGTH} characters). Briefly explain why this dispatch is worth doing in a subagent rather than inline: what specific question it answers, why the result wouldn't fit cleanly in your context, and what alternatives you considered. Terse rationales ('investigate', 'do the work') are rejected; the rationale is part of the dispatch decision, not a label.`);
  }
  if (typeof prompt !== "string" || !prompt) {
    return invalidDispatch(`subagent was called without a 'prompt' string. Your prompt should contain: ${ASSIGNMENT_POINTS}.`);
  }

  const agent = typeof agentType === "string" ? agentRegistry.get(agentType) : undefined;
  if (typeof agentType !== "string" || !agent) {
    return invalidDispatch(`No subagent registered as '${String(agentType)}'. Available persona values: ${dispatchable.join(", ") || "(none registered)"}. Pick one from the list, or omit subagent and do the work directly.`);
  }

  const workflowAgentSessionId = input.workflow_agent_session_id;
  if (workflowAgentSessionId !== undefined) {
    if (typeof workflowAgentSessionId !== "string" || !workflowAgentSessionId.trim()) return invalidDispatch("workflow_agent_session_id must be a nonempty session id from list_sessions.");
    if (input.fork === true) return invalidDispatch("Choose either fork: true or workflow_agent_session_id, not both.");
  }
  const fork = input.fork === true || workflowAgentSessionId !== undefined;
  if (fork && agent.kind === "persona" && agent.allowFork === false) {
    return invalidDispatch(`Subagent '${agentType}' does not accept forked conversation history. Send a self-contained prompt instead.`);
  }

  const budget = parseTurnBudgetInput(input.max_llm_calls);
  if (!budget.ok) return invalidDispatch(budget.error);

  return { ok: true, dispatch: { agentType, prompt, agent, fork, workflowAgentSessionId, maxTurns: budget.budget ?? agent.maxTurns } };
}
