import { readJsonValue } from "../../../providers/llm/json-parse.js";
import type { StringEdit } from "./string-edit.js";

interface EditInput {
  readonly [field: string]: unknown;
}

const EDIT_ENTRY_FIELDS = ["old_string", "new_string", "replace_all"] as const;

function isEditInput(value: unknown): value is EditInput {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads replacement entries for streaming validation and recorded diffs. The list under `edits`
 *  and its entries can be JSON text. A bare object under `edits` counts as one entry.
 *  Recorded diffs also need the single entry beside `path` in earlier calls. */
export function editInputEntries(input: EditInput): readonly EditInput[] {
  const { edits } = input;
  if (edits !== undefined) {
    const value = typeof edits === "string" ? readJsonValue(edits)?.value : edits;
    const list = Array.isArray(value) ? value : isEditInput(edits) ? [edits] : [];
    return list.map((item) => typeof item === "string" ? readJsonValue(item)?.value : item).filter(isEditInput);
  }
  const entry = Object.fromEntries(EDIT_ENTRY_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]));
  return Object.keys(entry).length > 0 ? [entry] : [];
}

/** The string edits of an `edits` list, or undefined when the list is empty or an entry lacks
 *  string text fields or has a replace_all that is not a boolean. */
export function parseStringEdits(entries: unknown): readonly StringEdit[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const edits: StringEdit[] = [];
  for (const entry of entries) {
    if (!isEditInput(entry)) return undefined;
    const { old_string: oldString, new_string: newString, replace_all: replaceAll } = entry;
    if (typeof oldString !== "string" || typeof newString !== "string" || (replaceAll !== undefined && typeof replaceAll !== "boolean")) return undefined;
    edits.push({ oldString, newString, ...(replaceAll === true ? { replaceAll } : {}) });
  }
  return edits;
}
