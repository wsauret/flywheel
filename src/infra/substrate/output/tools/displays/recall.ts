import { numField, singleLine, strField, type ToolInput } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

function recallDetail(input: ToolInput): string {
  const parts: string[] = [];
  if (strField(input, "action") === "list") parts.push("list sessions");
  const query = singleLine(strField(input, "query"));
  if (query) parts.push(`"${query}"`);
  const expand = input.expand;
  if (Array.isArray(expand) && expand.length > 0) parts.push(`expand ${expand.join(", ")}`);
  const page = numField(input, "page");
  if (page !== undefined && page > 1) parts.push(`page ${page}`);
  const offset = numField(input, "offset");
  const limit = numField(input, "limit");
  if (offset !== undefined) parts.push(`offset ${offset}`);
  if (limit !== undefined) parts.push(`limit ${limit}`);
  const from = input.from;
  if (typeof from === "number" || typeof from === "string") parts.push(`from ${from}`);
  const conversation = singleLine(strField(input, "conversation"));
  if (conversation) parts.push(`in ${conversation}`);
  const scope = strField(input, "scope");
  if (scope === "all" || scope === "project") parts.push(`(scope: ${scope})`);
  return parts.length > 0 ? parts.join(" ") : "recent history";
}

/** A bare recall reads recent history except in the project chat list.
 * Search takes precedence over an implicit range, as in resolveRecallOperation. */
function readsHistory(input: ToolInput): boolean {
  if (strField(input, "query")?.trim()) return false;
  const range = input.from !== undefined || (Array.isArray(input.expand) && input.expand.length > 0);
  if (input.action !== undefined) return input.action === "read" && range;
  return range || input.scope !== "project" || input.conversation !== undefined;
}

export const recallDisplay: ToolDisplay = {
  name: "recall",
  action: "search",
  displayName: "Recall",
  isOptimistic: true,
  getPresentation: (input) => ({
    name: "Recall", detail: recallDetail(input), ...(readsHistory(input) ? { readKind: "history" as const } : {}),
  }),
};
