import type { EnvCaptureResolver } from "../../../../infra/environment/env-detection.js";
import type { OutputFiles } from "../../../../workflows/output-contract/accept.js";
import type { HostEnvironment } from "../../llm/history/runtime-reminders.js";
import type { StreamingEditValidationService } from "../edit/streaming-edit-validation.js";
import type { KernelToolDeps } from "../kernel-tool-deps.js";
import type { RuntimeTool, ToolContext, ToolResult } from "../types.js";

/**
 * What one agent works in (ARCH-RUNTIME-097): it answers for the files, the directories, and the platform that the
 * agent's workspace tools meet. The project's computer is the local one (`local-environment.ts`), and one module can
 * contribute another (ARCH-STRUCTURE-048). An agent keeps its environment for its whole run, and its children inherit
 * it. A caller asks the environment and never which one it is.
 *
 * Every path in and out is an absolute path as the project's computer spells it, so callers compare paths with this
 * process's own path rules. An environment with another platform translates. A read that the environment cannot answer
 * rejects; only `pathExists` and `fileExists` answer false for a path that is not there.
 *
 * Instruction files are no part of it: they always come from the project's computer.
 */
export interface ExecutionEnvironment {
  /** The facts that the environment reminder states of `cwd`, current at the call. The loop reads them before each
   *  model request, with no file call on the calling thread. */
  facts(cwd: string): Promise<HostEnvironment>;
  /** The `<env>` block of a directory. `home` reads it on the project's computer. */
  snapshot(scope: Parameters<EnvCaptureResolver>[0], home: EnvCaptureResolver): ReturnType<EnvCaptureResolver>;
  /** The canonical path of the existing directory that `requested` names from the directory `from`
   *  (ARCH-DIRECTORIES-008). Rejects with a reason that names the directory by `label`. */
  directory(from: string, requested: string, label: string): Promise<string>;
  /** The physical path that a change of `path` reaches, with every link resolved. The part that does not exist yet stays
   *  as named. Two names of one file give one path, so the dispatcher orders calls and its gates judge them by it
   *  (ARCH-TOOLS-004). */
  mutationPath(path: string): Promise<string>;
  /** The path checks and bounded reads of the handoff validation. */
  readonly files: OutputFiles;
  /** The image file that `path` names for the call of `context`, as the agent's read tool returns it. */
  loadImage(path: string, context: Pick<ToolContext, "executionCwd" | "readToolPath">): Promise<ToolResult>;
  /** The tool of one registration as the agent's calls run it. A tool that needs the workspace prepares, judges, and
   *  executes each call where the files are; every other tool comes back as it is. What a model reads of the tool never
   *  changes, because every agent of a chat tree sends the same tool bytes (ARCH-CONTEXT-018). */
  tool(registrationId: string, tool: RuntimeTool, kernel: KernelToolDeps): RuntimeTool;
  /** The service that checks the agent's edits against its files while they stream, or undefined for none. `home` checks
   *  them against the files of the project's computer. */
  streamingEditValidation(home: StreamingEditValidationService): StreamingEditValidationService | undefined;
}
