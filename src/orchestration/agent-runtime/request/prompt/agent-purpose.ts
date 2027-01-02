import { assertNever } from "../../../../infra/guards/assert-never.js";
import type { PromptKind } from "./system-prompt.js";
import type { AgentPurpose } from "../../types.js";
import type { RequestPurpose } from "../../../../infra/providers/llm/usage/request-purpose.js";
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
    case "catch-up-summary":
    case "script-model-call":
      return "headless";
    case "persona-benchmark":
      return "subagent";
    case "subagent":
      return purpose.renderAs;
    default:
      return assertNever(purpose);
  }
}

/** Why Flywheel sends the requests of a run beside a conversation's own turns, or undefined for a run that is a
 *  conversation. */
export function requestPurposeOf(purpose: AgentPurpose): RequestPurpose | undefined {
  switch (purpose.kind) {
    case "session-title":
      return "session-title";
    case "catch-up-summary":
      return "catch-up-summary";
    case "chat-learning-review":
    case "learning-review-audit":
      return "learning-review";
    case "chat-side-call":
      return "side-call";
    case "script-model-call":
      return "script-call";
    case "interactive-chat":
    case "unattended-chat":
    case "subagent":
    case "workflow-agent":
    case "workflow-follow-up":
    case "headless-task":
    case "chat-routing-benchmark":
    case "persona-benchmark":
      return undefined;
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
    case "catch-up-summary":
    case "script-model-call":
    case "persona-benchmark":
      return "root";
    default:
      return assertNever(purpose);
  }
}

/** Whether an agent started the run, so that agent's chat publishes what the run changes (PI-AGENT-190). A persona
 *  benchmark measures the prompt that the persona reads as a subagent. */
export function isLaunchedAgent(purpose: AgentPurpose): boolean {
  return purpose.kind === "persona-benchmark" || checkpointRoleForPurpose(purpose) === "child";
}
