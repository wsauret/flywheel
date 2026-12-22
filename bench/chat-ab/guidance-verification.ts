import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import type { ToolContext, ToolResult } from "../../src/orchestration/agent-runtime/tools/types.js";
import { captureExperimentTree } from "../../src/orchestration/modules/experiments/git/git-operations.js";

/** Compare one plain shell invocation without treating metacharacters or selectors as part of the rubric. */
export function guidanceCommand(command: string): string {
  return command.trim().replace(/[ \t]+/g, " ");
}

/** Observe the native test at both ends of its actual foreground invocation, without running another test. */
export async function observeGuidanceVerification(
  command: string, expected: string, context: ToolContext, run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const { projectRoot, executionCwd, scratchDir, spawnOwned } = context;
  if (guidanceCommand(command) !== expected || !scratchDir || !spawnOwned) return run();
  const tree = async (): Promise<string | undefined> => {
    try {
      if (await realpath(executionCwd) !== await realpath(projectRoot)) return undefined;
      await mkdir(scratchDir, { recursive: true });
      return await captureExperimentTree({ cwd: executionCwd, scratchDir, run: ownedCommandRunner({ spawnOwned }) });
    } catch {
      return undefined;
    }
  };
  const before = await tree();
  const result = await run();
  const { details } = result;
  if (!before || result.outcome !== "ok" || typeof details !== "object" || details === null
    || !("background" in details) || details.background !== false || !("exitCode" in details) || details.exitCode !== 0) return result;
  const after = await tree();
  return after ? { ...result, details: { ...details, guidanceVerification: { before, after } } } : result;
}

/** Add the observation to the worker's disposable, selected source only. Refuse a different command boundary. */
export async function stageGuidanceVerification(source: string, command: string): Promise<void> {
  const bash = join(source, "src/orchestration/agent-runtime/tools/bash/bash.ts");
  const observer = join(source, "bench/chat-ab/guidance-verification.ts");
  const text = await readFile(bash, "utf8");
  const schema = "const SynchronousBashResultDetailsSchema = Schema.Struct({";
  const foreground = "      : await launch();";
  if (text.split(schema).length !== 2 || text.split(foreground).length !== 2) {
    throw new Error("Guidance cannot observe this revision's Bash command boundary");
  }
  await mkdir(dirname(observer), { recursive: true });
  await copyFile(import.meta.path, observer);
  await writeFile(bash, [
    'import { observeGuidanceVerification } from "../../../../../bench/chat-ab/guidance-verification.js";',
    text.replace(schema, `${schema}\n  guidanceVerification: Schema.optionalKey(Schema.Struct({ before: Schema.String, after: Schema.String })),`)
      .replace(foreground, `      : background ? await launch() : await observeGuidanceVerification(command, ${JSON.stringify(command)}, context, launch);`),
  ].join("\n"));
}
