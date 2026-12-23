import { describe, expect, test } from "bun:test";

import type { EmitFn } from "../../../../src/infra/substrate/events/event-bus.js";
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work.js";
import { WorkflowInjectionQueue } from "../../../../src/orchestration/workflow-host/execution/injection-queue.js";
import { createWorkflowLoopObservers } from "../../../../src/orchestration/workflow-host/execution/loop-observers.js";
import { HandoffCorrectionExhausted } from "../../../../src/orchestration/agent-runtime/handoff-correction-exhausted.js";
import { handoffNudge } from "../../../../src/workflows/shared/handoff-observer.js";

const emit: EmitFn = () => {};

describe("createWorkflowLoopObservers", () => {
  test("a batch observer's notice reaches the agent as a runtime notice, and a post-handoff turn end enqueues nothing", async () => {
    const injectionQueue = new WorkflowInjectionQueue();
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      observerChain: {
        async onBatchSettled() { return ["budget notice"]; },
        reset() {},
      },
      emit,
      sessionId: "wf-test",
    });

    await observers.onToolBatchSettled();
    expect(observers.inputSource.drainPending()).toMatchObject({ kind: "message", text: "budget notice", origin: "silent-system", runtimeNotice: true });

    // The queue is session-scoped and outlives this worker: anything enqueued
    // here would either re-drive the exiting loop or surface in the next
    // worker's input, so a post-handoff turn end must enqueue nothing.
    await observers.onTurnEnded({ handoffWritten: true, turnCount: 4 });
    expect(observers.inputSource.drainPending()).toBeNull();
  });

  test("a compaction queued before a batch notice withholds the notice and starts the batch observers over", async () => {
    const injectionQueue = new WorkflowInjectionQueue();
    let resets = 0;
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      observerChain: {
        // The person asks for the compaction while the observers read their facts.
        async onBatchSettled() { injectionQueue.enqueueCompact(); return ["context notice"]; },
        reset() { resets += 1; },
      },
      emit,
      sessionId: "wf-test",
    });

    await observers.onToolBatchSettled();
    expect(observers.inputSource.drainPending()).toMatchObject({ kind: "compact" });
    expect(observers.inputSource.drainPending()).toBeNull();
    expect(resets).toBe(1);
  });

  test("handoff watchdog stays silent on text-only turns while a background server runs", async () => {
    const injectionQueue = new WorkflowInjectionQueue();
    // A background command is owed work, a server included: the step waits
    // on it or stops it, so the watchdog does not ask for the handoff.
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: () => {} });
    backgroundTasks.track({
      done: new Promise<never>(() => {}),
      meta: { id: "command-1", type: "background_command", description: "python3 server.py" },
    });
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      backgroundTasks,
      emit,
      sessionId: "wf-test",
    });

    await observers.onTurnEnded({ handoffWritten: false, turnCount: 1 });
    expect(observers.inputSource.drainPending()).toBeNull();
  });

  test("only two unanswered handoff reminders are allowed between outside inputs or runner attempts", async () => {
    const injectionQueue = new WorkflowInjectionQueue();
    const observers = createWorkflowLoopObservers({ parentChannel: true, injectionQueue, emit, sessionId: "wf-test" });
    const stopTwice = async (): Promise<void> => {
      for (const turnCount of [1, 2]) {
        await observers.onTurnEnded({ handoffWritten: false, turnCount });
        expect(observers.inputSource.drainPending()).toMatchObject({ kind: "message", origin: "silent-system", text: handoffNudge(true) });
      }
    };
    for (const deliver of [
      () => { injectionQueue.enqueueMessage({ text: "What did you find?" }); },
      () => { injectionQueue.enqueueMessage({ text: "Continue", producer: { kind: "session", sessionId: "parent", conversationId: "conversation", toolUseId: "tool", hop: 1, envelope: { name: "Parent", relation: "parent", waits: false } } }); },
      () => { injectionQueue.enqueueResume(); },
    ]) {
      await stopTwice();
      deliver();
      expect(observers.inputSource.drainPending()).not.toBeNull();
    }
    await stopTwice();
    const third = observers.onTurnEnded({ handoffWritten: false, turnCount: 3 });
    await expect(third).rejects.toBeInstanceOf(HandoffCorrectionExhausted);
    await expect(third).rejects.toThrow("The agent stopped 3 times without a handoff, after 2 reminders");
    expect(observers.inputSource.drainPending()).toBeNull();

    observers.reset();
    await observers.onTurnEnded({ handoffWritten: false, turnCount: 1 });
    expect(observers.inputSource.drainPending()).toMatchObject({ kind: "message", text: handoffNudge(true) });
  });
});
