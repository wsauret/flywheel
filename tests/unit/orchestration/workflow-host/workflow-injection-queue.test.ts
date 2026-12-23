import { describe, test, expect } from "bun:test";
import { WorkflowInjectionQueue } from "../../../../src/orchestration/workflow-host/execution/injection-queue";

describe("WorkflowInjectionQueue", () => {
  test("admitted handoff blocks every queued and later input kind while preserving unread human input for settlement", async () => {
    const queue = new WorkflowInjectionQueue();
    queue.enqueueMessage({ text: "unread", dispatchIds: ["human"] });
    queue.enqueue("already queued notice", { silent: true });
    queue.enqueueCompact();
    queue.enqueueResume();
    expect(queue.handoffStarted()).toBe(true);
    expect(queue.handoffStarted()).toBe(false);
    expect(queue.enqueue("later notice", { silent: true })).toBe(false);
    queue.enqueueMessage("later person");
    queue.enqueueAcceptedNotice("later return", "notice");
    queue.enqueueRuntimeNotice("wait expiry");
    queue.enqueueCompact();
    queue.enqueueResume();
    expect(queue.drain()).toBeNull();
    expect(queue.drainPending()).toBeNull();
    const signal = new AbortController();
    const waiting = queue.prepareWaitForInput(signal.signal).commit();
    signal.abort();
    expect(await waiting).toBeNull();
    expect(queue.withdrawHuman()?.input).toEqual({ text: "unread", dispatchIds: ["human"] });
    expect(queue.withdrawHuman()).toBeNull();
  });

  test("a waiting agent receives adjacent nudges together but each accepted message separately", async () => {
    const q = new WorkflowInjectionQueue();
    const waiting = q.prepareWaitForInput().commit();
    q.enqueue("first");
    q.enqueue("second");
    q.enqueueMessage({ text: "first", dispatchIds: ["entry-1"] });
    q.enqueueMessage({ text: "second", dispatchIds: ["entry-2"] });
    await expect(waiting).resolves.toEqual({ kind: "message", text: "first\n\nsecond" });
    expect(q.drainPending()).toMatchObject({ text: "first", dispatchIds: ["entry-1"] });
    expect(q.drainPending()).toMatchObject({ text: "second", dispatchIds: ["entry-2"] });
    expect(q.drainPending()).toBeNull();
  });

  test("takes back only the accepted message held under one cell, while the step has not read it", () => {
    const q = new WorkflowInjectionQueue();
    q.enqueue("system nudge");
    q.enqueueMessage({ text: "first user edit", dispatchIds: ["cell-1"] });
    q.enqueueMessage({ text: "second user edit", dispatchIds: ["cell-2"] });

    expect(q.holdsMessage("cell-2")).toBe(true);
    expect(q.takeMessage("cell-2")).toEqual({ text: "second user edit", dispatchIds: ["cell-2"] });
    expect(q.holdsMessage("cell-2")).toBe(false);
    expect(q.takeMessage("cell-2")).toBeNull();
    expect(q.drain()).toMatchObject({ message: "system nudge" });
    expect(q.drain()).toMatchObject({ message: "first user edit", origin: "human" });
    expect(q.takeMessage("cell-1")).toBeNull();
  });

  test("keeps messages from different session tool calls as separate canonical inputs with the session origin", () => {
    const queue = new WorkflowInjectionQueue();
    const producer = (toolUseId: string) => ({ kind: "session" as const, sessionId: "parent", conversationId: "conversation", toolUseId, hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } });
    queue.enqueueMessage({ text: "first", dispatchIds: ["first-cell"], producer: producer("tool-1") });
    queue.enqueueMessage({ text: "second", dispatchIds: ["second-cell"], producer: producer("tool-2") });
    queue.enqueueMessage("from the person");

    expect(queue.drainPending()).toMatchObject({
      kind: "message",
      text: "first",
      origin: "session",
      dispatchIds: ["first-cell"],
      producer: { kind: "session", toolUseId: "tool-1" },
    });
    expect(queue.drainPending()).toMatchObject({
      kind: "message",
      text: "second",
      origin: "session",
      dispatchIds: ["second-cell"],
      producer: { kind: "session", toolUseId: "tool-2" },
    });
    expect(queue.drainPending()).toMatchObject({ kind: "message", text: "from the person", origin: "human" });
  });

  test("drains a held notification alone under its key and preserves silent, visible and compact boundaries", () => {
    const q = new WorkflowInjectionQueue();
    q.enqueue("earlier", { silent: true });
    q.enqueue("<subagent_notifications>done</subagent_notifications>", {
      silent: true,
      backgroundNotificationId: "subagent-completions:run",
    });
    q.enqueue("later", { silent: true });
    q.enqueue("before");
    q.enqueueCompact();
    q.enqueue("after");
    q.enqueueMessage("user steering");

    expect(q.drainPending()).toEqual({ kind: "message", text: "earlier", origin: "silent-system" });
    expect(q.drainPending()).toEqual({
      kind: "message",
      text: "<subagent_notifications>done</subagent_notifications>",
      origin: "silent-system",
      backgroundNotificationIds: ["subagent-completions:run"],
    });
    expect(q.drainPending()).toEqual({ kind: "message", text: "later", origin: "silent-system" });
    expect(q.drainPending()).toEqual({ kind: "message", text: "before" });
    expect(q.drainPending()).toEqual({ kind: "compact" });
    expect(q.drainPending()).toEqual({ kind: "message", text: "after" });
    expect(q.drainPending()).toMatchObject({ kind: "message", text: "user steering", origin: "human" });
    expect(q.drainPending()).toBeNull();
  });

  test("labels only runtime notices, and never merges a keyless notice with a keyless silent nudge", () => {
    const q = new WorkflowInjectionQueue();
    q.enqueue("silent nudge", { silent: true });
    q.enqueueRuntimeNotice("<wait_notification/>");
    q.enqueueRuntimeNotice("<subagent_notifications/>", "subagent-completions:run");
    q.enqueueMessage("from the person");
    q.enqueueAcceptedNotice("returned message", "notice");
    q.enqueueMessage({ text: "held peer", producer: { kind: "session", sessionId: "peer", conversationId: "c", toolUseId: "t", hop: 1, envelope: { name: "Parent", relation: "parent", waits: false } } }, { held: true });

    expect(q.drainPending()).toEqual({ kind: "message", text: "silent nudge", origin: "silent-system" });
    expect(q.drainPending()).toEqual({ kind: "message", text: "<wait_notification/>", origin: "silent-system", runtimeNotice: true });
    expect(q.drainPending()).toEqual({ kind: "message", text: "<subagent_notifications/>", origin: "silent-system", backgroundNotificationIds: ["subagent-completions:run"], runtimeNotice: true });
    for (const text of ["from the person", "returned message", "held peer"]) {
      const drained = q.drainPending();
      expect(drained).toMatchObject({ kind: "message", text });
      expect(drained).not.toHaveProperty("runtimeNotice");
    }
  });

  test("a concurrent wait is rejected without displacing the agent waiting for input", async () => {
    const q = new WorkflowInjectionQueue();
    const promise = q.prepareWaitForInput().commit();
    await expect(q.prepareWaitForInput().commit()).rejects.toThrow("concurrent waitForMessage calls are not supported");
    q.enqueueCompact();
    await expect(promise).resolves.toEqual({ kind: "compact" });
  });

  test("aborting a parked wait leaves later input for the next wait", async () => {
    const q = new WorkflowInjectionQueue();
    const ac = new AbortController();
    const waiting = q.prepareWaitForInput(ac.signal).commit();
    ac.abort();
    q.enqueue("after abort");

    await expect(waiting).resolves.toBeNull();
    await expect(q.prepareWaitForInput(ac.signal).commit()).resolves.toEqual({ kind: "message", text: "after abort" });
    await expect(q.prepareWaitForInput(ac.signal).commit()).resolves.toBeNull();
  });
});

