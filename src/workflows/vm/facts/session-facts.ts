import { Schema } from "effect";
import { createFactParser, factDescriptors } from "../../../infra/substrate/facts/event-registry.js";
import { DefinitionProvenanceFactSchemas } from "../../provenance/definition-provenance-facts.js";
import { HandoffFactSchemas } from "../../output-contract/facts.js";
import { MemoryFactSchemas } from "../../learning/memory/memory-facts.js";
import { WorkflowContextFactSchemas } from "../../context-bundle/context-facts.js";
import { WorkflowQueueFactSchemas } from "../../view/view-facts.js";
import { WorkflowRunFactSchemas } from "../../run/run-facts.js";
import { SessionRuntimeFactSchemas } from "../../../infra/substrate/runtime-facts/runtime-fact-parser.js";
import { SESSION_RUNTIME_FACT_DEFINITIONS } from "../../../infra/substrate/runtime-facts/runtime-fact-types.js";
import { WorkflowControlFactSchemas } from "../../control-facts/family.js";

const WorkflowSessionFactSchemas = [
  ...SessionRuntimeFactSchemas.filter((_schema, index) => {
    const type = SESSION_RUNTIME_FACT_DEFINITIONS[index]?.type
    return type?.startsWith("budget.") || type === "model.usage.measured"
  }),
  ...WorkflowRunFactSchemas,
  ...WorkflowControlFactSchemas,
  ...DefinitionProvenanceFactSchemas,
  ...WorkflowQueueFactSchemas,
  ...WorkflowContextFactSchemas,
  ...HandoffFactSchemas,
  ...MemoryFactSchemas,
] as const;
export const WorkflowSessionFactSchema = Schema.Union(WorkflowSessionFactSchemas);
export const WORKFLOW_SESSION_FACT_DESCRIPTORS = factDescriptors(WorkflowSessionFactSchemas);
const parseWorkflowSessionFactFromRegistry = createFactParser(WorkflowSessionFactSchemas);
export type WorkflowSessionFact = typeof WorkflowSessionFactSchema.Type;

export function parseWorkflowSessionFact(value: unknown): WorkflowSessionFact {
  return parseWorkflowSessionFactFromRegistry<WorkflowSessionFact>(value);
}
