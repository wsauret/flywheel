import { normalizeShellSummary } from "../../../../../infra/substrate/output/tools/shell-summary.js";
import { toolIdentity } from "../../../../module-contract/module-catalog.js";

interface ToolInput {
  [key: string]: unknown;
}

type Outcome = "done" | "error" | "interrupted";

export interface SubagentTurnLogObserver {
  recordToolUse(toolUseId: string, toolName: string, input: ToolInput): void;
  recordToolResult(toolUseId: string, outcome: Outcome): void;
}

export interface SubagentTurnLog extends SubagentTurnLogObserver {
  appendTo(message: string): string;
}

const RECENT_CALLS = 12;

/** Keep only the most recent tool outcomes. The child's transcript owns the
 *  full inputs and outputs, including commands that have no summary. */
export function createSubagentTurnLog(): SubagentTurnLog {
  const calls: Array<{ id: string; name: string; detail: string | undefined; status: Outcome | "pending" }> = [];
  let omitted = 0;
  return {
    recordToolUse(id, presentedName, input) {
      const name = toolIdentity(presentedName);
      const detail = name === "bash" ? input.summary : input.path;
      calls.push({ id, name, detail: normalizeShellSummary(detail), status: "pending" });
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
        lines.push(`- ${name} (${status})${detail ? `: ${detail}` : ""}`);
      }
      return lines.join("\n");
    },
  };
}
