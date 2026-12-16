import { expect, it, jest } from "bun:test";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { BackgroundWorkResult } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js";

it("rechecks busy work, resets the idle deadline on progress and aborts a stalled task only once", async () => {
  let aborts = 0;
  let idle = false;
  let checks = 0;
  const notes: string[] = [];
  const registry = createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: (text) => { notes.push(text); },
  });
  const done = Promise.withResolvers<BackgroundWorkResult>();
  jest.useFakeTimers();
  try {
    const handle = registry.track({
      done: done.promise,
      meta: { id: "t1", type: "subagent", description: "Slow task" },
      stall: { isIdle: () => { checks++; return idle; }, abort: () => { aborts++; }, timeoutMs: 30 },
    });

    jest.advanceTimersByTime(60);
    expect(checks).toBe(2);
    expect(aborts).toBe(0);
    idle = true;
    jest.advanceTimersByTime(15);
    handle.bump();
    jest.advanceTimersByTime(29);
    expect(aborts).toBe(0);
    jest.advanceTimersByTime(1);
    expect(aborts).toBe(1);
    handle.bump();
    jest.advanceTimersByTime(30);
    expect(aborts).toBe(1);

    done.reject(new DOMException("aborted", "AbortError"));
    await done.promise.catch(() => undefined);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("<status>failed</status>");
    expect(notes[0]).toContain("stall watchdog");
  } finally {
    jest.useRealTimers();
    done.resolve({ status: "completed", content: "done" });
    await registry.terminateAll();
  }
});
