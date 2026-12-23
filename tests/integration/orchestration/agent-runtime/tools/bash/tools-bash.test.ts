import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { capabilityAccessHolding, makeContext } from "../../../../../unit/orchestration/agent-runtime/tools/_fixtures.js";
import { bashExecution, dispatchTool } from "../../../../../unit/orchestration/agent-runtime/tools/bash/_bash-fixtures.js";
import { createPersistentProcessManager } from "../../../../../../src/infra/supervision/persistent/persistent-process-manager.js";
import { MAX_FILE_EDIT_BYTES } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/retained-file-edit-host.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { bashMutationHarness } from "../../../../../unit/orchestration/agent-runtime/tools/bash/private-copy/_bash-mutations-harness.js";

const bashDefinition = createBashDefinition(bashExecution());

beforeAll(async () => {
  await loadBashParser();
});

describe("bash tool: large project files", () => {
  const { project, runMutation } = bashMutationHarness(temporaryDirectories());

  it("updates and deletes files one byte above the text edit limit and retains both patches", async () => {
    // Short lines at both ends keep the retained patches small. Change the byte beyond the edit limit.
    const rows = "row\n".repeat(1024);
    const prefix = rows + "x".repeat(MAX_FILE_EDIT_BYTES - 2 * rows.length) + rows;
    const root = project([["big.bin", prefix + "a"], ["huge.log", prefix + "b"]]);
    const updated = Buffer.from(prefix + "c");
    const { result } = await runMutation(root, (cwd) => {
      fs.writeFileSync(path.join(cwd, "big.bin"), updated);
      fs.rmSync(path.join(cwd, "huge.log"));
    });

    expect(fs.readFileSync(path.join(root, "big.bin")).equals(updated)).toBe(true);
    expect(fs.existsSync(path.join(root, "huge.log"))).toBe(false);
    expect(result.content).toContain("Applied to the project:\nUpdated big.bin\nDeleted huge.log");
    expect(result.details).toMatchObject({ mutationEvidence: { applied: 2, retainedFiles: 2, notApplied: 0 } });
  }, 15_000);
});

describe("bash tool: real subprocess", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-bash-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports stdout and exit code but keeps the duration of fast commands in details", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    // Quoted, so it is one argument in either shell: PowerShell's `echo` is
    // `Write-Output`, which prints one line per object it is handed.
    const result = await bashDefinition.execute({ command: 'echo "hello world"' }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("hello world");
    expect(result.content).toContain("[exit code: 0]");
    expect(result.content).not.toContain("[exit code: 0 in");
    expect(result.details).toMatchObject({ exitCode: 0, durationMs: expect.any(Number) });
  });

  it("reports non-zero exit code in content without marking tool as errored", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await bashDefinition.execute({ command: "exit 42" }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("[exit code: 42]");
  });

  it("times out and returns error", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await bashDefinition.execute({ command: "sleep 0.5", timeout: 0.1 }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("timed out");
  }, 5_000);

  it("refuses shell-level backgrounding before applying an explicit timeout", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await bashDefinition.execute({ command: "sleep 5 & sleep 5", timeout: 0.2 }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("Shell-level backgrounding was not executed");
  });

  it("strips ANSI escape sequences from result content at the subprocess boundary", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    fs.writeFileSync(
      path.join(tmpDir, "ansi-output.ts"),
      'process.stdout.write("\\x1b[0mline one\\n\\x1b[32m[RUN]\\x1b[0m\\n")',
    );
    const result = await bashDefinition.execute(
      { command: "bun ansi-output.ts" },
      ctx,
    );
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("line one\n[RUN]");
    expect(result.content).not.toContain("\u001b");
  });

  it("rejects interactive command after shell separator", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    expect(await bashDefinition.executionPolicy?.({ command: "echo hi && vim file.txt" }, ctx)).toContain("Interactive command detected");
  });

  it("returns aborted when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = makeContext({ executionCwd: tmpDir, signal: controller.signal });
    const result = await bashDefinition.execute({ command: "echo should not run" }, ctx);
    expect(result.outcome).toBe("interrupted");
    expect(result.content).toContain("aborted before it started");
  });
});

describe("bash tool: host shell multi-line quoting and persistent launch", () => {
  const persistentProcessManager = createPersistentProcessManager();
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-bash-host-"));
  });

  afterEach(async () => {
    // A persistent process holds its working directory open, and Windows
    // refuses to remove a directory a process is sitting in. `releaseAll`
    // surrenders ownership without ending anything, so every process a case
    // started is stopped before its scratch directory goes.
    const client = persistentProcessManager.client();
    try {
      for (const record of await client.list()) await client.stop(record.id);
    } finally {
      client.close();
    }
    persistentProcessManager.releaseAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // These two run the host's real shell, so each states the multi-line quoting
  // its own shell has: a Bash heredoc, and a PowerShell here-string. What both
  // prove is that the wrapper leaves a delimiter alone on its own line.
  it.skipIf(process.platform === "win32")("executes heredoc commands", async () => {
    const result = await bashDefinition.execute({
      command: "python3 << 'EOF'\nprint('heredoc-ok')\nEOF",
    }, makeContext({ executionCwd: tmpDir }));
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("heredoc-ok");
    expect(result.content).toContain("[exit code: 0]");
  });

  it.skipIf(process.platform !== "win32")("executes here-string commands", async () => {
    const result = await bashDefinition.execute({
      command: ["$body = @'", "heredoc-ok", "'@", "Write-Output $body"].join("\n"),
    }, makeContext({ executionCwd: tmpDir }));
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("heredoc-ok");
    expect(result.content).toContain("[exit code: 0]");
  });

  it("runs persistent background commands", async () => {
    const persistentProcesses = persistentProcessManager.client();
    try {
      const ctx = makeContext({ executionCwd: tmpDir, persistentProcesses, admitPersistentProcess: () => true });
      // Production builds bash with this option when allow_persistent_processes is on.
      const result = await createBashDefinition({ ...bashExecution(), persistentProcesses: true }).execute({ command: "bun -e 'await Bun.sleep(30_000)'", background: true, persist_after_exit: true }, ctx);
      expect(result.outcome).toBe("ok");
      expect(result.content).toContain("Started persistent process");
      expect(result.content).toContain("PID:");
      expect((await persistentProcesses.list()).map((record) => record.status)).toEqual(["running"]);
    } finally {
      persistentProcesses.close();
    }
  });
});

describe("bash tool: held foreground command (real subprocess)", () => {
  let tmpDir: string;
  let scratchDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-bash-held-"));
    scratchDir = path.join(tmpDir, "scratch");
    fs.mkdirSync(scratchDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
  });

  const heldContext = (toolUseId: string) => makeContext({ executionCwd: tmpDir, scratchDir, toolUseId });

  it("reports the exit code a native program leaves", async () => {
    const command = process.platform === "win32" ? "cmd /c exit 3" : "sh -c 'exit 3'";

    const result = await bashDefinition.execute({ command }, heldContext("toolu_held_native_exit"));

    expect(result.details).toMatchObject({ background: false, exitCode: 3 });
    expect(result.content).toContain("[exit code: 3]");
  });

  it.skipIf(process.platform === "win32")("names a failure that the last pipeline hides, and keeps the exit code and the output", async () => {
    fs.writeFileSync(path.join(tmpDir, "file"), "text\n");
    const content = async (command: string) => String((await dispatchTool(bashDefinition, { command }, heldContext("toolu_pipeline"))).content);
    const hidden = "[An earlier command of the last pipeline failed with exit code 3. Exit code 0 is from its last command.]\n";

    for (const setting of ["", "set -e; ", "set -u; ", "set -C; ", "IFS=0; ", "trap 'echo no' ERR; "]) {
      expect(await content(`${setting}sh -c 'echo out; exit 3' | tail -1`)).toBe(`out\n${hidden}[exit code: 0]`);
    }
    expect(await content("set -x; sh -c 'exit 3' | tail -1")).not.toContain("PIPESTATUS");
    expect(await content("yes | head -1")).toBe("y\n[exit code: 0]");
    expect(await content("rg nothing file | head")).toBe("(no output)\n[exit code: 0]");
    expect(await content("trap 'echo bye' EXIT; sh -c 'exit 3' | tail -1")).toBe("bye\n[exit code: 0]");
    expect(await content("exec sh -c 'echo replaced'")).toBe("replaced\n[exit code: 0]");
    expect(await content("echo a\nif then")).toContain("line 4: syntax error");
    expect(fs.readdirSync(scratchDir).filter((name) => name.startsWith("flywheel-agent-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("marks a search that found nothing, and no search that could not run", async () => {
    fs.writeFileSync(path.join(tmpDir, "file"), "text\n");
    const details = async (command: string) => (await dispatchTool(bashDefinition, { command }, heldContext("toolu_search"))).details;

    expect(await details("rg nothing file")).toMatchObject({ exitCode: 1, noMatch: true });
    expect(await details("rg '(' file")).not.toHaveProperty("noMatch");
    expect(await details("cd missing && rg text")).not.toHaveProperty("noMatch");
    expect(await details("rg text file > missing/out")).not.toHaveProperty("noMatch");
  });

  it.skipIf(process.platform === "win32")("keeps the recorded status of a background command private to the account", async () => {
    const notified = Promise.withResolvers<string>();
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: notified.resolve });
    await createBashDefinition(bashExecution(registry)).execute({ command: "sh -c 'exit 3' | tail -1", background: true }, makeContext({ executionCwd: tmpDir, scratchDir, toolUseId: "toolu_status", capabilityAccess: capabilityAccessHolding(["background-commands"]) }));
    expect(await notified.promise).toContain("failed with exit code 3. Exit code 0 is from its last command.]");
    const status = fs.readdirSync(scratchDir).find((name) => name.endsWith(".status"));
    expect(fs.statSync(path.join(scratchDir, status!)).mode & 0o777).toBe(0o600);
  });

  it("keeps a bounded log private to the account and leaves nothing behind for a small one", async () => {
    if (process.platform === "win32") return;

    const small = await bashDefinition.execute({ command: "echo small output" }, heldContext("toolu_held_small_real"));
    expect(small.content).toContain("small output");
    expect(fs.readdirSync(scratchDir).filter((name) => name.startsWith("flywheel-agent-"))).toEqual([]);

    const large = await bashDefinition.execute({ command: "head -c 2000000 /dev/zero | tr '\\0' x" }, heldContext("toolu_held_large_real"));
    const named = large.retainedFullContent?.path ?? "";
    expect(named.startsWith(scratchDir)).toBe(true);
    expect(fs.statSync(named).size).toBe(2_000_000);
    expect(fs.statSync(named).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(scratchDir).filter((name) => name.startsWith("flywheel-agent-"))).toEqual([path.basename(named)]);
  });
});
