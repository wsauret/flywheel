/**
 * Tests for createHandoffObserver — the watchdog that nudges the model when
 * a turn ends without a handoff write and goes permanently quiet once the
 * handoff lands. It has no queue-lifecycle authority: the injection queue is
 * session-scoped and outlives the worker. Composed inside
 * createWorkflowLoopObservers (workflow runners) and installed directly on
 * subagent runners.
 */

import { describe, expect, test } from "bun:test";

import { createHandoffObserver } from "../../../../src/workflows/shared/handoff-observer.js";

describe("createHandoffObserver", () => {
  test("nudges an agent to finish its handoff and directs questions only to an available parent", () => {
    const nudged = (parentChannel: boolean): string => {
      const sent: string[] = [];
      createHandoffObserver({ injectionQueue: { enqueue: (text) => { sent.push(text); } }, parentChannel }).onTurnEnded({ handoffWritten: false, turnCount: 1 });
      expect(sent).toHaveLength(1);
      return sent[0]!;
    };

    const nudge = nudged(true);
    expect(nudge).toMatch(/scratchpad file, one small section per write/i);
    expect(nudge).toMatch(/required fields/i);
    expect(nudge).toMatch(/brief's submission format/i);
    expect(nudge).toMatch(/remaining milestones/i);
    expect(nudge).toMatch(/another implementation pass/i);
    expect(nudge).toMatch(/one hypothesis at a time/i);
    expect(nudge).toMatch(/focused experiment or proof of concept/i);
    expect(nudge).toMatch(/continue/i);
    expect(nudge).toContain("message your parent with message_session and wait for its reply.");

    const standalone = nudged(false);
    expect(standalone).not.toContain("message_session");
    expect(standalone).toContain("decide on your own judgment, because no parent can answer during this run, and state each assumption in your handoff.");
  });
});
