import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";

import type { DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js";
import { Log } from "../../../../../src/infra/diagnostics/log.js";
import { newPersonShellId } from "../../../../../src/infra/substrate/person-shell.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { createShellRuntime } from "../../../../../src/orchestration/agent-runtime/background-execution/shell-runtime.js";
import { commandOutputOps, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, streamOf, type OwnedExit } from "./bash/_bash-fixtures.js";
import { fakeContainer } from "../_command-handover-fixtures.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { processSettled } from "../../../../helpers/process-settled.js";

// The runtime spools command output under its temporary directory.
const temporaryDirectory = temporaryDirectories();

function owner() {
  return createBackgroundExecutionOwner(createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: () => {},
  }));
}

function shellContext(toolUseId: string) {
  return {
    executionCwd: "/scratch",
    userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    artifactScopeId: "shell-runtime-test", retrievalSessionId: "shell-runtime-test", sessionId: "shell-runtime-test",
    toolUseId,
  };
}

/** What a held foreground call adds to a launch: its call id, its hold, the
 *  runtime cap it may run for, and its deadline. */
function heldForeground(toolUseId: string) {
  return {
    foreground: true as const,
    hold: createForegroundBashHoldController(() => {}).register(toolUseId),
    timeoutSec: 60,
    totalYieldMs: 60_000,
    context: shellContext(toolUseId),
  };
}

/** Resolves once `check` holds: each step settles through a few microtasks. */
async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !check(); attempt++) await Bun.sleep(1);
  expect(check()).toBe(true);
}

/** The message of a captured log record. */
function messageOf(record: DebugLogRecordInput): string | undefined {
  const payload = record.payload;
  return typeof payload === "object" && payload !== null && "message" in payload && typeof payload.message === "string" ? payload.message : undefined;
}

describe("shell runtime host generation", () => {
  it("tracks a command until settlement and refuses new launches after owner shutdown", async () => {
    const background = owner();
    const container = fakeContainer([]);
    const options = {
      foreground: false as const,
      rawOutput: false,
      context: shellContext("shell-test-1"),
      env: {},
      operations: makeMockOps(),
      platform: "linux" as const,
      tempDir: temporaryDirectory("fw-shell-runtime-"),
      executionOutputThrottleMs: 0,
    };
    try {
      await background.shell.run({
        ...options,
        command: "test",
        spawnOwned: async () => container.owned,
      });
      const [command] = background.tasks.activeBackgroundCommands();
      if (!command) throw new Error("the command was not tracked");
      const settled = processSettled(background.tasks, command.id);
      expect(background.shell.hasActiveCommands()).toBe(true);
      container.end(0);
      expect(await settled).toBe(true);
      expect(background.shell.hasActiveCommands()).toBe(false);
    } finally {
      await background.close();
    }

    expect(() => background.shell.run({
      ...options,
      command: "late",
      spawnOwned: async () => { throw new Error("a closed runtime launched a command"); },
    })).toThrow("shell runtime is closed");
  });
  it("terminates and joins foreground work when the runtime closes", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const runtime = createShellRuntime(tasks);
    let settle!: () => void;
    const exited = new Promise<Awaited<ReturnType<ReturnType<typeof makeMockOwnedProcess>["terminate"]>>>((resolve) => {
      settle = () => resolve({ code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" });
    });
    let terminated = 0;
    const owned = makeMockOwnedProcess({
      exited,
      terminate: async () => {
        terminated++;
        settle();
        return exited;
      },
    });
    const started = Promise.withResolvers<void>();
    const execution = runtime.client.run({
      ...heldForeground("blocked"),
      command: "blocked",
      spawnOwned: async () => { started.resolve(); return owned; },
      env: {},
      operations: makeMockOps(),
      platform: "linux",
      tempDir: temporaryDirectory("fw-shell-runtime-"),
      executionOutputThrottleMs: 0,
      rawOutput: false,
      postExitDrainGraceMs: 10,
    });
    await started.promise;
    expect(runtime.client.hasActiveCommands()).toBe(true);
    await runtime.close();
    expect((await execution).outcome).toBe("interrupted");
    expect(runtime.client.hasActiveCommands()).toBe(false);
    expect(terminated).toBe(1);
  });

  it("keeps stderr out of the result when the command succeeded or spoke on stdout", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const runtime = createShellRuntime(tasks);
    const run = (toolUseId: string, output: string, owned: ReturnType<typeof makeMockOwnedProcess>) => runtime.client.run({
      ...heldForeground(toolUseId),
      command: "echo hello",
      spawnOwned: async () => owned,
      env: {},
      operations: commandOutputOps(output),
      platform: "linux",
      tempDir: temporaryDirectory("fw-shell-runtime-"),
      executionOutputThrottleMs: 0,
      rawOutput: false,
      postExitDrainGraceMs: 10,
    });

    const succeeded = await run("succeeded", "", makeMockOwnedProcess({
      stderr: streamOf("+ echo hello\n"),
      exited: Promise.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" }),
    }));
    expect(succeeded.content).toContain("(no output)");
    expect(succeeded.content).not.toContain("[stderr]");

    const failedWithOutput = await run("failed", "partial work\n", makeMockOwnedProcess({
      stderr: streamOf("+ failing-step\n"),
      exited: Promise.resolve({ code: 1, signal: null, statusOf: "payload", ownership: "surrendered" }),
    }));
    expect(failedWithOutput.content).toContain("partial work");
    expect(failedWithOutput.content).not.toContain("[stderr]");
    await runtime.close();
  });

  it("surfaces stderr on silent failure without treating diagnostic-looking payload as runtime logs", async () => {
    const records: DebugLogRecordInput[] = [];
    await Log.init({ forward: (record) => { records.push(record); } });
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const runtime = createShellRuntime(tasks);
    try {
      const decision = { type: "log.info", payload: { service: "process-termination", message: "termination requested", senderPid: 4242, container: 4242, target: -4242, signal: "SIGTERM", reason: "stop requested" } };
      const line = JSON.stringify(decision);
      const owned = makeMockOwnedProcess({
        pid: 4242,
        stdout: streamOf(""),
        // Split mid-record, as a pipe can deliver it.
        stderr: streamOf([line.slice(0, 30), `${line.slice(30)}\nflywheel: payload could not start\n`]),
        exited: Promise.resolve({ code: 1, signal: null, statusOf: "payload", ownership: "surrendered" }),
      });
      const result = await runtime.client.run({
        ...heldForeground("held"),
        command: "echo hello",
        spawnOwned: async () => owned,
        env: {},
        operations: makeMockOps(),
        platform: "linux",
        tempDir: temporaryDirectory("fw-shell-runtime-"),
        executionOutputThrottleMs: 0,
        rawOutput: false,
        postExitDrainGraceMs: 10,
      });

      expect(result.content).toContain("(no output)");
      expect(result.content).toContain(`[stderr] ${line}`);
      expect(result.content).toContain("[exit code: 1]");
      expect(result.content).toContain("flywheel: payload could not start");
      expect(records.filter((record) => messageOf(record) === "termination requested")).toEqual([]);
    } finally {
      await runtime.close();
      await Log.closeGlobal();
    }
  });

  it("lets an expired deadline own settlement even when termination outlasts the runtime cap", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const runtime = createShellRuntime(tasks);
    const exit = Promise.withResolvers<OwnedExit>();
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
      exited: exit.promise,
      terminate: async () => {
        // Termination settles after the runtime cap would fire.
        setTimeout(() => exit.resolve({ code: 124, signal: "SIGKILL", statusOf: "payload", ownership: "surrendered" }), 25);
        return exit.promise;
      },
    }));

    let settledForeground = false;
    const result = await runtime.client.run({
      command: "blocked",
      foreground: true,
      hold: undefined,
      rawOutput: false,
      // Expires at the launch: one timer tick of Windows is as long as the cap, so two timers have no sure order.
      timeoutSec: 0,
      totalYieldMs: 15,
      onForegroundSettled: () => { settledForeground = true; },
      context: {
        executionCwd: "/scratch",
        userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
        artifactScopeId: "shell-runtime-test", retrievalSessionId: "shell-runtime-test", sessionId: "shell-runtime-test",
      },
      spawnOwned: spawn.spawnOwned,
      env: {},
      operations: makeMockOps(),
      platform: "linux",
      tempDir: temporaryDirectory("fw-shell-runtime-"),
      executionOutputThrottleMs: 0,
    });

    expect(result.content).toContain("timed out");
    expect(settledForeground).toBe(true);
    await runtime.close();
  });

  it.each(["person", "agent"] as const)("a %s's background command: only a person's ends its marked descendants at exit and loses its raw script and log once its settled tail is durable", async (who) => {
    const durable = Promise.withResolvers<void>();
    const recorded: string[] = [];
    const tasks = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification: () => {},
      onExecutionOutputRecorded: (toolUseId) => { recorded.push(toolUseId); return durable.promise; },
    });
    const runtime = createShellRuntime(tasks);
    const dir = temporaryDirectory("fw-shell-runtime-");
    const toolUseId = who === "person" ? newPersonShellId() : "toolu_agent";
    const exit = Promise.withResolvers<OwnedExit>();
    const policies: Array<string | undefined> = [];
    const rawFiles = () => readdirSync(dir).map((name) => name.replace(/^.*\./, "")).sort();
    try {
      await runtime.client.run({
        command: "printf raw",
        foreground: false,
        rawOutput: true,
        ...(who === "person" ? { personShell: { description: "printf raw", record: async () => {}, failed: () => {} } } : {}),
        context: { executionCwd: dir, userDataRoot: dir, ...projectFolders(dir), artifactScopeId: "shell-runtime-test", retrievalSessionId: "shell-runtime-test", sessionId: "shell-runtime-test", toolUseId },
        spawnOwned: async (_command, options) => {
          policies.push(options?.onPayloadExit);
          return makeMockOwnedProcess({ stdout: streamOf(""), exited: exit.promise });
        },
        env: {},
        operations: commandOutputOps("raw output\n", { writeScript: async (path, content) => { await Bun.write(path, content); return content.length; } }),
        platform: process.platform,
        tempDir: dir,
        executionOutputThrottleMs: 0,
        postExitDrainGraceMs: 10,
      });
      expect(policies).toEqual([who === "person" ? "end-descendants" : undefined]);
      const launched = ["log", process.platform === "win32" ? "ps1" : "sh"].sort();
      expect(rawFiles()).toEqual(launched);

      exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
      await until(() => recorded.length === 1);
      // The raw output stays until its settled tail is durable.
      expect(rawFiles()).toEqual(launched);
      durable.resolve();
      if (who === "person") await until(() => rawFiles().length === 0);
      else {
        await Bun.sleep(5);
        // The agent reads its command's log after the end.
        expect(rawFiles()).toEqual(launched);
      }
    } finally {
      exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
      durable.resolve();
      await runtime.close();
    }
  });

  it("removes provisional process state when launch fails", async () => {
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const runtime = createShellRuntime(tasks);
    const launch = runtime.client.run({
      command: "fails",
      foreground: false,
      rawOutput: false,
      context: { executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), artifactScopeId: "shell-runtime-test", retrievalSessionId: "shell-runtime-test", sessionId: "shell-runtime-test" },
      spawnOwned: async () => { throw new Error("spawn rejected"); },
      env: {},
      operations: makeMockOps(),
      platform: "linux",
      tempDir: temporaryDirectory("fw-shell-runtime-"),
      executionOutputThrottleMs: 0,
    });

    await expect(launch).rejects.toThrow("spawn rejected");
    expect(tasks.processRecords()).toEqual([]);
    await runtime.close();
  });
});
