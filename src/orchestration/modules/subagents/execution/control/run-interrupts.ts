import type { ConversationMessage } from "../../../../../infra/providers/llm/conversation/conversation-message.js";
import { createTurnCut } from "../../../../session/control/messaging/turn-cut.js";
import type { ConversationTreeWriterController } from "../../../../chat/tree-writer.js";
import { isRuntimeInterruption, type TurnInterruption } from "../../../../session/conversation/turn-end-record.js";
import type { createRunEnd } from "../result/run-end.js";

/** The interrupts of one subagent run. A person's interrupt with their unread message cuts only the turn
 *  (`createTurnCut`). Every other one ends the run as interrupted, and resolves once the run settled. */
export function createRunInterrupts(input: Omit<Parameters<typeof createTurnCut>[0], "interruptRun" | "interruptTurn"> & {
  readonly runEnd: ReturnType<typeof createRunEnd>;
  readonly runner: () => { interruptGeneration?(): boolean } | undefined;
  readonly conversation: Pick<ConversationTreeWriterController, "commitTurnEnd">;
}) {
  const { runEnd, conversation, runSettled } = input;
  // Whether the loop recorded the person's turn end and has not continued since.
  let recorded = false;
  const interruptRun = async (by: TurnInterruption): Promise<boolean> => {
    const interrupted = runEnd.interrupt(by);
    // The runtime's stop goes on after its answer, so a refusal waits for
    // the settlement too and the stop never outruns the completion.
    if (interrupted || isRuntimeInterruption(by)) await runSettled.catch(() => {});
    return interrupted;
  };
  const turnCut = createTurnCut({ ...input, interruptTurn: () => input.runner()?.interruptGeneration?.() === true, interruptRun: () => interruptRun("person") });
  return {
    interrupt: (by: TurnInterruption): Promise<boolean> => by === "person" && runEnd.current.kind === "open" && turnCut.applies ? turnCut.interrupt() : interruptRun(by),
    /** The loop records the turn end of a cut turn. */
    async recordTurnEnd(): Promise<ConversationMessage> {
      const record = await conversation.commitTurnEnd("person");
      recorded = true;
      return record;
    },
    /** The loop parked on a cut. It goes on with the person's message, or the run is interrupted. */
    async parked(): Promise<void> { if (!await turnCut.continues()) runEnd.interrupt("person"); },
    /** The loop left its park, or a new run of the child started. */
    continued(): void {
      recorded = false;
      turnCut.end();
    },
    /** Commits who interrupted the run, unless its cut turn recorded the same person. */
    async commitRunEnd(by: TurnInterruption): Promise<void> { if (by !== "person" || !recorded) await conversation.commitTurnEnd(by); },
  };
}
