import { isRecord } from "../../../../guards/record.js";
import { readJsonValue } from "../../../../providers/llm/json-parse.js";
import { strField, type ToolInput } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";
import { declaredWebCall, declaredWebOperation, WEB_OPERATION_KINDS, type WebOperationKind } from "../web-call.js";

/** The operations of one list. A recorded call keeps what the model sent, which can be the list or an entry as JSON
 *  text, or one entry without its list. Dispatch reads each of these before the call runs. */
function operations(value: ToolInput[string]): readonly ToolInput[] {
  const list = typeof value === "string" ? readJsonValue(value)?.value : value;
  return (Array.isArray(list) ? list : [list])
    .map((entry: unknown) => typeof entry === "string" ? readJsonValue(entry)?.value : entry)
    .filter(isRecord);
}

/** The host and path of a web address, or undefined for any other text. */
function address(text: string): string | undefined {
  const url = /^https?:\/\//i.test(text) ? URL.parse(text) : null;
  return url ? `${url.host}${url.pathname === "/" ? "" : url.pathname}` : undefined;
}

/** What one operation does, in words. `stated` is the title or the URL that the result states for its page. Undefined
 *  when the input does not name the operation yet. */
function operationText(kind: WebOperationKind, operation: ToolInput, stated: string | undefined): string | undefined {
  if (kind === "search_query") {
    const query = strField(operation, "q");
    return query ? `Search "${query}"` : undefined;
  }
  const ref = strField(operation, "ref_id");
  if (!ref) return undefined;
  const page = stated === undefined ? address(ref) ?? "a search result" : address(stated) ?? stated;
  switch (kind) {
    case "open": return `Open ${page}`;
    case "find": {
      const pattern = strField(operation, "pattern");
      return pattern ? `Find "${pattern}" in ${page}` : undefined;
    }
    // The reference names the page that holds the link. Only the result states the page behind it.
    case "click": return stated === undefined ? "Follow a link" : `Follow a link to ${page}`;
  }
}

/** A row names the first operation and counts the others (PI-INTERACTION-222). */
export const webDisplay: ToolDisplay = {
  name: "web",
  action: "search",
  displayName: "Web",
  isOptimistic: false,
  getPresentation: (input, _executionCwd, context) => {
    const call: ToolInput = declaredWebCall(input) ?? input;
    const [first, ...further] = WEB_OPERATION_KINDS.flatMap((kind) =>
      operations(call[kind]).flatMap((operation) => operationText(kind, declaredWebOperation(kind, operation), context?.targetDescription) ?? []));
    if (first === undefined) return "input_not_ready";
    return { name: "Web", detail: further.length === 0 ? first : `${first} +${further.length} more` };
  },
};
