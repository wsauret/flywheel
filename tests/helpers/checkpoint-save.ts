import type { ProviderStreamEvent } from "../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationCheckpointOwner } from "../../src/orchestration/session/conversation-records/conversation-checkpoint.js";

type CheckpointSave = Parameters<ConversationCheckpointOwner["save"]>[0];

/** The input of one save that keeps the design intent and writes `working` over an empty working state. */
export function checkpointSave(working: Partial<CheckpointSave> = {}): CheckpointSave {
  return { designIntent: null, currentState: "", openQuestions: "", nextStep: "", workingNotes: "", relevantSkills: [], references: [], ...working };
}

/** The one call that saves the checkpoint and so ends a save round. */
export function completeSave(currentState = "saved", id = "save"): Extract<ProviderStreamEvent, { kind: "tool_use" }>[] {
  return [{ kind: "tool_use", toolCall: { id, name: "checkpoint_save", input: checkpointSave({ currentState }) } }];
}
