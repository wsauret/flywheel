import { assertNever } from "../../../../infra/guards/assert-never.js";
import type { PromptKind } from "./system-prompt.js";
import type { AgentPurpose } from "../../types.js";
import type { CheckpointRole } from "../../../../infra/definitions/agent-assets/session-notes.js";

export function promptKindForPurpose(purpose: AgentPurpose): PromptKind {
  switch (purpose.kind) {
    case "interactive-chat":
    case "chat-learning-review":
    case "chat-side-call":
    case "chat-routing-benchmark":
      return "chat";
    case "workflow-agent":
    case "workflow-follow-up":
      return "workflow-agent";
    case "headless-task":
    case "unattended-chat":
    case "learning-review-audit":
    case "session-title":
    case "subagent-failure-summary":
      return "headless";
    case "persona-benchmark":
      return "subagent";
    case "subagent":
      return purpose.renderAs;
    default:
      return assertNever(purpose);
  }
}

/** A subagent and a workflow agent inherit the user's design intent from their launch, so their checkpoint holds only
 *  saved working state. Every other purpose is a root conversation (PI-AGENT-151). */
export function checkpointRoleForPurpose(purpose: AgentPurpose): CheckpointRole {
  switch (purpose.kind) {
    case "subagent":
    case "workflow-agent":
    case "workflow-follow-up":
      return "child";
    case "interactive-chat":
    case "unattended-chat":
    case "chat-learning-review":
    case "chat-side-call":
    case "chat-routing-benchmark":
    case "headless-task":
    case "learning-review-audit":
    case "session-title":
    case "subagent-failure-summary":
    case "persona-benchmark":
      return "root";
    default:
      return assertNever(purpose);
  }
}
