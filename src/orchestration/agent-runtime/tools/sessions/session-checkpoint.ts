import { Schema } from "effect";
import { readJsonValue } from "../../../../infra/providers/llm/json-parse.js";
import { CheckpointDecisionSchema, ConversationCheckpointSchema, type ConversationCheckpoint } from "../../../session/persistence/conversation-checkpoint-facts.js";
import { CHECKPOINT_PARTS, CHECKPOINT_SECTIONS } from "../../../../infra/definitions/checkpoint-sections.js";
import { CheckpointSaveSchema, checkpointSectionInputSchema, describeCheckpointSize, renderCheckpointDecisionEntries, renderConversationCheckpoint, type ConversationCheckpointOwner } from "../../../session/conversation-records/conversation-checkpoint.js";
import { TOOL_RESULT_MAX_BYTES } from "../results/truncation.js";
import { coerceToolInput, describeInputRepair } from "../input/coerce-input.js";
import type { ToolInputRepair } from "../../llm/types.js";
import type { AdvertisedTool, RuntimeTool, RuntimeToolInput } from "../types.js";

export type CheckpointToolKind = "read" | "save" | "replace" | "decide";

/** One page of `text` from character `offset`: the most characters whose JSON page fits `budget` bytes, and at least
 *  one, so every page advances. A route with a smaller output cap reads smaller pages, never cut ones. */
function textPage(text: string, offset: number, budget: number): string {
  const characters = Array.from(text);
  const room = budget - Buffer.byteLength(JSON.stringify({ content: "", nextOffset: characters.length }), "utf8");
  let end = offset;
  let bytes = 0;
  for (const character of characters.slice(offset)) {
    bytes += Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if (end > offset && bytes > room) break;
    end += 1;
  }
  return JSON.stringify({ content: characters.slice(offset, end).join(""), nextOffset: end < characters.length ? end : null });
}

const DESCRIPTIONS = {
  read: "Read one section of your checkpoint, or omit section for an overview.",
  save: "Save the working state for the next context window in one call. Use it only when the runtime asks for a save and names it.",
  replace: "Replace the design intent of your checkpoint, or remove decisions from it. Read the section first only when it may hold content you have not seen.",
  decide: "Add one user decision to your checkpoint.",
} satisfies { readonly [Kind in CheckpointToolKind]: string };

const textField = (description: string) => ({ type: "string", description });
const SAVE_PROPERTIES = {
  designIntent: { anyOf: [{ type: "string" }, { type: "null" }], description: "The full text of the design intent, which is saved as a draft. null when the saved design intent is still right. Always null when your design intent comes from your launch." },
  currentState: textField("The task, what is complete, and what remains."),
  openQuestions: textField("Unresolved questions."),
  nextStep: textField("The next action."),
  workingNotes: textField("What you tried, what happened, and why you dropped an approach, when relevant."),
  relevantSkills: {
    type: "array", description: "The exact ID of each entry that still applies to ongoing work, with one short reason. Empty when none applies.",
    items: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id", "reason"], additionalProperties: false },
  },
  references: { type: "array", items: { type: "string" }, description: "Durable entry IDs of recorded history that you already know. Empty when you know none." },
};

/** The advertised form of one checkpoint tool. It names no checkpoint, so an
 *  agent without one advertises the same bytes as an agent that holds one. */
export function checkpointToolDefinition(kind: CheckpointToolKind): AdvertisedTool {
  return {
    name: `checkpoint_${kind}`,
    action: "ui_meta",
    description: DESCRIPTIONS[kind],
    inputSchema: {
      type: "object",
      properties: kind === "read" ? {
        section: { type: "string", enum: [...CHECKPOINT_SECTIONS] },
        offset: { type: "integer", minimum: 0, description: "workingNotes and decisions only: the character offset of a page of the section's text, which for decisions lists them oldest first. Omit for the first page, then pass nextOffset until it is null." },
      } : kind === "save" ? SAVE_PROPERTIES : kind === "decide" ? {
        date: { type: "string", description: "YYYY-MM-DD." },
        words: { type: "string", description: "The user's exact words." },
        replaces: { anyOf: [{ type: "string" }, { type: "null" }], description: "The earlier decision this replaces, or null." },
      } : {
        section: { type: "string", enum: [...CHECKPOINT_PARTS.intent], description: "For decisions, only remove those that no longer apply. Never edit the user's words. Add a decision with checkpoint_decide." },
        value: {
          description: "designIntent: {text, approved} or text alone; decisions: {remove: [IDs from checkpoint_read]} (identical copies go together; an unknown ID cancels the write).",
          anyOf: [
            { type: "string" },
            { type: "object", properties: { remove: { type: "array", minItems: 1, items: { type: "string" } } }, required: ["remove"], additionalProperties: false },
            { type: "object", properties: { text: { type: "string" }, approved: { type: "boolean", description: "True only after the person approved this design intent. Omitted means a draft." } }, required: ["text"], additionalProperties: false },
          ],
        },
      },
      ...(kind === "read" ? {} : { required: kind === "save" ? Object.keys(SAVE_PROPERTIES) : kind === "decide" ? ["date", "words", "replaces"] : ["section", "value"] }),
      additionalProperties: false,
    },
    isConcurrencySafe: kind === "read",
  };
}

/** Creates one tool bound to the agent's own checkpoint. No input can select another conversation. */
export function createCheckpointTool(kind: CheckpointToolKind, owner: ConversationCheckpointOwner): RuntimeTool {
  return {
    ...checkpointToolDefinition(kind),
    ...(kind === "replace" ? { prepareAdmission: prepareSectionValue } : {}),
    async execute(input, context) {
      try {
        if (kind === "read") {
          const section = CHECKPOINT_SECTIONS.find((candidate) => candidate === input.section);
          if (input.section !== undefined && !section) return { content: `section must be one of: ${CHECKPOINT_SECTIONS.join(", ")}.`, outcome: "error" };
          const offset = input.offset ?? 0;
          if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return { content: "offset must be a non-negative safe integer.", outcome: "error" };
          if (input.offset !== undefined && section !== "workingNotes" && section !== "decisions") return { content: "offset is available only for sections workingNotes and decisions.", outcome: "error" };
          const checkpoint = await owner.read();
          if (!checkpoint) return { content: "No checkpoint has been saved.", outcome: "ok" };
          const budget = context.outputByteBudget ?? TOOL_RESULT_MAX_BYTES;
          if (section === "workingNotes") return { content: textPage(checkpoint.workingNotes, offset, budget), outcome: "ok" };
          // Start with the oldest decisions, which a bounded overview omits.
          if (section === "decisions") return { content: textPage(renderCheckpointDecisionEntries(checkpoint.decisions), offset, budget), outcome: "ok" };
          if (section) return { content: JSON.stringify(checkpoint[section]), outcome: "ok" };
          // Every agent loop sets the agent check; only a context built without a request surface lacks it.
          if (!context.capabilities) throw new Error("the checkpoint renders only inside a request that carries the agent capability check");
          const size = `Size: ${describeCheckpointSize(checkpoint)}`;
          return { content: `${renderConversationCheckpoint(checkpoint, context.capabilities, budget - Buffer.byteLength(`\n\n${size}`, "utf8"))}\n\n${size}`, outcome: "ok" };
        }
        const saved = (checkpoint: ConversationCheckpoint) => ({ content: `Checkpoint saved. ${describeCheckpointSize(checkpoint)}`, outcome: "ok" as const });
        if (kind === "decide") return saved(await owner.decide(Schema.decodeUnknownSync(CheckpointDecisionSchema, { onExcessProperty: "error" })(input)));
        if (kind === "save") return saved(await owner.save(Schema.decodeUnknownSync(CheckpointSaveSchema, { onExcessProperty: "error" })(input)));
        const section = CHECKPOINT_PARTS.intent.find((candidate) => candidate === input.section);
        if (!section) return { content: `section must be one of: ${CHECKPOINT_PARTS.intent.join(", ")}.`, outcome: "error" };
        return saved(await owner.replace(section, input.value));
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), outcome: "error" };
      }
    },
  };
}

/** The section, not the tool's broad union, determines how a replacement is read. A design intent sent as JSON text is
 *  read as its object, not saved as draft text. */
async function prepareSectionValue(input: Readonly<RuntimeToolInput>): Promise<{ readonly repair?: { readonly input: RuntimeToolInput; readonly notice: string } }> {
  const section = CHECKPOINT_PARTS.intent.find((candidate) => candidate === input.section);
  if (!section) return {};
  const sectionSchema = section === "designIntent" ? ConversationCheckpointSchema.fields.designIntent : checkpointSectionInputSchema(section);
  if (Schema.is(sectionSchema)(input.value)) return {};
  const repairs: ToolInputRepair[] = [];
  let value: unknown = input.value;
  if (typeof value === "string") {
    const parsed = readJsonValue(value)?.value;
    if (typeof parsed === "object" && parsed !== null) {
      value = parsed;
      repairs.push({ kind: "parsed_value", path: "value", type: Array.isArray(parsed) ? "array" : "object" });
    }
  }
  const schema = Schema.toJsonSchemaDocument(Schema.Struct({ value: sectionSchema })).schema;
  const repaired = coerceToolInput({ value }, schema, repair => repairs.push(repair));
  if (repairs.length === 0 || !Schema.is(checkpointSectionInputSchema(section))(repaired.value)) return {};
  return { repair: { input: { ...input, value: repaired.value }, notice: repairs.map(describeInputRepair).join("\n") } };
}
