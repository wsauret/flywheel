/**
 * The short form of a rarely used tool (ARCH-CONTEXT-038): its real name, one line, and an open object schema that
 * states only the name and type of each input. The planner gives a tool this form once per tree, so every agent and request of the tree sends the same tool bytes. The
 * tool's full contract, which is its description, guidelines, examples, and schema, reaches the model only as the
 * result of a call to the tool (ARCH-TOOLS-058).
 */

import type { AdvertisedTool, RuntimeTool } from "../types.js";
import { compiledSchema, type SchemaNode } from "../input/validate-input.js";

/** The short schema of each tool schema. A plan that builds a tool again keeps the tool's schema object, so its short
 *  form keeps one schema object too, and a request reuses the bytes that it materialized from that object. */
const shortSchemas = new WeakMap<object, RuntimeTool["inputSchema"]>();

/** The type of one input and of its list items, without descriptions, members, or limits. Each object states that it is
 *  open, because the Google Antigravity engine closes an object that does not. A list keeps its item type, because some
 *  endpoints refuse a list without one. An input that declares no type states none. */
function typeOnly({ branches, types, type, enum: members, items }: SchemaNode): RuntimeTool["inputSchema"] {
  if (branches) return { anyOf: branches.map(typeOnly) };
  if (types) return { type: types };
  switch (type) {
    case "object": return { type, additionalProperties: true };
    case "array": return { type, items: typeOnly(items ?? {}) };
    case undefined: return members?.every((member) => typeof member === "string") ? { type: "string" } : {};
    default: return { type };
  }
}

/** One `type: "object"` root that names each input with its type and admits any further argument (ARCH-TOOLS-003).
 *  Dispatch validates a call against the full schema, which the short form keeps as its validation schema. */
function shortSchema(schema: RuntimeTool["inputSchema"]): RuntimeTool["inputSchema"] {
  let short = shortSchemas.get(schema);
  if (short === undefined) {
    const inputs = Object.entries(compiledSchema(schema).properties ?? {});
    short = { type: "object", properties: Object.fromEntries(inputs.map(([name, input]) => [name, typeOnly(input)])), additionalProperties: true };
    shortSchemas.set(schema, short);
  }
  return short;
}

const CONTRACT_HINT = "Call with {} to read its full contract first.";

/** Render the full definition for a contract read or a tool-specific input correction. */
export function renderToolContract(tool: AdvertisedTool): string {
  const guidelines = [...tool.promptGuidelines ?? [], ...tool.livePromptGuidelines?.() ?? []];
  return [
    `Contract of the ${tool.name} tool. It holds for the rest of this context: call ${tool.name} again with arguments that match it.`,
    tool.description,
    ...guidelines.length > 0 ? [`Guidelines:\n${guidelines.map((guideline) => `- ${guideline}`).join("\n")}`] : [],
    ...tool.promptExamples ? [`Examples:\n${tool.promptExamples}`] : [],
    ...tool.contractReference ? [tool.contractReference()] : [],
    `Input schema: ${JSON.stringify(tool.inputSchema)}`,
  ].join("\n\n");
}

/** The names of the inputs that every call of a tool with `schema` must send. A model that calls without reading the
 *  contract otherwise guesses them, and dispatch refuses the guessed call. */
function requiredInputs(schema: RuntimeTool["inputSchema"]): string {
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  return required.length > 0 ? ` Required inputs: ${required.join(", ")}.` : "";
}

/** `tool` in its short form with `summary` as its one line. Its guidelines and examples leave the system prompt and
 *  render only in its contract. The line and the contract state the advertised schema, which can require more than
 *  validation does, as the shell's summary is (ARCH-TOOLS-063); dispatch validates against the accepting schema. */
export function shortFormTool<Tool extends AdvertisedTool>(tool: Tool, summary: string): Tool {
  const schema = tool.inputValidationSchema ?? tool.inputSchema;
  return {
    ...tool,
    description: `${summary}${requiredInputs(tool.inputSchema)} ${CONTRACT_HINT}`,
    promptGuidelines: undefined,
    livePromptGuidelines: undefined,
    promptExamples: undefined,
    contractReference: undefined,
    inputSchema: shortSchema(tool.inputSchema),
    inputValidationSchema: schema,
    shortForm: true,
    contract: () => renderToolContract(tool),
  };
}
