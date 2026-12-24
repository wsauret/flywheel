import { Log } from "../../../../../infra/diagnostics/log.js";
import type { PausedBy } from "../../../../../infra/substrate/events/output-blocks.js";
import type { BackgroundKillSource } from "../../../../session/control/background-work/background-work-types.js";
import { failureTerminal, type AgentRunTerminal } from "../../../../agent-runtime/types.js";
import { interruptedTurnEnd, isRuntimeInterruption, isVisibleTurnEnd, type TurnInterruption } from "../../../../session/conversation/turn-end-record.js";
import type { SubagentInput } from "../dispatch/control-actions.js";

const log = Log.create({ service: "subagent-run-end" });

/** How one run of a subagent ends. The run is `open` until the first event
 *  that decides its end: its handoff, an interrupt, a Stop, or the return of
 *  its loop. A loop that returns aborted with no cut is paused by the runtime;
 *  a loop that returns anything else is `returned`, and the run settles from
 *  what the loop returned. A refused write, a failure after a handoff, or a
 *  failed settlement overrides every end with `failed`. A Stop by a person or a deletion is `user`, a Stop
 *  by the parent agent is `agent`. */
export type RunEnd =
  | { readonly kind: "open" }
  | { readonly kind: "handed_off"; readonly payload: SubagentInput }
  | { readonly kind: "paused"; readonly by: TurnInterruption }
  | { readonly kind: "stopped"; readonly by: "user" | "agent" }
  | { readonly kind: "returned" }
  | { readonly kind: "failed" };

type DecidedRunEnd = Exclude<RunEnd, { readonly kind: "open" } | { readonly kind: "failed" }>;

/** The one owner of a run's end and of when an event cancels the run's work.
 *  Every event of the run goes through it:
 *  - `handOff`, `interrupt`, `stop`, and `loopReturned` decide the end when it
 *    is open, and the first wins. Every cut, accepted or refused, writes one
 *    INFO record.
 *  - `interrupt` aborts only the run it paused: a decided run has nothing
 *    left to keep for a resume. Returns whether it paused the run.
 *  - `stop` and the registry's `kill` abort what the run still does unless
 *    the run handed off, whose settlement only records its result. So a Stop
 *    still ends a failed run's summary, and its failure stays the result.
 *  - `kill` by a `pause`, the interrupt of the run's own parent, interrupts
 *    the run with it (PI-AGENT-177). `kill` by the runtime, as its parent's
 *    host closes, decides nothing.
 *  - `loopReturned` fails a loop whose write was refused, which
 *    `runner/agent-turn.ts` returns rather than throws: a handoff that was
 *    not saved did not complete, and a turn that was not saved cannot resume.
 *    It also fails a handoff that a later failure other than an abort
 *    followed, such as a local save fault that `runner/agent-turn.ts`
 *    returns as `api_error`: the handoff's turn did not end cleanly.
 *  - `fail` fails a run whose loop or settlement threw.
 *  `abort` is called synchronously in the same step as the decision, so the
 *  handoff tool, which checks its signal and captures in one step, either
 *  sees the abort and captures nothing or captures before any cut.
 *  `onInterrupt` precedes it in that step for an interrupt that the runtime
 *  did not make, and `onShownPause` follows in that step for a pause that
 *  surfaces show (`interruptedBy`). */
export function createRunEnd(input: {
  readonly childSessionId: string;
  readonly childRunId: string;
  readonly abort: () => void;
  readonly onInterrupt: () => void;
  readonly onShownPause: (by: PausedBy) => void;
}) {
  let current: RunEnd = { kind: "open" };
  const decide = (next: DecidedRunEnd): boolean => {
    if (current.kind !== "open") return false;
    current = next;
    return true;
  };
  const accepted = (cut: "paused" | "stopped", by: string): void => {
    log.info("subagent cut accepted", { childSessionId: input.childSessionId, childRunId: input.childRunId, cut, by });
  };
  const refused = (cut: "paused" | "stopped", by: string): void => {
    log.info("subagent cut refused", { childSessionId: input.childSessionId, childRunId: input.childRunId, cut, by, runEnd: current.kind });
  };
  // An exit's cut shows nothing: the card stays active, and the next start
  // continues the child.
  const interruptedBy = (): PausedBy | undefined => {
    const end = current.kind === "paused" ? interruptedTurnEnd(current.by) : undefined;
    return isVisibleTurnEnd(end) ? end?.pausedBy : undefined;
  };
  const showPause = (): void => {
    const by = interruptedBy();
    if (by !== undefined) input.onShownPause(by);
  };
  const cancel = (): void => {
    if (current.kind !== "handed_off") input.abort();
  };
  const stop = (by: "user" | "agent"): void => {
    if (decide({ kind: "stopped", by })) accepted("stopped", by);
    else refused("stopped", by);
    cancel();
  };
  const interrupt = (by: TurnInterruption): boolean => {
    if (!decide({ kind: "paused", by })) {
      refused("paused", by);
      return false;
    }
    accepted("paused", by);
    if (!isRuntimeInterruption(by)) input.onInterrupt();
    input.abort();
    showPause();
    return true;
  };
  return {
    get current(): RunEnd { return current; },
    /** Who paused the run, for a pause that surfaces show. */
    get interruptedBy(): PausedBy | undefined { return interruptedBy(); },
    handOff(payload: SubagentInput): void { decide({ kind: "handed_off", payload }); },
    interrupt,
    stop,
    kill(source: BackgroundKillSource): void {
      if (source === "pause") interrupt("with-parent");
      else if (source === "runtime") cancel();
      else stop(source);
    },
    loopReturned(terminal: AgentRunTerminal): void {
      const failure = failureTerminal(terminal);
      if (failure?.kind === "local_persistence_error" || (current.kind === "handed_off" && failure && failure.kind !== "aborted")) current = { kind: "failed" };
      else if (terminal.kind !== "aborted") decide({ kind: "returned" });
      else if (decide({ kind: "paused", by: "runtime" })) showPause();
    },
    fail(): void { current = { kind: "failed" }; },
  };
}
