// Shared fixtures of the attempt-runner suites: the bound skill one attempt
// runs, the committed control the runner reads, and the invocation itself.
import { createContextAccumulator } from "../../../../src/workflows/context-bundle/context.js";
import { moduleDisabledReason } from "../../../../src/protocol/runtime/module-ids.js";
import type { AgentOutput } from "../../../../src/workflows/vm/host/agent-outcome.js";
import type { ResolvedAgent } from "../../../../src/workflows/definitions/agent-resolution.js";
import {
  createAttemptExecutor,
  type AttemptExecutorDeps,
  type AttemptRunOutcome,
} from "../../../../src/workflows/vm/host/attempt-runner.js";
import type { AttemptExecutionInput } from "../../../../src/workflows/vm/control/commands.js";
import { testResolvedAgent, testSkill, testSkillRevision } from "../../../helpers/skill-fixtures.js";
import { EVERY_CAPABILITY, UNWRITTEN_SCRATCH } from "../../../helpers/attempt-brief.js";
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js";

interface HandoffContent {
  [key: string]: unknown;
}
export const workSkill = testSkill("work", {
  name: "Work",
  trigger: "Implement the feature.",
  body: "Perform the work.",
});
export const skills = testSkillRevision([workSkill]);
export const binding: ResolvedAgent = testResolvedAgent("work", workSkill, {
  writes: [{ id: "artifact", lifetime: "transient" }],
});
const bindings: ReadonlyMap<string, ResolvedAgent> = new Map([[binding.definitionId, binding]]);

export const attempt: AttemptExecutionInput = {
  attemptId: "attempt-1",
  logicalNodeId: "node-1",
  definitionId: "work",
  workflowDefinitionId: "workflow",
  conversationId: "conversation-1",
  iteration: 2,
  provenance: { _tag: "retry" },
  priorRetryFeedback: "Fix the failing assertion.",
  item: { id: "phase-2" },
  scope: { _tag: "workflow" },
};

export function completed(content: HandoffContent | null = {
  summary: "Completed the requested workflow test operation.",
  outcome: { state: "completed" },
  artifacts: { files_modified: ["src/test-fixture.ts"] },
}): AgentOutput {
  return { output: "completed", handoffContent: content, durationMs: 1 };
}

/** A worker that composes its brief for an agent that can call every tool, then returns `output`. */
export function workerReturning(output: AgentOutput): AttemptExecutorDeps["worker"] {
  return async (_attempt, brief) => {
    await brief(EVERY_CAPABILITY, UNWRITTEN_SCRATCH);
    return output;
  };
}

export function deps(overrides: Partial<AttemptExecutorDeps> = {}): AttemptExecutorDeps {
  const context = createContextAccumulator();
  context.seedInput({ workflowDefinitionId: "workflow", userRequest: "Implement secure login.", timestamp: 1 });
  return {
    unavailableToolReason: (term) => moduleDisabledReason([term]),
    earlierCheckpoint: async () => null,
    resolvedAgents: bindings,
    skills,
    context: { getContext: async (recipient) => context.getContext(recipient) },
    worker: workerReturning(completed()),
    recordInvocation: async () => {},
    ...overrides,
  };
}

export async function run(
  overrides: Partial<AttemptExecutorDeps> = {},
  input: AttemptExecutionInput = attempt,
  control: () => Pick<CommittedWorkflowControl, "attempts" | "graph"> = committedControl,
): Promise<AttemptRunOutcome> {
  return createAttemptExecutor(deps(overrides)).run(input, {
    conversationId: "conversation-1",
    signal: new AbortController().signal,
    committedControl: control,
    conversationsOf: async () => [],
  });
}

const REPEAT = "workflow:node:2";

/** The reassess attempt of {@link committedControl}. */
export const reassessAttempt: AttemptExecutionInput = { ...attempt, logicalNodeId: `${REPEAT}:round:1:node:2` };

/** Control in round 1 of a repeat over p1, p2, and p3, whose reassess agent
 *  runs, so p2 and p3 wait for their rounds. */
export function committedControl(): Pick<CommittedWorkflowControl, "attempts" | "graph"> {
  const workflow = { _tag: "workflow", workflowDefinitionId: "workflow" } as const;
  const round = { _tag: "round", workflowDefinitionId: "workflow", parentNodeId: REPEAT, round: 1 } as const;
  const items = [{ id: "p1", goal: "First" }, { id: "p2", goal: "Second" }, { id: "p3", goal: "Third" }];
  return {
    graph: {
      nodes: [
        {
          kind: "agent", id: "node-1", workflowDefinitionId: "workflow", order: 0, ownership: workflow,
          state: { _tag: "running" }, definitionId: "work", name: "Work", retry: null, condition: null,
        },
        {
          kind: "repeat", id: REPEAT, workflowDefinitionId: "workflow", order: 1, ownership: workflow, state: { _tag: "running" }, name: "Repeat 2",
          loop: { _tag: "each", source: { nodeId: "workflow:node:1", field: "items" }, width: 3, reassess: reassessAttempt.logicalNodeId, items },
        },
        {
          kind: "agent", id: reassessAttempt.logicalNodeId, workflowDefinitionId: "workflow", order: 2, ownership: round,
          state: { _tag: "running" }, definitionId: "work", name: "Reassess", retry: null, condition: null,
        },
      ],
      dependencies: [], joins: [], budgets: [],
    },
    attempts: [{
      id: attempt.attemptId, logicalNodeId: reassessAttempt.logicalNodeId, workflowDefinitionId: "workflow", definitionId: "work",
      sequence: 1, iteration: 1, resumeRevertCount: 0, provenance: { _tag: "authored" }, ownership: round,
      state: { _tag: "running" }, parentAttemptId: null, conversationId: null, handoff: null,
      priorRetryFeedback: null, item: { id: "p1", goal: "First" },
    }],
  };
}
