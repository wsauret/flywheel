import type { ToolInput } from "./detail-helpers.js";
import { visibleInput } from "./invocation-body.js";
import { previewText } from "../../runtime-facts/content-evidence.js";
import type { DetailToolDisplay } from "./types.js";

type RequiredFields = "name" | "action" | "displayName" | "getDetail";

type DisplayDef = Pick<DetailToolDisplay, RequiredFields> & Partial<Omit<DetailToolDisplay, RequiredFields>>;

/**
 * Apply defaults for an explicit ToolDisplay declaration. The registry caller uses
 * this for fallback synthesis; per-tool display contracts call it directly.
 */
export function buildDisplay(def: DisplayDef): DetailToolDisplay {
  return {
    isOptimistic: false,
    preservesResultContent: true,
    ...def,
  };
}

export function defaultDetailFromInput(raw: ToolInput): string | null {
  const input = visibleInput(raw);
  for (const val of [input.subject, input.description, ...Object.values(input)]) {
    if (typeof val === "string" && val.length > 0) return previewText(val);
  }
  return null;
}
