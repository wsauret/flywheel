import { strField, type ToolInput } from "./detail-helpers.js";

/** The operation lists of a web call, in the order that providers run and report them. The row of a call names the
 *  first operation in this order, and its result names the page of that operation. */
export const WEB_OPERATION_KINDS = ["search_query", "open", "find", "click"] as const;

export type WebOperationKind = (typeof WEB_OPERATION_KINDS)[number];

const operationKeys = {
  search_query: [["query", "q"]],
  open: [["url", "ref_id"], ["line", "lineno"]],
  find: [["url", "ref_id"], ["text", "pattern"]],
  click: [["url", "ref_id"]],
} as const;

/** Read an operation as dispatch and the recorded row do. Leave conflicting and unknown keys for schema validation. */
export function declaredWebOperation(kind: WebOperationKind, entry: ToolInput, renamed?: (from: string, to: string) => void): ToolInput {
  let result = entry;
  for (const [from, to] of operationKeys[kind]) {
    if (!Object.hasOwn(entry, from) || Object.hasOwn(entry, to)) continue;
    const { [from]: value, ...rest } = result;
    result = { ...rest, [to]: value };
    renamed?.(from, to);
  }
  return result;
}

/** The declared form of a call that names its one operation in an `action` field, as models write it before they read
 *  the contract: `{action: "search", query}` or `{action: "open", url}`. Undefined for every other input, one with a
 *  further key included, because its meaning is not clear. The tool converts a live call with this reader, and the row
 *  of a recorded call reads the original input with it. */
export function declaredWebCall(input: ToolInput): { readonly search_query: readonly [{ readonly q: string }] } | { readonly open: readonly [{ readonly ref_id: string }] } | undefined {
  if (Object.keys(input).length !== 2) return undefined;
  const query = strField(input, "query");
  const url = strField(input, "url");
  if (input.action === "search" && query) return { search_query: [{ q: query }] };
  if (input.action === "open" && url) return { open: [{ ref_id: url }] };
  return undefined;
}
