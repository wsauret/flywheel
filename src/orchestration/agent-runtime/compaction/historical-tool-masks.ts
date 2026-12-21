import type { ContentBlock, ConversationMessage, UnknownFields } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { DELIVERY_CONFIRMATION } from "../../../infra/substrate/output/notify/delivery-confirmation.js";
import { editInputEntries } from "../../../infra/substrate/file-mutations/file-edit/edit-input.js";
import type { PromptStaleMasking } from "../../session/runtime-facts/provider-request-audit-types.js";

type ToolResultMessage = Extract<ConversationMessage, { kind: "toolResult" }>;
type ToolUseBlock = Extract<ContentBlock, { type: "tool_use" }>;

/** Reproduce the bytes covered by a historical prompt hash (ARCH-CONTEXT-011).
 *  The recorded IDs decide what changed. Earlier records have no input IDs. */
export function replayHistoricalToolMasks(messages: readonly ConversationMessage[], mask: PromptStaleMasking, edits: "batch" | "single" = "batch"): ConversationMessage[] {
  const resultIds = new Set(mask.maskedToolUseIds);
  const inputIds = new Set(mask.maskedToolUseInputIds);
  const calls = buildToolUseIndex(messages);
  return messages.map((message, index) => {
    // Providers could reuse an ID on a later turn. The recorded cutoff counts messages, not calls.
    if (index >= mask.cutoffIndex) return message;
    if (message.kind === "assistant" && Array.isArray(message.content) && inputIds.size > 0) {
      const content = message.content.map((block) =>
        block.type === "tool_use" && inputIds.has(block.id) ? maskedToolUseInput(block, edits) : block);
      return { ...message, content };
    }
    if (message.kind !== "toolResult" || !resultIds.has(message.toolUseId) || message.isError || message.interrupted) return message;
    const placeholder = placeholderText(message, calls.get(message.toolUseId));
    const content: ToolResultMessage["content"] = [{ type: "text", text: placeholder }];
    const confirmation = message.content.find((part) => part.type === "text" && part.text === DELIVERY_CONFIRMATION);
    if (confirmation) content.push(confirmation);
    return { ...message, content };
  });
}

// An input ID identifies the call, not the individual fields. The old renderer
// retained short fields and counted UTF-16 code units even in its size labels.
const INPUT_FIELDS = new Map([
  ["write", ["content"]],
  ["edit", ["old_string", "new_string"]],
  ["apply_patch", ["input"]],
]);

// A repeated ID did not make an exempt write eligible in the old writer.
const REFERENCE_FILES = new Set(["AGENTS.md", "CLAUDE.md", "CONVENTIONS.md", "README.md", "SKILL.md", "package.json", "tsconfig.json", "biome.json"]);
const REFERENCE_PATHS = ["docs/adrs/", "docs/product-intent/", "docs/architecture", "docs/elegance.md", "docs/terminology.md"];
function referenceFile(path: unknown): boolean {
  return typeof path === "string" && (REFERENCE_FILES.has(path.split("/").pop() ?? path) || REFERENCE_PATHS.some((part) => path.includes(part)));
}

function maskedToolUseInput(block: ToolUseBlock, edits: "batch" | "single"): ToolUseBlock {
  const fields = INPUT_FIELDS.get(block.name);
  if (!fields || referenceFile(block.input.path) || (Array.isArray(block.input.files) && block.input.files.some(referenceFile))) return block;
  const replaceFields = (source: Readonly<UnknownFields>, prefix = "") => {
    const target = { ...source };
    for (const field of fields) {
      const value = target[field];
      if (typeof value !== "string" || value.length < 120) continue;
      target[field] = `[stale-masked ${block.name}.${prefix}${field}] (${countLines(value)} lines, ${formatSize(value.length)}); input masked as stale, read the file for its current contents`;
    }
    return target;
  };
  const input = replaceFields(block.input);
  if (edits === "batch" && block.name === "edit" && input.edits !== undefined) {
    input.edits = editInputEntries(input).map((entry, index) => replaceFields(entry, `edits.${index}.`));
  }
  return { ...block, input };
}

function placeholderText(message: ToolResultMessage, toolUse: ToolUseBlock | undefined): string {
  const text = message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const imageCount = message.content.filter((part) => part.type === "image").length;
  const meta = [`${countLines(text)} lines`, formatSize(text.length), ...(imageCount > 0 ? [`${imageCount} images`] : [])];
  const name = toolUse?.name ?? "tool";
  const handle = recoverHandle(toolUse);
  return `[stale-masked ${name}]${handle} (${meta.join(", ")}); result masked as stale, re-run the tool if needed`;
}

/** The most informative argument for re-invoking the tool, single-line, capped. */
function recoverHandle(toolUse: ToolUseBlock | undefined): string {
  if (!toolUse) return "";
  for (const key of ["command", "path", "pattern", "query", "url"]) {
    const value = toolUse.input[key];
    if (typeof value === "string" && value.length > 0) {
      return ` ${key}=${value.replace(/\s+/g, " ").slice(0, 80)}`;
    }
  }
  return "";
}

function buildToolUseIndex(messages: ReadonlyArray<ConversationMessage>): Map<string, ToolUseBlock> {
  const index = new Map<string, ToolUseBlock>();
  for (const message of messages) {
    if (message.kind !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") index.set(block.id, block);
    }
  }
  return index;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return lines;
}

/** Deterministic size string; must not depend on locale or time. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
