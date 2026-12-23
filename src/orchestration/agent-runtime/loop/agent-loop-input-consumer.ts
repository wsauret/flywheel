import { messageInput, type AgentLoopInput, type InputWaitReservation, type TurnParkedContext, type TurnParkState } from "../../../infra/substrate/events/agent-loop-events.js";
import { mergeAbortSignals } from "../../../infra/timing/abort.js";
import { formatRuntimeNotification } from "../../session/control/background-work/runtime-notifications.js";
import { Log } from "../../../infra/diagnostics/log.js";
import type { BackgroundWorkRegistry } from "../../session/control/background-work/background-work.js";
import { armEarlyLook, checkedCommands, NEW_COMMAND_SECONDS, runningCommandFacts, runningCommandQuestion } from "../tools/bash/execution/running-command-check.js";
import type { CurrentTurnInterruption } from "./turn/run-lifecycle.js";
import type { PlannedCompactionOperation } from "../compaction/triggers.js";
import type { TurnHopTracker } from "./turn-hop.js";
import type { OpenWait, PersonWait } from "./agent-loop-state.js";
import { WAIT_EXPIRED_TAG, type WaitExpiry } from "../../session/conversation/turn-end-record.js";

const log = Log.create({ service: "agent-loop" });

interface LoopInputEffects {
  consumeMessage(
    input: Extract<AgentLoopInput, { kind: "message" }>,
    startLogicalTurn: boolean,
    preserveRequestContext: boolean,
  ): "continue" | Promise<"continue">;
  /** Records the continuation of an interrupted turn a person resumed. */
  consumeResume(startLogicalTurn: boolean): Promise<"continue">;
  scheduleCompaction(operation: PlannedCompactionOperation): void;
  canCompact(): boolean;
  refuseCompaction(): void;
  onCompactionContinuation?(): void | Promise<void>;
  /** The wake hop of the session's turn, which each consumed input updates. */
  readonly turnHop?: TurnHopTracker;
}

interface ConsumeLoopInputOptions {
  /** The input starts a new turn of the session: a park takes it after its
   *  turn was answered or a person resumed. The loop's first input needs no
   *  flag, because the loop reads its first hop from its history. */
  readonly startsTurn?: boolean;
  readonly startLogicalTurn?: boolean;
  readonly preserveRequestContext?: boolean;
  readonly compactAfter?: "continue" | "park";
}

/** What the model does when its process wait expires with no question about a running command: the handling of the wait-expired notice. */
const WAIT_EXPIRED_HANDLING = "This wait expired once. Expiry does not stop managed work. Inspect progress or interact if needed. If nothing needs action or a reply, call process(action='wait') again with a fresh remaining-work estimate in soft_timeout seconds and no visible text. Estimate all managed work. Do not send status chatter.";

/** A park's consumption: whether the input starts a new turn of the session
 *  (the park's turn was answered, or a person resumed an interrupted one)
 *  instead of continuing the turn that waits on background work. */
interface ConsumeParkedInputOptions extends ConsumeLoopInputOptions {
  readonly startsTurn: boolean;
}

/** Applies one typed loop input: a message, a Resume, a wake, or a compaction
 *  control. It admits no provider request. The person's message enters the
 *  conversation at once, and the request boundary admits the request that
 *  follows, so model routing and provider evidence never hold a sent message
 *  in its queued state. */
export async function consumeAgentLoopInput(
  input: AgentLoopInput | null | undefined,
  effects: LoopInputEffects,
  options: ConsumeLoopInputOptions = {},
): Promise<"empty" | "continue"> {
  const consumed = input ? await applyLoopInput(input, effects, options) : "empty";
  // A run that starts with no new input reads its hop from its history.
  effects.turnHop?.observe(input, options.startsTurn === true);
  return consumed;
}

async function applyLoopInput(
  input: AgentLoopInput,
  effects: LoopInputEffects,
  options: ConsumeLoopInputOptions,
): Promise<"empty" | "continue"> {
  const startLogicalTurn = options.startLogicalTurn ?? true;
  const preserveRequestContext = options.preserveRequestContext ?? false;
  switch (input.kind) {
    case "wake":
      return "continue";
    case "resume":
      return effects.consumeResume(startLogicalTurn);
    case "hold":
      return "empty";
    case "request-context":
      return effects.consumeMessage(input.input, startLogicalTurn, true);
    case "message":
      return effects.consumeMessage(input, startLogicalTurn, preserveRequestContext);
    case "compact": {
      // This early gate reads the last pinned request surface. The note tools
      // it needs are kernel tools of the runner's notes directory, so a park
      // does not change them. The checkpoint request writes its instruction
      // and checks the gate again on its own surface.
      if (!effects.canCompact()) {
        effects.refuseCompaction();
        return "empty";
      }
      effects.scheduleCompaction(input.source === "idle"
        ? { kind: "idle", after: "park" }
        : { kind: "manual", after: options.compactAfter ?? "continue" });
      await effects.onCompactionContinuation?.();
      return "continue";
    }
  }
}

interface LoopInputWaiterState {
  readonly turnCount: number;
  readonly handoffWritten: boolean;
  /** The loop's open explicit wait. A park on work arms the rest of its
   *  expiry, and the expiry notice states the duration it asked for. */
  readonly wait?: OpenWait;
  /** Present while the turn is the person's: the park is an interrupted one. */
  readonly personWait?: PersonWait;
}

interface LoopInputWaiter {
  readonly runSignal?: AbortSignal;
  readonly providerSessionKey?: string;
  prepareWaitForInput?(signal?: AbortSignal): InputWaitReservation;
  consume(
    input: AgentLoopInput,
    options: ConsumeParkedInputOptions,
  ): Promise<"empty" | "continue">;
  state(): LoopInputWaiterState;
  /** Ends the loop's open wait at its expiry. */
  closeWait?(): void;
  /** The run's background tasks: what a park delivers and what it waits on. */
  readonly backgroundTasks?: Pick<BackgroundWorkRegistry, "awaitedTaskCount" | "processRecords" | "liveCommands" | "readProcessOutput">;
  onTurnParked?(context: TurnParkedContext): void | Promise<void>;
  onTurnResumed?(): void | Promise<void>;
  /** Gives the person the turn, which ends the open wait, and, when
   *  `recordTurnEnd`, records the interrupted turn's end in the tree and in
   *  the loop's history. The waiter calls it once for each interrupt,
   *  whether the interrupt cut a generation or a park that waited on
   *  background work; `state().personWait` reads the result at once. */
  handBack(recordTurnEnd: boolean): Promise<void>;
  /** The run's turn interruption, whose Escape carried from before a
   *  person's hand-back the waiter discards. */
  readonly currentTurn?: Pick<CurrentTurnInterruption, "discardPendingInterrupt">;
  /** Arms one park-owned expiry and returns its cleanup. Seconds bound only the wait. */
  scheduleWaitExpiry?(seconds: number, expire: () => void): () => void;
}

/** The runtime notice that ends a wait at its deadline or for an early look. It
 *  asks about the agent's running commands, with the facts to decide on, and
 *  names the other work still running. */
async function waitExpiredInput({ seconds, deadlineMs }: WaitExpiry, backgroundTasks: LoopInputWaiter["backgroundTasks"]): Promise<AgentLoopInput> {
  const commands = checkedCommands(backgroundTasks);
  const question = runningCommandQuestion(commands);
  const others = backgroundTasks?.processRecords().filter((record) => (record.status === "running" || record.status === "stopping") && !commands.some(({ meta }) => meta.id === record.id)) ?? [];
  const waitedSeconds = seconds - Math.round((deadlineMs - Date.now()) / 1000);
  if (commands.length > 0) log.info("wait ended with commands running", { processIds: commands.map(({ meta }) => meta.id), seconds, waitedSeconds, asked: question !== undefined });
  return messageInput(formatRuntimeNotification({
    tag: WAIT_EXPIRED_TAG,
    fields: [
      ["seconds", String(seconds)],
      ["pending", String(backgroundTasks?.awaitedTaskCount() ?? 0)],
      ["processes", JSON.stringify(others.map((record) => ({
        id: record.id, kind: record.kind, elapsed_seconds: Math.floor((Date.now() - record.startedAtMs) / 1000),
      })))],
    ],
    handling: question === undefined ? WAIT_EXPIRED_HANDLING
      : `${waitedSeconds < seconds ? `This wait ended after ${waitedSeconds} of its ${seconds} seconds, because it opened on work that had run for less than ${NEW_COMMAND_SECONDS / 60} minutes.` : "This wait expired once."} The work still runs. ${question}`,
    ...(backgroundTasks && commands.length > 0 ? { body: await runningCommandFacts(backgroundTasks, commands) } : {}),
  }), { origin: "silent-system", runtimeNotice: true });
}

/** Creates the blocking input consumer that owns park and resume lifecycle
 *  effects. It is the one place an interrupt is recorded: a loop whose
 *  generation was interrupted parks here with `interrupted`, and
 *  a park that waits on background work, which is still the agent's turn, is
 *  interrupted here when its wait signal aborts. Either way the turn end is
 *  recorded once, and the loop parks again until a person's message or
 *  Resume authorizes the next request. */
export function createAgentLoopInputWaiter(input: LoopInputWaiter) {
  return async (
    parkedOnBackgroundWork: boolean,
    waitSignal: AbortSignal | undefined,
    interrupted = false,
  ): Promise<"empty" | "continue"> => {
    if (!input.prepareWaitForInput) return "empty";
    const prepareWaitForInput = input.prepareWaitForInput;
    const expiry = new AbortController();
    let clearExpiry: (() => void) | undefined;
    const waitExpiry = input.state().wait?.expiry;
    // A park whose turn already ended (no background work) has no turn end to record.
    const takeTurnBack = async (recordTurnEnd: boolean): Promise<void> => {
      clearExpiry?.();
      clearExpiry = undefined;
      await input.handBack(recordTurnEnd);
    };
    if (interrupted) await takeTurnBack(true);
    try {
    while (true) {
      const state = input.state();
      // While the turn is the person's only the run's own end cuts the wait:
      // another interrupt has nothing left to cut and records nothing.
      const parkedForPerson = state.personWait !== undefined;
      const activeWaitSignal = parkedForPerson ? input.runSignal : waitSignal;
      const activeBackgroundCount = input.backgroundTasks?.awaitedTaskCount() ?? 0;
      const park: TurnParkState = parkedForPerson ? "interrupted" : parkedOnBackgroundWork || activeBackgroundCount > 0 ? "waiting_on_work" : "idle";
      const waitsOnBackgroundWork = park === "waiting_on_work";
      log.debug("agent-loop parking", {
        providerSessionKey: input.providerSessionKey,
        turnCount: state.turnCount,
        handoffWritten: state.handoffWritten,
        parkedOnBackgroundWork,
        userResumeRequired: parkedForPerson,
      });
      const preparedInput = prepareWaitForInput(waitsOnBackgroundWork ? mergeAbortSignals(activeWaitSignal, expiry.signal) : activeWaitSignal);
      // Awaited: the host lands the turn's last durable writes here, and the
      // park must not block on input while those are still in flight.
      try {
        await input.onTurnParked?.({
          handoffWritten: state.handoffWritten,
          turnCount: state.turnCount,
          activeBackgroundCount,
          parkedOnBackgroundWork,
          waitRequested: state.wait !== undefined,
          userResumeRequired: parkedForPerson,
          park,
        });
        if (waitsOnBackgroundWork && waitExpiry !== undefined && !clearExpiry) {
          const schedule = input.scheduleWaitExpiry ?? ((duration, expire) => {
            const timer = setTimeout(expire, duration * 1000);
            return () => { clearTimeout(timer); };
          });
          // The rest of the wait: the requests since its call, such as a
          // reply nudge or a compaction, and a restart's downtime count.
          const clearDeadline = schedule(Math.max(0, (waitExpiry.deadlineMs - Date.now()) / 1000), () => { expiry.abort(); });
          const clearLook = armEarlyLook(waitExpiry, checkedCommands(input.backgroundTasks), () => { expiry.abort(); });
          clearExpiry = () => { clearDeadline(); clearLook(); };
        }
      } catch (error) {
        await preparedInput.cancel();
        throw error;
      }
      const committed = await preparedInput.commit();
      // Built before the interrupt is read, so an interrupt during its file
      // reads still hands the turn back.
      const expiryNotice = committed === null && waitExpiry && expiry.signal.aborted && !activeWaitSignal?.aborted
        ? await waitExpiredInput(waitExpiry, input.backgroundTasks) : undefined;
      const interruptedWait = activeWaitSignal?.aborted === true && !input.runSignal?.aborted;
      if (interruptedWait) await takeTurnBack(waitsOnBackgroundWork);
      // Read after the hand-back: the input below meets the turn as it is now.
      const requireUserResume = input.state().personWait !== undefined;
      const expired = expiryNotice !== undefined && !activeWaitSignal?.aborted && !requireUserResume;
      if (expired) input.closeWait?.();
      const raw = committed ?? (expired ? expiryNotice : null);
      if (!raw) {
        if (interruptedWait) continue;
        return "empty";
      }
      // Only what a person gives ends a park after an interrupt: a message
      // they sent or their Resume. Every other input (a message from another
      // session, a background notification, a runtime nudge, a wake) folds
      // into history and the loop parks again. The list allows; it never
      // excludes, so a new origin cannot authorize a request by omission.
      const authorizesResume = raw.kind === "resume" || (raw.kind === "message" && raw.origin === "human");
      const resumedFromInterrupt = requireUserResume && authorizesResume;
      // A message the wake hop limit holds folds into history the same way:
      // it lands for the next turn and starts none.
      const resumes = raw.kind === "message" && raw.held ? false : !requireUserResume || authorizesResume;
      // The person's latest decision wins: an Escape pressed again before
      // this hand-back or their /compact (a double press, a lagging status)
      // is older than it, and one pressed after it still carries into the
      // turn or the compaction it opens.
      if (resumedFromInterrupt || (requireUserResume && raw.kind === "compact")) input.currentTurn?.discardPendingInterrupt();
      if (resumes) {
        const resumedState = input.state();
        log.debug("agent-loop resuming", {
          providerSessionKey: input.providerSessionKey,
          turnCount: resumedState.turnCount,
        });
        await input.onTurnResumed?.();
      }
      const consumed = await input.consume(raw, {
        startLogicalTurn: resumes,
        preserveRequestContext: resumedFromInterrupt,
        compactAfter: "park",
        startsTurn: resumes && (requireUserResume || !waitsOnBackgroundWork),
      });
      // A compaction that the person asks for runs at once, even while the
      // park waits for them. It resumes no turn: the loop parks for the
      // person again after the reset, as a park that `onTurnParked` reported.
      if (!resumes) {
        if (raw.kind === "compact" && consumed === "continue") return "continue";
        continue;
      }
      if (consumed === "continue") return "continue";
      // A compact consumed while parked is handled input, not a closed source:
      // re-park so a message queued during the compaction (or later) still has
      // a live consumer instead of the loop exiting as input_closed.
    }
    } finally {
      clearExpiry?.();
    }
  };
}
