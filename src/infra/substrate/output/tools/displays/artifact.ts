import { isRecord } from "../../../../guards/record.js";
import { readJsonValue } from "../../../../providers/llm/json-parse.js";
import { strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** An artifact action runs the Claude engine against claude.ai, so its row is a command whose result it keeps. */
export const artifactDisplay: ToolDisplay = {
  name: "artifact",
  action: "shell_exec",
  displayName: "Artifact",
  isOptimistic: false,
  formatResult: (text) => {
    if (!text.startsWith("{")) return text;
    const result = readJsonValue(text)?.value;
    if (!isRecord(result) || !Array.isArray(result.replies)) return text;
    const lines: string[] = [];
    for (const reply of result.replies) {
      if (!isRecord(reply) || typeof reply.replied !== "boolean") return text;
      const posted = reply.replied ? "Posted" : "Not posted";
      const resolution = reply.resolved === true ? ", resolved" : reply.resolved === false ? ", not resolved" : "";
      const reason = typeof reply.reason === "string" ? `: ${reply.reason}` : "";
      lines.push(`${lines.length + 1}. ${posted}${resolution}${reason}`);
    }
    return lines.join("\n");
  },
  getDetail: (input) => [strField(input, "action"), strField(input, "path") ?? strField(input, "url")].filter(Boolean).join(" ") || null,
};
