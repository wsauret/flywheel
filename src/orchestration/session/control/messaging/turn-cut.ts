import { Log } from "../../../../infra/diagnostics/log.js";
import type { EmitFn } from "../../../../infra/substrate/events/event-bus.js";
import { interruptedLabel } from "../../../../infra/substrate/output/run-labels.js";
import type { SessionFactWriter } from "../../persistence/session-fact-writer.js";

const log = Log.create({ service: "turn-cut" });

/** What a turn cut reads and holds of its agent's input queue. */
interface TurnCutQueue {
  /** Whether a person's message waits unread, or a message of a sender not known yet is being saved. */
  readonly expectsHuman: boolean;
  /** Whether a person's message waits unread, or arrived from the saves that were pending at the call. */
  receivesHuman(): Promise<boolean>;
  holdForPark(): void;
  releaseHold(): void;
}

export type TurnCut = ReturnType<typeof createTurnCut>;

/** A person's interrupt of a subagent or of one workflow agent that has their unread message (ARCH-SESSIONS-060). It
 *  cuts only the turn: the loop records the turn end, parks, and continues at once with the message, so the run keeps its
 *  slot, environment, commands and children. Every other interrupt is the run's own. The park decides again
 *  (`continues`), because a message that was still being saved at the cut can be refused or come from another session. */
export function createTurnCut(input: {
  /** The agent's own session, which shows the cut at once. Its parent's card shows nothing, because the agent works on. */
  readonly session: { readonly sessionId: string; readonly emit: EmitFn; readonly eventWriter: Pick<SessionFactWriter, "openInterruptWindow"> };
  readonly runId: string;
  readonly queue: TurnCutQueue;
  /** Cuts the turn of the live loop. False when no loop runs, such as before the agent has its slot and environment. */
  readonly interruptTurn: () => boolean;
  /** Ends a pause between two runs of the agent, so the next one reads the message now. */
  readonly endPause: () => void;
  /** Interrupts the run, when no message of the person came and no turn was cut. */
  readonly interruptRun: () => boolean | Promise<boolean>;
  readonly runSettled: Promise<unknown>;
}) {
  const { queue, runId, session: { sessionId, emit, eventWriter } } = input;
  const settled = input.runSettled.then(() => {}, () => {});
  let cut: PromiseWithResolvers<void> | undefined;
  /** Cuts the turn that runs now, unless a cut still unwinds: a second press has nothing more to cut. */
  const cutTurn = (): Promise<void> | undefined => {
    if (!cut && input.interruptTurn()) {
      cut = Promise.withResolvers();
      queue.holdForPark();
      log.info("an interrupt cut only the turn, for the person's message", { sessionId, runId });
      eventWriter.openInterruptWindow(Promise.race([cut.promise, settled]));
      emit("agent.turn.interrupted", { sessionId, data: {} });
      // The live transcript reads no turn end from the store, so it gets the row of the record here, as a chat's does.
      emit("agent.system_message.recorded", { sessionId, data: { message: interruptedLabel("person"), level: "info" } });
    }
    return cut && Promise.race([cut.promise, settled]);
  };
  return {
    /** Whether the loop has not continued from a cut yet. */
    get active(): boolean { return cut !== undefined; },
    /** Whether a person's interrupt now is for the turn, not the run. */
    get applies(): boolean { return cut !== undefined || queue.expectsHuman; },
    /** Resolves once the agent goes on with the message, or its run settled. Call it only while `applies`. */
    async interrupt(): Promise<boolean> {
      const running = cutTurn();
      if (running) {
        await running;
        return true;
      }
      if (!await queue.receivesHuman()) return input.interruptRun();
      // A turn can start without the message while the message is being saved.
      const started = queue.expectsHuman ? cutTurn() : undefined;
      if (started) {
        await started;
        return true;
      }
      // No turn runs, so the first request of the next one reads the message, or a turn that started read it.
      log.info("an interrupt left the wait for the next turn, which reads the person's message", { sessionId, runId });
      input.endPause();
      return true;
    },
    /** Whether the loop that parked on the cut continues with a message. Otherwise its owner interrupts the run. */
    continues: (): Promise<boolean> => queue.receivesHuman(),
    /** The loop continued, a new run started, which takes the message of one that ended before it parked, or the cut
     *  became an interrupt of the run. */
    end(): void {
      queue.releaseHold();
      cut?.resolve();
      cut = undefined;
    },
  };
}
