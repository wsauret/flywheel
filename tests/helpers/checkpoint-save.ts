import type { ProviderStreamEvent } from "../../src/orchestration/agent-runtime/llm/types.js";

/** The calls of one response that saves each section that a save round owes when no list section holds saved entries,
 *  so the round ends with it. The first call has `id` and writes `currentState`. */
export function completeSave(currentState = "saved", id = "save"): Extract<ProviderStreamEvent, { kind: "tool_use" }>[] {
  return Object.entries({ currentState, openQuestions: "None.", nextStep: "Continue.", workingNotes: "None." }).map(([section, value], index) => ({
    kind: "tool_use", toolCall: { id: index === 0 ? id : `${id}-${section}`, name: "checkpoint_replace", input: { section, value } },
  }));
}
