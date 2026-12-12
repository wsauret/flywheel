import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ownedCommandRunner } from "../../../src/infra/owned-command.js";
import { createLauncherScope, createProcessSupervisor, guardianCommand } from "../../../src/infra/process-supervisor.js";
import { parseJUnitReport } from "../../../src/orchestration/modules/development/benchmark/implement-task/junit-report.js";
import { initSandboxRepository, runCheckedSandboxCommand, runSandboxCommand } from "../../../src/orchestration/modules/development/benchmark/sandbox-command.js";

/** Prepare only the starter file. For grading, apply the captured patch before restoring hidden tests. */
export async function runBunTask(): Promise<void> {
  const [action, task, cwd, patch, report] = process.argv.slice(2);
  if (!task || !cwd) throw new Error("Expected a task directory and workspace");
  await copyFile(join(task, "candidate.ts"), join(cwd, "index.ts"));
  if (action === "prepare") return;
  if (action !== "grade" || !patch || !report) throw new Error("Expected grade with patch and report paths");

  await using cleanup = new AsyncDisposableStack();
  const supervisor = createProcessSupervisor({ guardianCommand: guardianCommand() });
  cleanup.defer(() => supervisor.dispose());
  const scope = createLauncherScope(supervisor);
  cleanup.defer(async () => {
    const closure = await scope.close();
    if (!closure.settled) throw new Error(`Adapter did not settle: ${closure.reason}`);
  });
  const run = ownedCommandRunner(scope);
  const sandbox = { cwd, sandboxDir: cwd };
  await initSandboxRepository(run, sandbox);
  if (Bun.file(patch).size) await runCheckedSandboxCommand(run, ["git", "apply", "--whitespace=nowarn", patch], sandbox);
  const hidden = join(cwd, "hidden.test.ts");
  await rm(hidden, { force: true });
  await copyFile(join(task, "hidden.ts"), hidden);
  const xml = Bun.file(`${report}.xml`);
  const result = await runSandboxCommand(run, [
    "bun", "test", "--reporter=junit", `--reporter-outfile=${report}.xml`, "./hidden.test.ts",
  ], { ...sandbox, timeoutMs: 30_000 });
  const junit = await xml.exists() ? await xml.text() : "";
  const { exitCode, timedOut, stderr } = result;
  const checks = Object.fromEntries([...parseJUnitReport(junit)].map(([id, outcome]) => [id, outcome === "pass" && !timedOut]));
  await Bun.write(report, JSON.stringify({ checks, evidence: { exitCode, timedOut, stderr, junit } }));
}
