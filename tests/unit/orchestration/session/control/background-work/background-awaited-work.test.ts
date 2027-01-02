import { describe, expect, it } from "bun:test";

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { AwaitedWorkItem } from "../../../../../../src/orchestration/session/control/background-work/background-work-progress.js";
import type { BackgroundWorkResult } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js";
import type { PausedBy } from "../../../../../../src/infra/substrate/events/output-blocks.js";
import { newPersonShellId } from "../../../../../../src/infra/substrate/person-shell.js";

describe("the awaited work that a registry tells", () => {
  it("holds a long name of several lines to one bounded line, and gives blank text no name", () => {
    const told: (readonly AwaitedWorkItem[])[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {}, onAwaitedWorkChanged: (work) => { told.push(work); } });
    const pending = new Promise<never>(() => {});
    registry.track({ done: pending, startedAtMs: 10, meta: { id: "a", type: "subagent", description: "explorer", summary: `Audit\nthe feed ${"x".repeat(5_000)}`, roleSessionId: "session-a", model: "test-model" } });
    registry.track({ done: pending, startedAtMs: 20, meta: { id: "b", type: "subagent", description: "explorer", summary: " \n ", roleSessionId: "session-b", model: "test-model" } });
    const [long, blank] = told.at(-1)!;
    expect(long).toMatchObject({ kind: "agent", sessionId: "session-a" });
    expect(long && "name" in long ? long.name : undefined).toStartWith("Audit the feed xxx");
    expect((long && "name" in long ? long.name : "")!.length).toBeLessThanOrEqual(160);
    expect(blank).toEqual({ kind: "agent", sessionId: "session-b" });
  });

  it("tells the work that its owner waits for, in the order it started, only when that list changes, and never a command's text", async () => {
    const told: (readonly AwaitedWorkItem[])[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {}, onAwaitedWorkChanged: (work) => { told.push(work); } });
    const pending = new Promise<never>(() => {});
    const agent = Promise.withResolvers<BackgroundWorkResult>();
    let interruptedBy: PausedBy | undefined;
    let interruptionChanged = () => {};

    registry.track({ done: agent.promise, startedAtMs: 10, meta: { id: "a", type: "subagent", description: "Review the feed", summary: "Review the feed", roleSessionId: "session-a", model: "test-model" } });
    registry.track({ done: pending, startedAtMs: 20, meta: { id: "w", type: "workflow", description: "Build the feature", summary: "Build the feature" }, interruption: { interruptedBy: () => interruptedBy, observe: (listener) => { interruptionChanged = listener; return () => {}; } } });
    registry.track({ done: pending, startedAtMs: 40, meta: { id: "r", type: "reply_wait", description: "Waiting on Reviewer" }, wait: true });
    registry.track({ done: pending, startedAtMs: 50, meta: { id: "c1", type: "background_command", description: "curl -H secret" }, kill: { run: () => {} } });
    // A command that a new process adopts keeps the time it started.
    registry.track({ done: pending, startedAtMs: 30, meta: { id: "c2", type: "background_command", description: "bun run test", summary: "Run the unit tests" } });
    const [review, build, tests] = [{ kind: "agent", name: "Review the feed", sessionId: "session-a" }, { kind: "workflow", name: "Build the feature", workflowId: "w" }, { kind: "command", name: "Run the unit tests" }] as const;
    const rest = [tests, { kind: "reply" }, { kind: "command" }] as const;
    expect(told).toHaveLength(5);
    expect(told.at(-1)).toEqual([review, build, ...rest]);

    // Standing work and a person's command are not awaited, and a stop request ends nothing yet.
    registry.track({ done: pending, meta: { id: "s", type: "artifact_watch", description: "artifact comments" }, standing: true });
    registry.track({ done: pending, meta: { id: "p", type: "background_command", description: "pwd", toolUseId: newPersonShellId() } });
    registry.terminateProcess("c1", "agent");
    expect(told).toHaveLength(5);

    // The runtime's interrupt releases a child, and its Resume takes it back.
    interruptedBy = "runtime";
    interruptionChanged();
    expect(told.at(-1)).toEqual([review, ...rest]);
    interruptedBy = undefined;
    interruptionChanged();
    expect(told.at(-1)).toEqual([review, build, ...rest]);
    expect(told).toHaveLength(7);

    // A child that a person interrupted stays the owner's work, in its place (PI-AGENT-025), and the list says that it does not work.
    agent.resolve({ status: "interrupted", content: "", interruptedBy: "person" });
    await Bun.sleep(5);
    expect(registry.processRecord("a")?.status).toBe("interrupted");
    const held = { interrupted: true } as const;
    expect(told.at(-1)).toEqual([{ ...review, ...held }, build, ...rest]);
    interruptedBy = "person";
    interruptionChanged();
    expect(told.at(-1)).toEqual([{ ...review, ...held }, { ...build, ...held }, ...rest]);

    // The Resume of each child makes it work again.
    interruptedBy = undefined;
    interruptionChanged();
    expect(told.at(-1)).toEqual([{ ...review, ...held }, build, ...rest]);
    registry.track({ done: pending, startedAtMs: 10, meta: { id: "a", type: "subagent", description: "Review the feed", summary: "Review the feed", roleSessionId: "session-a", model: "test-model" } });
    expect(told.at(-1)).toEqual([review, build, ...rest]);
  });
});
