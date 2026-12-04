import type { RecallScope } from "../../../../../protocol/transcript/conversation-recall.js";

export const normalizeRecallScope = (scope?: unknown): RecallScope => {
  const lower = typeof scope === "string" ? scope.toLowerCase() : undefined;
  return lower === "all" || lower === "project" ? lower : "lineage";
};
