import { strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** A web request of a script (PI-INTERACTION-241). Its input holds only the names of its headers. Its result states the
 *  status and the size. */
export const fetchDisplay: ToolDisplay = {
  name: "fetch",
  action: "web_search",
  displayName: "Fetch",
  isOptimistic: false,
  getPresentation: (input, _executionCwd, context) => {
    const url = strField(input, "url");
    if (!url) return "input_not_ready";
    const method = strField(input, "method") ?? "GET";
    // The result stands before the address, because a narrow row cuts its end.
    return { name: "Fetch", detail: context?.targetDescription === undefined ? `${method} ${url}` : `${method} (${context.targetDescription}) ${url}` };
  },
};
