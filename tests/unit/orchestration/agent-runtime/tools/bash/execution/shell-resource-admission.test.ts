import { describe, expect, it } from "bun:test";
import { createBackgroundWorkRegistry } from "../../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createShellRuntime } from "../../../../../../../src/orchestration/agent-runtime/background-execution/shell-runtime.js";
import { NEVER_HELD, sharedProcessorClaims, type ProcessorClaims } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/execution/processor-claims.js";
import { startManagedCommand } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/execution/managed-command.js";
import { createForegroundBashHoldController } from "../../../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { createBackgroundExecutionOwner } from "../../../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { bridgeExternalPromise } from "../../../../../../../src/orchestration/agent-runtime/external-promise-bridge.js";
import type { ToolContext } from "../../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { makeMockOps, makeMockOwnedProcess, type OwnedExit } from "../_bash-fixtures.js";
import { temporaryDirectories, projectFolders } from "../../../../../../helpers/directories.js";
import { freshProcessorClaims } from "../../../../../../helpers/processor-claims.js";

// The runtime spools command output under its temporary directory.
const temporaryDirectory = temporaryDirectories();
const EXITED: OwnedExit = { code: 0, signal: null, statusOf: "payload", ownership: "surrendered" };

function shellOptions(sessionId: string, spawnOwned: NonNullable<ToolContext["spawnOwned"]>) {
  return {
    command: "held command",
    context: { executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), artifactScopeId: `child-${sessionId}`, retrievalSessionId: sessionId, sessionId },
    spawnOwned,
    env: {},
    operations: makeMockOps(),
    platform: "linux" as const,
    tempDir: temporaryDirectory("fw-shell-runtime-"),
    executionOutputThrottleMs: 0,
  };
}

/** Waits until `token` is claimed, which happens once its launch returns. */
async function claimed(claims: ProcessorClaims, token: string): Promise<void> {
  const has = (): boolean => claims.claims().some((claim) => claim.token === token);
  if (has()) return;
  await new Promise<void>((resolve) => {
    const stop = claims.onClaimsChanged(() => {
      if (!has()) return;
      stop();
      resolve();
    });
  });
}

describe("shell container processor claims", () => {
  it.each(["foreground", "background", "auto-yield", "detach"] as const)("claims a %s container until the owned container settles", async (mode) => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const claims = await freshProcessorClaims();
    const runtime = createShellRuntime(tasks, { processorClaims: claims });
    const exit = Promise.withResolvers<OwnedExit>();
    const token = `owned:${mode}`;
    const held = Promise.withResolvers<void>();
    const hold = createForegroundBashHoldController((ids) => { if (ids.includes("toolu_held")) held.resolve(); });
    const options = shellOptions("session-a", async () => makeMockOwnedProcess({ token, exited: exit.promise }));
    const context = { ...options.context, toolUseId: "toolu_held" };
    const totalYieldMs = { foreground: 60_000, "auto-yield": 1, detach: 30, background: 30 }[mode];
    // The caller of a foreground run owns the hold of its call.
    const call = mode === "background" ? undefined : hold.register("toolu_held");
    const execution = runtime.client.run({ ...options, context, ...(call ? { foreground: true as const, hold: call } : { foreground: false as const }), totalYieldMs, rawOutput: false, postExitDrainGraceMs: 10 });
    try {
      await claimed(claims, token);
      if (mode === "detach") {
        await held.promise;
        expect(hold.release("toolu_held")).toBe(true);
      }
      if (mode !== "foreground") expect((await execution).details).toMatchObject({ background: true });
      expect(claims.claims()).toEqual([{ token, pid: 12345, order: expect.any(Number), exempt: false }]);
      claims.applyTurns([{ token, others: 1, held: true, heldMs: 0 }]);
      expect(claims.heldToolCallIds("session-a")).toEqual(["toolu_held"]);
      exit.resolve(EXITED);
      await execution;
      await tasks.terminateAll();
      expect(claims.claims()).toEqual([]);
    } finally {
      exit.resolve(EXITED);
      await execution;
      await tasks.terminateAll();
      await runtime.close();
      call?.cleanup();
      hold.dispose();
    }
  });

  it("exempts only the containers of an owner whose commands a chat's own turn runs", async () => {
    const launch = async (processorExempt: boolean | undefined, token: string) => {
      const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
      const owner = createBackgroundExecutionOwner(tasks, undefined, processorExempt === undefined ? {} : { processorExempt });
      const exit = Promise.withResolvers<OwnedExit>();
      await owner.shell.run({ ...shellOptions("session-a", async () => makeMockOwnedProcess({ token, exited: exit.promise })), foreground: false, rawOutput: false });
      const claim = sharedProcessorClaims().claims().find((candidate) => candidate.token === token);
      exit.resolve(EXITED);
      await owner.close();
      return claim?.exempt;
    };
    expect(await launch(true, "owned:chat-turn")).toBe(true);
    expect(await launch(undefined, "owned:workflow-agent")).toBe(false);
  });

  it("tells the agent that a command takes turns for processor time when it reaches the foreground cap, also while it runs its turn", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const claims = await freshProcessorClaims();
    const runtime = createShellRuntime(tasks, { processorClaims: claims });
    const exit = Promise.withResolvers<OwnedExit>();
    const options = shellOptions("session-a", async () => makeMockOwnedProcess({ token: "owned:capped", exited: exit.promise }));
    const execution = runtime.client.run({ ...options, context: { ...options.context, toolUseId: "toolu_capped" }, foreground: true, hold: createForegroundBashHoldController(() => {}).register("toolu_capped"), totalYieldMs: 20, rawOutput: false });
    try {
      await claimed(claims, "owned:capped");
      claims.applyTurns([{ token: "owned:capped", others: 3, held: false, heldMs: 60_000 }]);
      const { content, details } = await execution;
      // It was held for longer than this call waited, so it has not run yet.
      expect(details).toMatchObject({ background: true, durationMs: 0 });
      expect(content).toContain("It takes turns for processor time with 3 other commands.");
      expect(content).not.toContain("Do you expect it to take this long?");
    } finally {
      exit.resolve(EXITED);
      await execution;
      await tasks.terminateAll();
      await runtime.close();
    }
  });

  it.each(["foreground", "background"] as const)("does not count held time against a %s command's explicit timeout", async (mode) => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const claims = await freshProcessorClaims();
    const runtime = createShellRuntime(tasks, { processorClaims: claims });
    const exit = Promise.withResolvers<OwnedExit>();
    let terminations = 0;
    const token = `owned:timeout-${mode}`;
    // The hold lands as the claim does, so the 10 ms deadline cannot pass
    // between the launch and the hold however slow the machine is.
    const holdOnClaim = claims.onClaimsChanged(() => {
      if (claims.claims().some((claim) => claim.token === token)) {
        holdOnClaim();
        claims.applyTurns([{ token, others: 1, held: true, heldMs: 0 }]);
      }
    });
    const options = shellOptions("session-a", async () => makeMockOwnedProcess({ token, exited: exit.promise, terminate: async () => { terminations++; exit.resolve({ ...EXITED, code: 143 }); return exit.promise; } }));
    const execution = mode === "foreground"
      ? runtime.client.run({ ...options, context: { ...options.context, toolUseId: "toolu_timeout" }, foreground: true, hold: createForegroundBashHoldController(() => {}).register("toolu_timeout"), totalYieldMs: 60_000, timeoutSec: 0.01, rawOutput: false, postExitDrainGraceMs: 0 })
      : runtime.client.run({ ...options, foreground: false, timeoutSec: 0.01, rawOutput: false });
    try {
      await claimed(claims, token);
      await Bun.sleep(25);
      expect(terminations).toBe(0);
      claims.applyTurns([{ token, held: false, heldMs: claims.heldTime(token).heldMs() }]);
      // The 10 ms deadline counts on from the release, and its expiry ends the
      // command. A loaded machine can take longer than a short sleep to fire it.
      await exit.promise;
      expect(terminations).toBe(1);
    } finally {
      exit.resolve(EXITED);
      await execution;
      await tasks.terminateAll();
      await runtime.close();
    }
  });

  it("hands over a deadline moved later by the time the container was held", () => {
    let heldMs = 0;
    const command = startManagedCommand({
      source: { owned: makeMockOwnedProcess({ exited: new Promise(() => {}) }) },
      processId: "process-held", description: "held", logPath: "/scratch/held.log", startedAtMs: 1_000, deadlineAtMs: 61_000,
      heldTime: { ...NEVER_HELD, heldMs: () => heldMs },
      identity: {}, executionOutputThrottleMs: 0, postExitDrainGraceMs: 0,
    });
    try {
      expect(command.deadlineAtMs).toBe(61_000);
      heldMs = 4_000;
      expect(command.deadlineAtMs).toBe(65_000);
    } finally {
      command.release();
    }
  });

  it("states how long a command ran without the time that it was held, up to its end", async () => {
    const startedAtMs = Date.now() - 5_000;
    const command = startManagedCommand({
      source: { observed: Promise.resolve({ kind: "exited", code: 0, signal: null, recorded: { deadlineExpired: false, endedAtMs: startedAtMs + 5_000 } }) },
      processId: "process-turns", description: "suite", logPath: "/scratch/turns.log", startedAtMs,
      // Held from its first second to its fourth, and again after its end.
      heldTime: { ...NEVER_HELD, heldMs: (untilMs = Date.now()) => Math.min(3_000, Math.max(0, untilMs - startedAtMs - 1_000)) + Math.max(0, untilMs - startedAtMs - 5_000) },
      identity: {}, executionOutputThrottleMs: 0, postExitDrainGraceMs: 0,
    });
    expect((await command.settlement).durationMs).toBe(2_000);
    expect((await command.done).content).toContain("Background command exited with code 0 after 2.0s: suite");
  });

  it.each(["caller", "runtime", "owner"] as const)("launches nothing after a %s abort", async (source) => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const caller = new AbortController();
    const owner = new AbortController();
    const claims = await freshProcessorClaims();
    const runtime = createShellRuntime(tasks, { signal: owner.signal, processorClaims: claims });
    let spawns = 0;
    const options = shellOptions("session-a", async () => { spawns++; return makeMockOwnedProcess(); });
    const prepared = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const execution = runtime.client.run({
      ...options,
      context: { ...options.context, signal: caller.signal },
      operations: makeMockOps({ writeScript: async () => { prepared.resolve(); await proceed.promise; return 0; } }),
      foreground: false,
      rawOutput: false,
    });
    await prepared.promise;
    let closing: Promise<void> | undefined;
    if (source === "runtime") closing = runtime.close();
    else if (source === "owner") owner.abort();
    else caller.abort();
    proceed.resolve();
    try {
      await expect(execution).rejects.toMatchObject({ name: "AbortError" });
      expect(spawns).toBe(0);
      expect(claims.claims()).toEqual([]);
      expect(tasks.processRecords()).toEqual([]);
    } finally {
      await closing;
      await runtime.close();
    }
  });

  it("cancels a dispatch that has not launched before owner close waits for its fibers", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const owner = createBackgroundExecutionOwner(tasks);
    const prepared = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let spawns = 0;
    let interrupted = false;
    const options = shellOptions("session-a", async () => { spawns++; return makeMockOwnedProcess(); });
    const dispatch = owner.run(() => bridgeExternalPromise(async () => {
      try {
        await owner.shell.run({ ...options, foreground: false, rawOutput: false, operations: makeMockOps({ writeScript: async () => { prepared.resolve(); await proceed.promise; return 0; } }) });
      } catch (error) {
        interrupted = error instanceof DOMException && error.name === "AbortError";
      }
    }).owned);
    expect(dispatch).not.toBeNull();
    await prepared.promise;
    const closing = owner.close();
    proceed.resolve();
    await closing;
    expect(interrupted).toBe(true);
    expect(spawns).toBe(0);
  });
});
