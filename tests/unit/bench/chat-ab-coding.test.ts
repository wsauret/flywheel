import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codingRedaction, judgeBlocks } from "../../../bench/chat-ab/block-judge.js";
import { acceptanceTestPaths, captureCodingCell, codingMessage, findCodingTask, type CodingTask } from "../../../bench/chat-ab/coding-task.js";
import { codingFamily } from "../../../bench/chat-ab/coding-family.js";
import { parseCodingDesign } from "../../../bench/chat-ab/coding-ab-design.js";
import { captureCodingPatch, subjectToolchainEnv } from "../../../bench/chat-ab/coding-trial.js";
import type { OwnedCommandRunner } from "../../../src/infra/owned-command.js";
import type { LauncherScope } from "../../../src/infra/process-supervisor.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { unavailableBenchmarkAccounting } from "../../../src/orchestration/modules/development/benchmark/accounting/evidence.js";

const temporary = temporaryDirectories();

describe("coding task", () => {
  test("gives the subject cargo and rustup only when its case staged them", async () => {
    const toolchain = temporary("coding-toolchain-");
    const shared = { GOPATH: join(toolchain, "go"), PNPM_HOME: join(toolchain, "pnpm") };
    expect(subjectToolchainEnv(toolchain, "/usr/bin")).toEqual(shared);
    await mkdir(join(toolchain, "cargo"));
    expect(subjectToolchainEnv(toolchain, "/usr/bin")).toEqual({
      ...shared, PATH: `/usr/bin:${join(toolchain, "cargo/bin")}`,
      CARGO_HOME: join(toolchain, "cargo"), RUSTUP_HOME: join(toolchain, "rustup"),
    });
  });

  test("does not publish model.patch when Git exits after writing only a prefix", async () => {
    const directory = temporary("coding-patch-");
    const exit = { code: 128, signal: null, statusOf: "payload", ownership: "surrendered" } as const;
    const launcher: LauncherScope = {
      open: () => launcher,
      adoptOwned: async () => ({ kind: "refused" }),
      close: async () => ({ settled: true }),
      spawnOwned: async () => ({
        pid: 10, token: "fixture", stdin: undefined, stderr: undefined,
        stdout: new Blob(["partial diff"]).stream(),
        exited: Promise.resolve(exit), terminate: async () => exit,
      }),
    };
    const patch = join(directory, "model.patch");
    await expect(captureCodingPatch({
      launcher, artifactDir: directory, projectRoot: directory, env: {}, wrapCommand: command => command,
    }, "a".repeat(40), patch)).rejects.toThrow("Committed patch capture failed");
    await expect(readFile(patch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("settles expired Git capture without publishing model.patch", async () => {
    const directory = temporary("coding-patch-timeout-");
    const exit = { code: 0, signal: null, statusOf: "payload", ownership: "surrendered" } as const;
    const completion = Promise.withResolvers<typeof exit>();
    let terminated = false;
    let closed = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial diff"));
        void completion.promise.then(() => controller.close());
      },
    });
    const launcher: LauncherScope = {
      open: () => launcher,
      adoptOwned: async () => ({ kind: "refused" }),
      close: async () => { closed = true; return { settled: true }; },
      spawnOwned: async () => ({
        pid: 10, token: "fixture", stdin: undefined, stderr: undefined, stdout, exited: completion.promise,
        terminate: async () => { terminated = true; completion.resolve(exit); return exit; },
      }),
    };
    const path = join(directory, "model.patch");
    const naturalExit = setTimeout(() => completion.resolve(exit), 25);
    try {
      await expect(captureCodingPatch({
        launcher, artifactDir: directory, projectRoot: directory, env: {}, wrapCommand: command => command,
      }, "a".repeat(40), path, 1)).rejects.toThrow("Committed patch capture timed out");
      expect(terminated).toBe(true);
      expect(closed).toBe(true);
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      clearTimeout(naturalExit);
    }
  });

  test("states the bug, the constraints, and the workflow shape", () => {
    const message = codingMessage({ summary: "Repair the lock.", constraints: ["Keep the API."], workflow: "review" });
    expect(message).toStartWith("Repair the lock.\n\nConstraints:\n- Keep the API.");
    expect(message).toContain("two independent reviewers");
    expect(message).toContain("`confirmed` (true or false)");
    expect(codingMessage({ summary: "Repair the lock.", constraints: ["Do not change tests."], workflow: "review" })).toContain("test outside the repository");
  });

  test("fans out independent problems and selects each acceptance file once", async () => {
    const task = await findCodingTask("multi-site-battery-01");
    expect(task?.workflow).toBe("fan-out");
    expect(acceptanceTestPaths(task!.testIds)).toEqual([
      "./acceptance/truncate-field.test.ts",
      "./acceptance/repeat-coalescer.test.ts",
      "./acceptance/session-fair-admission.test.ts",
      "./acceptance/skill-id.test.ts",
    ]);
    expect((await findCodingTask("config-lock-first-write"))?.workflow).toBe("review");
    const message = codingMessage(task!);
    expect(message).toContain("one lane for each independent problem");
    expect(message).not.toContain("two independent reviewers");
  });

  test("offers every arm the same constraints without asking for delegation in either task shape", async () => {
    const design = parseCodingDesign(JSON.parse(await readFile(new URL("../../../bench/chat-ab/examples/coding-orchestration.json", import.meta.url), "utf8")), "fixture");
    const tasks = await codingFamily.loadTasks(design.tasks, { action: "plan", results: "", dryRun: true, keepSandboxes: false, reservedEvaluation: false }, design);
    expect(new Set(tasks.map(task => task.workflow))).toEqual(new Set(["review", "fan-out"]));
    for (const task of tasks) {
      const requests = Object.keys(design.treatments).map(arm => codingFamily.message(task, arm, "flywheel"));
      expect(new Set(requests).size).toBe(1);
      expect(requests[0]).toContain(task.summary);
      for (const constraint of task.constraints) expect(requests[0]).toContain(constraint);
      expect(requests[0]).not.toMatch(/workflow|subagent|\bagents\b|reviewer|parallel|lane|delegat/i);
      expect(codingFamily.taskIdentity(task)).toMatchObject({ neutralRequest: requests[0] });
    }
  });

  test.each(["capture-refusal", "test-failure"] as const)("captures %s through the shared sandbox boundary", async (mode) => {
    const directory = temporary("coding-capture-");
    const acceptanceDir = temporary("coding-acceptance-");
    await writeFile(join(acceptanceDir, "test.ts"), "// synthetic\n");
    const task: CodingTask = {
      id: "synthetic", role: "development", tasksDir: directory, taskDir: directory, acceptanceDir,
      sandbox: { commit: "fixture", paths: ["."] }, timeoutMs: 1000, summary: "Synthetic", constraints: [], workflow: "review",
      testIds: ["a.test.ts > missing", "acceptance/test.ts > fails", "acceptance/test.ts > passes"],
      contentIdentity: "", qualificationIdentity: "", referencePatch: "",
    };
    const testPaths: string[][] = [];
    const run: OwnedCommandRunner = async (command) => {
      let stdout = "";
      if (command.includes("diff") && !command.includes("--numstat")) stdout = mode === "capture-refusal" ? `+example = sk-${"a".repeat(40)}\n` : "+ordinary edit\n";
      if (command[0] === "bun") {
        testPaths.push(command.filter((arg) => arg.startsWith("./")));
        const report = command.find((arg) => arg.startsWith("--reporter-outfile="))!.slice("--reporter-outfile=".length);
        await writeFile(report, '<testsuites><testsuite name="acceptance/test.ts" file="acceptance/test.ts"><testcase name="fails"><failure message="synthetic"/></testcase><testcase name="passes"/></testsuite></testsuites>');
      }
      return { exitCode: command[0] === "bun" ? 1 : 0, stdout, stdoutBytes: new TextEncoder().encode(stdout), stderr: "", timedOut: false };
    };
    const sandbox = { dir: directory, home: directory, baseline: "baseline", dispose: async () => {} };
    if (mode === "capture-refusal") {
      await expect(captureCodingCell(task, sandbox, run)).rejects.toThrow("captured diff contains recognized credential bytes");
      expect(testPaths).toEqual([]);
    } else {
      expect((await captureCodingCell(task, sandbox, run)).acceptance).toEqual({
        allPass: false, passed: 1, total: 3,
        tests: { "a.test.ts > missing": "missing", "acceptance/test.ts > fails": "fail", "acceptance/test.ts > passes": "pass" },
      });
      expect(testPaths).toEqual([["./a.test.ts", "./acceptance/test.ts"]]);
    }
  });

  test("hides each subject's workflow mechanism without changing task code or losing the final report", async () => {
    const redaction = codingRedaction("claude-haiku-5-5");
    expect(redaction.redact("Claude Code ran scratch/workflows/fix.workflow.yaml and .flywheel/sessions/a on claude-haiku-5-5")).not.toMatch(/workflow\.yaml|\.flywheel|haiku|Claude Code/i);
    const code = 'export function fix(input) { return "debug"; }';
    const diff = `diff --git a/src/work.ts b/src/work.ts\n+${code}\ndiff --git a/scratch/workflows/helper.workflow.js b/scratch/workflows/helper.workflow.js\n+const mechanism = "js arm leak";\ndiff --git a/bench/chat-ab/workflow-authorship/handcrafted/brief.txt b/bench/chat-ab/workflow-authorship/handcrafted/brief.txt\n+frozen arm leak\ndiff --git a/new.workflow.yaml b/new.workflow.yaml\n+phase: invented-plan\n+brief: authored arm leak\n`;
    const prompts: string[] = [];
    const accounting = unavailableBenchmarkAccounting("fixture");
    await judgeBlocks({
      model: { async complete(prompt) {
        prompts.push(prompt);
        return { text: '{"correctA":"yes","correctB":"yes","winner":"tie","rationale":"Same fix"}', accounting };
      } },
      [Symbol.asyncDispose]: async () => {},
    }, codingRedaction("claude-sonnet-5-5"), [{
      test: "blind", task: "blind", repeat: 0, request: `Repair this code: ${code}`,
      reference: `Reference: ${code}`,
      reports: { a: `Create Spec finished. Review Spec passed. \`fix\` completed. Phase "debug" passed. Workflow ab12cd34 finished. Kept ${code}\n\`\`\`ts\n${code}\n\`\`\``, b: "Only task B finished. Create Spec is a task phrase in B, not a workflow." },
      changes: { a: diff, b: `diff --git a/src/work.ts b/src/work.ts\n+${code}\n` },
      workflowReferences: {
        a: { ids: ["ab12cd34"], labels: ["invented-plan", "Create Spec", "Review Spec", "fix", "debug"] },
        b: { ids: [], labels: ["Only task B"] },
      },
    }], ["a", "b"]);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/authored arm leak|js arm leak|frozen arm leak|Create Spec finished|Review Spec|invented-plan|`fix`|Only task B|ab12cd34|Phase "debug"/);
      expect(prompt.match(/export function fix\(input\) \{ return "debug"; \}/g)).toHaveLength(6);
      expect(prompt).toContain("Kept export function fix");
      expect(prompt).toContain("Create Spec is a task phrase in B, not a workflow.");
      expect(prompt).toContain("### Final report");
    }
  });
});
