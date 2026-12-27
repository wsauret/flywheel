import { locatedShellSummary, normalizeShellSummary } from "../../../../../infra/substrate/output/tools/shell-summary.js";
import { truncateUtf8Prefix } from "../../../../../infra/substrate/output/text/truncate-output.js";
import type { ToolOutcome } from "../../../../../infra/substrate/runtime-facts/tool-outcome.js";
import { redactSecrets } from "../../../../../infra/redact-secrets.js";
import { toolIdentity } from "../../../../module-contract/module-catalog.js";

interface ToolInput {
  [key: string]: unknown;
}

function pathDetail(path: unknown): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  const masked = redactSecrets(path);
  const prefix = truncateUtf8Prefix(masked, 256);
  const literal = /[\s"\\\p{Cc}]/u.test(prefix) ? JSON.stringify(prefix) : prefix;
  return prefix === masked ? literal : `${literal}…`;
}

export interface SubagentTurnLogObserver {
  recordToolUse(toolUseId: string, toolName: string, input: ToolInput): void;
  recordToolResult(toolUseId: string, outcome: ToolOutcome): void;
}

export interface SubagentTurnLog extends SubagentTurnLogObserver {
  appendTo(message: string): string;
}

const RECENT_CALLS = 12;

/** Keep only the most recent tool outcomes. The child's transcript owns the
 *  full inputs and outputs, including commands that have no summary. */
export function createSubagentTurnLog(): SubagentTurnLog {
  const calls: Array<{ id: string; name: string; detail: string | undefined; status: ToolOutcome | "pending" }> = [];
  let omitted = 0;
  return {
    recordToolUse(id, presentedName, input) {
      const name = toolIdentity(presentedName);
      const detail = name === "bash" ? locatedShellSummary(normalizeShellSummary(input.summary), input.needs_this_computer === true) : pathDetail(input.path);
      calls.push({ id, name, detail, status: "pending" });
      if (calls.length > RECENT_CALLS) {
        calls.shift();
        omitted++;
      }
    },
    recordToolResult(id, outcome) {
      const call = calls.findLast((entry) => entry.id === id);
      if (call) call.status = outcome;
    },
    appendTo(message) {
      if (!calls.length) return message;
      const lines = [message, "", "Tool calls:"];
      if (omitted) lines.push(`(${omitted} earlier calls omitted)`);
      for (const { name, detail, status } of calls) {
        lines.push(`- ${name} (${status === "ok" ? "done" : status})${detail ? `: ${detail}` : ""}`);
      }
      return lines.join("\n");
    },
  };
}
