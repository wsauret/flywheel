import type { RuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-types.js";
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { observeOpenReplyWaits } from "../../../session/control/messaging/reply-waits.js";

/** Feeds the stall watchdog of one child while the child is idle by design.
 *  The watchdog measures idleness, not wall clock: every child event bumps
 *  it, and a phase that is legitimately idle holds a scoped keep-alive that
 *  bumps it for exactly the phase's duration.
 *
 *  An in-flight tool execution is activity, not silence: a foreground tool
 *  call is bounded by its own contract (bash enforces its kill timer and a
 *  post-exit drain cap; nested subagents carry their own stall watchdog in
 *  the child registry), so the stall clock must not preempt a legitimately
 *  quiet long-running tool. While any of the child's tool calls is between
 *  `tool.input.completed` and its result, or its registry still awaits
 *  background work, the keep-alive feeds the watchdog.
 *
 *  A child that waits on a reply is not stalled either, so the keep-alive
 *  holds while the wait is open. The end rules bound the wait
 *  (PI-INTERACTION-136): its addressee replies, yields, or can no longer
 *  read, and a park of the addressee on this child's run alone is a yield. */
export function createChildActivity(input: {
  readonly bump: () => void;
  readonly intervalMs: number;
  readonly reader: AsyncEventStateReadSurface;
  readonly childSessionId: string;
  /** Whether the child's registry awaits background work. */
  readonly awaitsWork: () => boolean;
}) {
  const inFlightToolIds = new Set<string>();
  const works = (): boolean => inFlightToolIds.size > 0 || input.awaitsWork();
  const keepAlive = (): (() => void) => {
    const timer = setInterval(input.bump, input.intervalMs);
    return () => { clearInterval(timer); };
  };
  /** A keep-alive that a condition holds from its start to its end. */
  const heldKeepAlive = () => {
    let stop: (() => void) | undefined;
    return {
      get held() { return stop !== undefined; },
      hold(open: boolean): void {
        if (open) { stop ??= keepAlive(); return; }
        stop?.();
        stop = undefined;
      },
    };
  };
  const loginWait = heldKeepAlive();
  const replyWait = heldKeepAlive();
  const stopObservingReplyWaits = observeOpenReplyWaits(input.reader, input.childSessionId, replyWait.hold);
  // Registry callbacks only report command descriptor changes, not every
  // awaited task transition. Read the authority on each owned keep-alive tick.
  const workKeepAlive = setInterval(() => { if (works()) input.bump(); }, input.intervalMs);
  return {
    keepAlive,
    async during<T>(work: () => Promise<T>): Promise<T> {
      input.bump();
      const stop = keepAlive();
      try {
        return await work();
      } finally {
        stop();
      }
    },
    observe(event: RuntimeEvent): void {
      input.bump();
      if (event.type === "tool.input.completed") {
        inFlightToolIds.add(event.data.tool_use.id);
      } else if (event.type === "tool.result.recorded" || event.type === "tool.validation.failed") {
        const id = event.data.tool_use_id;
        if (id) inFlightToolIds.delete(id);
      }
    },
    loginWait(waiting: boolean): void {
      input.bump();
      loginWait.hold(waiting);
    },
    /** Whether the child's own call `toolUseId` still runs. */
    runsCall: (toolUseId: string): boolean => inFlightToolIds.has(toolUseId),
    isIdle: (): boolean => !loginWait.held && !works(),
    /** The child's loop returned, so its work holds the watchdog open no more. */
    loopEnded(): void { clearInterval(workKeepAlive); },
    close(): void {
      inFlightToolIds.clear();
      stopObservingReplyWaits();
      replyWait.hold(false);
      loginWait.hold(false);
    },
  };
}
