import { userMessagesSchema, userMessagesValidationSchema } from "../../session/history/person-words.js";
import { createSubagentDispatch } from "./execution/tool.js";
import { publicationInput } from "./execution/publication.js";
import { MIN_DISPATCH_RATIONALE_LENGTH, subagentDescription } from "./execution/prompts.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import { turnBudgetInputSchema } from "../../../infra/definitions/turn-budget.js";
import type { SubagentDispatchDeps } from "./execution/dispatch/dispatch-deps.js";
import type { AdvertisedTool, RuntimeTool } from "../../agent-runtime/tools/types.js";
import { forwardImagesGuideline, forwardedImagesSchema } from "../../agent-runtime/tools/input/image-source.js";

/** Accepted in every project, so that turning cloud machines on or off changes no tool bytes (ARCH-CONTEXT-018,
 *  ARCH-CONTEXT-044). It has no description, because it matters only while the project's agents run on cloud machines:
 *  the `cloud-agents` module explains it in the prompt exactly then. */
const needsThisComputerSchema = { type: "boolean" } as const;

// The tool only dispatches: `process` controls a child after its launch.
// The dispatcher's central validator reports missing fields and types from
// this schema; validateDispatchInput enforces what a schema cannot state.
// Its text renders from the tree check `has`, so every agent of a tree reads
// the same bytes. `fork` copies the dispatcher as the general agent does, so
// the schema offers it only while `has` offers the general agent; a closed
// schema then refuses a `fork` field (ARCH-CONTEXT-033).
function subagentInputSchema(has: CapabilityCheck) {
  return {
    type: "object",
    properties: {
      persona: {
        type: "string",
        description: "Put first. One agent type from the Subagents catalog. If none fits, do the work directly.",
      },
      description: {
        type: "string",
        description: "3 to 5 words that say what the subagent finds out or does, such as 'Judge compaction harm, part 2'. Never only IDs, file names or a number.",
      },
      rationale: {
        type: "string",
        minLength: MIN_DISPATCH_RATIONALE_LENGTH,
        description: "One or two sentences: the question this dispatch answers, why its result should not fill your own context, and the alternatives you considered.",
      },
      prompt: {
        type: "string",
        minLength: 1,
        description: "The task brief.",
      },
      user_messages: userMessagesSchema,
      ...has("type:general") ? {
        fork: {
          type: "boolean",
          description: "Copy your conversation into the child, so 'prompt' is only a directive. It re-sends your full context as input tokens: fork only when the task needs that context.",
        },
      } : {},
      ...has("type:general") && has("workflow") ? {
        workflow_agent_session_id: {
          type: "string",
          minLength: 1,
          description: "Copy the conversation of a completed agent from a workflow you launched. Use its session id from list_sessions, not the workflow id. This starts a separate assignment with the new persona's tools and leaves the workflow unchanged. Do not combine with fork: true.",
        },
      } : {},
      cwd: {
        type: "string",
        description: "Child working directory; a relative path resolves from yours.",
      },
      images: forwardedImagesSchema("the child"),
      ...has("persona:ship") ? { publication: publicationInput } : {},
      max_llm_calls: turnBudgetInputSchema("The child's LLM-call budget, or 'none' for no limit. Default: its persona's."),
      needs_this_computer: needsThisComputerSchema,
    },
    required: ["persona", "rationale", "prompt", "user_messages"],
  }
}

const subagentPromptGuidelines = (has: CapabilityCheck): string[] => [
  "Delegate when a task would need 3+ lookups, spans 2+ subsystems you have not read yet, or its intermediate output is not worth keeping in your context. Do not delegate work a single lookup would cover.",
  has("type:general")
    ? "A question about what an external service returns, which endpoints exist, or how a dependency or the runtime behaves is not a lookup: it needs an experiment against the real thing, which a read-only agent cannot run. Run it inline or dispatch general."
    : "A question about what an external service returns, which endpoints exist, or how a dependency or the runtime behaves is not a lookup: it needs an experiment against the real thing, which a read-only agent cannot run. Run it inline.",
  "Do not also investigate a question that you delegated, except to check an audit or a review independently and reconcile both results.",
  "After dispatching, continue independent work. Never fill the gap with busywork, re-reading known files, or status chatter.",
  forwardImagesGuideline(has),
]

/** The dispatch tool as the model sees it under the tree check `has`, the same bytes for every agent of the tree. */
export function subagentToolDefinition(has: CapabilityCheck, unattendedChat: boolean): AdvertisedTool {
  const inputSchema = subagentInputSchema(has)
  return {
    name: "subagent",
    action: "task_subagent",
    description: subagentDescription(has, unattendedChat),
    promptGuidelines: subagentPromptGuidelines(has),
    inputSchema,
    inputValidationSchema: userMessagesValidationSchema(inputSchema),
    execution: { mode: "background", traceKind: "subagent", childHasOwnViewport: true },
    // execute() itself only launches and returns a deferCompletion ack; the
    // actual subagent work runs independently with its own stall watchdog.
    isConcurrencySafe: true,
    directOnly: "It starts a child, which reports to a call of your message.",
  }
}

export function createSubagentTool(deps: SubagentDispatchDeps, has: CapabilityCheck, unattendedChat: boolean): RuntimeTool {
  const dispatch = createSubagentDispatch(deps);
  // ToolContext structurally satisfies the narrower SubagentContext.
  return subagentToolWith(dispatch.execute, has, unattendedChat);
}

// The guide is adapted from the guide text of opencode `packages/core/src/codemode/agents.ts` at
// 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md).
const scriptAgentGuide = (has: CapabilityCheck): string => `\`await agent(prompt, { persona?, label?, schema?, user_messages?, cwd?, max_llm_calls? })\` in a script runs one subagent and waits for it. It has tools and its own session. It receives your approved Design intent. In \`user_messages\`, list the numbers from \`[user message N]\` for messages and answers relevant to this task. Include possible constraints, skip unrelated topics, and omit the list when none apply. Its prompt covers the five points and follows the evidence rule that the \`subagent\` tool states. It resolves to the subagent's handoff object, whose \`summary\` is its report, or with \`schema\` (a JSON Schema) to the checked value. \`persona\` ${has("type:general") ? "is an agent type, `general` by default" : "names an agent type and is required"}, and \`label\` says in 3 to 5 words what the subagent finds out or does, such as \`Judge compaction harm, part 2\`, never only IDs, file names or a number. The call rejects when the subagent did not finish. The result of a subagent that completed reaches only the script, so return what you need. One that did not complete, or that still runs when the script ends, also reports to the conversation in a notice.

Calls that start before you await one run together, and the rest wait for a free slot. Use \`Promise.allSettled\`, so that one failure does not lose the other results:
\`\`\`js
const settled = await Promise.allSettled(items.map((item) => agent(\`Review \${item.topic}\`, { ${has("type:general") ? "" : "persona, "}label: \`Review \${item.topic}\` })))
return settled.map((r, i) => r.status === "fulfilled" ? { item: items[i].id, report: r.value.summary } : { failed: items[i].id, reason: String(r.reason) })
\`\`\`
Subagents that edit the same files overwrite each other, so give each one its own files. Use agent() when code decides which subagents run and only the combined result matters. ${has("workflow") ? "Use a workflow when a later agent reads an earlier agent's output and the steps must be inspected, resumed or verified. " : ""}Use one direct subagent for one agent's work.`

/** The form of the dispatch tool that only scripts call, as `agent()`. Its calls record as the dispatch tool's, so the
 *  card, the controls and the delivery of a child are the same. */
const SCRIPT_AGENT_DEFINITION: Omit<AdvertisedTool, "description"> = {
  name: "subagent",
  action: "task_subagent",
  inputSchema: {
    type: "object",
    properties: {
      persona: { type: "string" },
      description: { type: "string" },
      prompt: { type: "string", minLength: 1 },
      schema: { type: "object", additionalProperties: true },
      user_messages: userMessagesSchema,
      cwd: { type: "string" },
      max_llm_calls: turnBudgetInputSchema("The child's LLM-call budget, or 'none' for no limit."),
      needs_this_computer: needsThisComputerSchema,
    },
    required: ["persona", "prompt"],
    additionalProperties: false,
  },
  execution: { mode: "background", traceKind: "subagent", childHasOwnViewport: true },
  // The call waits as long as its child runs, and holds none of the turn's tool permits meanwhile. The child has its
  // own stall watchdog.
  gateAdmission: "none",
  unboundedDuration: true,
  isConcurrencySafe: true,
}

/** The script form of the dispatch tool under the tree check `has`, with the given handler behind it. Every agent of the
 *  tree reads the same bytes (ARCH-CONTEXT-018). */
export function scriptAgentWith(execute: RuntimeTool["execute"], has: CapabilityCheck): RuntimeTool {
  return { ...SCRIPT_AGENT_DEFINITION, inputValidationSchema: userMessagesValidationSchema(SCRIPT_AGENT_DEFINITION.inputSchema), description: scriptAgentGuide(has), execute }
}

/** The dispatch tool under the tree check `has` with the given handler behind it. */
export function subagentToolWith(execute: RuntimeTool["execute"], has: CapabilityCheck, unattendedChat: boolean): RuntimeTool {
  return { ...subagentToolDefinition(has, unattendedChat), execute };
}

