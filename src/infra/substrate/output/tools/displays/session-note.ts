import { basename } from "node:path";
import { CHECKPOINT_SECTIONS, CHECKPOINT_SECTION_TITLES } from "../../../../definitions/checkpoint-sections.js";
import { isRecord } from "../../../../guards/record.js";
import { readJsonValue } from "../../../../providers/llm/json-parse.js";
import { numField, singleLine, strField, type ToolInput } from "../detail-helpers.js";
import { authoredText } from "../invocation-body.js";
import type { ToolDisplay, ToolPresentationResolution } from "../types.js";
import { readDetail, readDisplay } from "./read.js";

function mutationDisplay(name: string, displayName: string): ToolDisplay {
  return {
    name,
    displayName,
    action: "ui_meta",
    isOptimistic: false,
    invocationBody: (input) => authoredText(strField(input, "content") ?? strField(input, "text")),
    getDetail: (input) => {
      const path = strField(input, "path");
      return path === undefined ? null : singleLine(basename(path));
    },
  };
}

/** A read wraps text as JSON, but an overview is already readable. A
 *  replacement can carry JSON text for a structured section before admission
 *  repairs it. Never decode JSON-looking prose in a plain text section. */
function checkpointText(value: ToolInput["value"]): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    if (typeof value.content === "string" && "nextOffset" in value) return value.content;
    if (typeof value.text === "string") {
      const approved = value.approved === true || value.approved === "true";
      return `${approved ? "Approved" : "Draft"}\n\n${value.text}`;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const lines: string[] = [];
  for (const item of value) {
    if (typeof item === "string") lines.push(`- ${item}`);
    else if (isRecord(item) && typeof item.id === "string" && typeof item.reason === "string") lines.push(`- ${item.id}: ${item.reason}`);
    else return undefined;
  }
  return lines.join("\n");
}

function replacementBody(input: ToolInput) {
  let value = input.value;
  if (input.section === "designIntent" || input.section === "decisions" || input.section === "references" || input.section === "relevantSkills") {
    const parsed = typeof value === "string" ? readJsonValue(value)?.value : value;
    if (input.section === "decisions") {
      const ids = isRecord(parsed) && Array.isArray(parsed.remove) ? checkpointText(parsed.remove) : undefined;
      return authoredText(ids ? `Remove decisions:\n${ids}` : undefined);
    }
    if (input.section === "designIntent") {
      if (isRecord(parsed) && typeof parsed.text === "string") value = parsed;
    } else if (Array.isArray(parsed)) value = parsed;
    else value = [isRecord(parsed) ? parsed : value];
  }
  const text = checkpointText(value);
  return authoredText(text === "" ? `Empty section: ${sectionDetail(input)}` : text);
}

function readCheckpoint(text: string): string {
  const content = checkpointText(readJsonValue(text)?.value);
  return content === "" ? "Empty section" : content ?? text;
}

/** A recorded call can name a section that this build does not know; it shows as written. */
function sectionDetail(input: ToolInput): string | null {
  const section = strField(input, "section");
  if (section === undefined) return null;
  const known = CHECKPOINT_SECTIONS.find((candidate) => candidate === section);
  return known === undefined ? section : CHECKPOINT_SECTION_TITLES[known];
}

/** A root chat writes its design intent outside a save round only at an approval point (PI-AGENT-151), so that
 *  write names itself instead of reading as checkpoint bookkeeping. */
function replacementPresentation(input: ToolInput): ToolPresentationResolution {
  if (input.section === "designIntent") return { name: "Update Design Intent", detail: "" };
  return { name: "Update Checkpoint", detail: sectionDetail(input) ?? "" };
}

// Historical note calls still render after the executable surface moves to checkpoints.
const mutationDisplays = [
  mutationDisplay("note_write", "Write Note"),
  mutationDisplay("note_append", "Append Note"),
];

export const sessionNoteDisplays: readonly ToolDisplay[] = [
  { name: "checkpoint_read", action: "ui_meta", displayName: "Read Checkpoint", isOptimistic: false, formatResult: readCheckpoint, getDetail: sectionDetail },
  { name: "checkpoint_replace", action: "ui_meta", displayName: "Update Checkpoint", isOptimistic: false, invocationBody: replacementBody, getPresentation: replacementPresentation },
  { name: "checkpoint_decide", action: "ui_meta", displayName: "Record Decision", isOptimistic: false, invocationBody: (input) => authoredText(strField(input, "words")), getDetail: (input) => strField(input, "date") ?? null },
  {
    ...readDisplay,
    name: "note_read",
    action: "ui_meta",
    displayName: "Read Note",
    getDetail: (input) => {
      const path = strField(input, "path");
      const file = path === undefined ? null : basename(path);
      const start = numField(input, "start_line");
      const stop = numField(input, "stop_line");
      if (start === undefined && stop === undefined) return readDetail(input, file);
      return singleLine(`${file}:${start ?? ""}-${stop ?? ""}`);
    },
  },
  ...mutationDisplays,
  { name: "note_list", action: "ui_meta", displayName: "List Notes", isOptimistic: false, getDetail: () => null },
  { name: "note_search", action: "ui_meta", displayName: "Search Notes", isOptimistic: false, getDetail: () => null },
];
