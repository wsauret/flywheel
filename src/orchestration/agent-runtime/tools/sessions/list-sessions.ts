import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import { SESSION_RELATIONS } from "../../../../infra/substrate/events/chat-input-schema.js";
import type { SessionListing, SessionMessaging } from "../../../session/control/messaging/session-messaging.js";
import { completedWorkflowAgents } from "../../../session/metadata/workflow-membership.js";
import type { AdvertisedTool, RuntimeTool, ToolResult } from "../types.js";

export const LIST_SESSIONS_TOOL_NAME = "list_sessions";

const listsSources = (has: CapabilityCheck) => has("workflow") && has("subagent") && has("type:general");

function row(listing: SessionListing): string {
  const membership = listing.workflowMembership;
  const workflow = membership ? ` | workflow ${membership.workflowId} attempt ${membership.attemptId}` : "";
  return `- ${listing.id} | ${listing.target} | ${listing.kind} | ${listing.owningChat ? `chat ${listing.owningChat}` : listing.relation} | ${listing.state} | ${listing.name}${workflow}`;
}

/** The advertised form of the list_sessions tool. It names no messaging
 *  authority, so an agent without one advertises the same bytes. It names
 *  workflows only while the tree check `has` holds the workflow tool; the
 *  rows still list a workflow that runs. */
export const listSessionsToolDefinition = (has: CapabilityCheck): AdvertisedTool => ({
  name: LIST_SESSIONS_TOOL_NAME,
  action: "ui_meta",
  description: `List message targets that you did not start: your parent, sibling sessions, ${has("workflow") ? "other running sessions of this project, and discoverable workflows" : "and other running sessions of this project"}.${listsSources(has) ? " Also lists your completed workflow agents as sources for a new subagent, not message targets." : ""}`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  isConcurrencySafe: true,
});

export function createListSessionsTool(sessions: SessionMessaging, has: CapabilityCheck = () => true): RuntimeTool {
  return {
    ...listSessionsToolDefinition(has),
    async execute(_input, context): Promise<ToolResult> {
      if (!context.sessionId) return { content: "list_sessions runs only in a session.", outcome: "error" };
      const rows = [...await sessions.list(context.sessionId)]
        .sort((left, right) => SESSION_RELATIONS.indexOf(left.relation) - SESSION_RELATIONS.indexOf(right.relation) || left.id.localeCompare(right.id));
      const sources = context.projectionReader && listsSources(has) ? await completedWorkflowAgents(context.projectionReader, context.sessionId) : [];
      if (rows.length === 0 && sources.length === 0) return { content: `No other session${has("workflow") ? " or workflow" : ""} of this project is reachable.`, outcome: "ok" };
      const lines = rows.length ? ["id | target | kind | relation or owning chat | state | name | membership", ...rows.map(row)] : [];
      if (sources.length) {
        lines.push("Completed workflow agents for a new subagent only (not message targets):");
        for (const source of sources) lines.push(`- workflow_agent_session_id: ${source.sessionId} | ${source.name} | workflow ${source.workflowId} attempt ${source.attemptId}`);
      }
      return { content: lines.join("\n"), outcome: "ok" };
    },
  };
}
