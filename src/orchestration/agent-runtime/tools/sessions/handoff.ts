import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { HandoffToolSchema } from "./handoff-tool-schema.js";
import { createHandoffToolCore } from "./handoff-tool.js";
import type { RuntimeTool, ToolContext } from "../types.js";

/** The one input schema every handoff tool shows the model. An agent's output
 *  contract lives in its brief, so every agent of a workflow and every
 *  subagent offers the same tool bytes and shares one prompt-cache prefix; the contract's own
 *  schema still validates and coerces the input (`inputValidationSchema`). */
const HANDOFF_INPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
  },
  additionalProperties: true,
} as const;

const HANDOFF_BASE: Pick<
  RuntimeTool,
  "name" | "action" | "description" | "validatesOwnInput" | "isConcurrencySafe" | "directOnly"
> = {
  name: "handoff",
  action: "handoff_write",
  description: "Submit your result to complete your brief. Pass each field of your handoff instructions as a top-level key of the input. Do NOT wrap the fields in a 'content' or 'json' key.",
  validatesOwnInput: true,
  isConcurrencySafe: false,
  directOnly: "It ends the turn.",
};

/** The handoff tool of one agent. `has` is the tree check that its guideline reads (ARCH-CONTEXT-033). */
export function createHandoffTool(options?: { schema?: HandoffToolSchema | undefined; has?: CapabilityCheck }): RuntimeTool {
  const shell = options?.has?.("bash") ?? true;
  const tool = createHandoffToolCore<ToolContext>({
    ...(options?.schema ? { schema: options.schema } : {}),
    logService: "agent-handoff",
    terminateOnSuccess: true,
    noHandoffMessage:
      "The handoff tool was called but this session has no handoff capture configured; this is a session with a person, not an agent of a workflow. There is no handoff to submit. Respond directly to the user instead.",
    successMessage: "Handoff recorded.",
    failureMessage: (message) => `Failed to record handoff: ${message}. The handoff was NOT submitted; retry the handoff call.`,
  });
  return {
    ...HANDOFF_BASE,
    promptGuidelines: [`Finish reviews and verification before handoff: wait for unfinished work, ${shell ? "act on its results, and stop managed commands that you no longer need" : "and act on its results"}.`],
    inputSchema: HANDOFF_INPUT_SCHEMA,
    ...(tool.inputSchema ? { inputValidationSchema: tool.inputSchema } : {}),
    prepareAdmission: (input) => tool.prepareAdmission(input),
    execute: tool.execute,
  };
}

export const handoffDefinition = createHandoffTool();
