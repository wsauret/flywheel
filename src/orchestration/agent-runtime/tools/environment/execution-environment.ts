import type { EnvCaptureResolver } from "../../../../infra/environment/env-detection.js";
import type { UnlandedWork } from "../../../../infra/substrate/file-mutations/unlanded-work.js";
import type { OutputFiles } from "../../../../workflows/output-contract/accept.js";
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js";
import type { HostEnvironment } from "../../llm/history/runtime-reminders.js";
import type { StreamingEditValidationService } from "../edit/streaming-edit-validation.js";
import type { KernelToolDeps } from "../kernel-tool-deps.js";
import type { RuntimeTool, ToolContext, ToolResult } from "../types.js";

/** What the model request reads from the environment before the agent makes a tool call. */
interface RequestEnvironment {
  /** The facts that the environment reminder states of `cwd`, current at the call. The loop reads them before each
   *  model request, with no file call on the calling thread. An environment that the agent cannot use any more rejects
   *  with `EnvironmentUnavailable` (`runtime-errors.ts`), which ends the attempt with that reason at once. Any other
   *  rejection reads as a fault that can clear, so an unattended agent's run starts again after a pause. */
  facts(cwd: string): Promise<HostEnvironment>;
  /** The `<env>` block of a directory. `home` reads it on the project's computer. */
  snapshot(scope: Parameters<EnvCaptureResolver>[0], home: EnvCaptureResolver): ReturnType<EnvCaptureResolver>;
}

/**
 * What one agent works in (ARCH-RUNTIME-097): it answers for the files, the directories, and the platform that the
 * agent's workspace tools meet. The project's computer is the local one (`local-environment.ts`), and one module can
 * contribute another (ARCH-STRUCTURE-048). An agent keeps its environment for its whole run. A nested child that works in its
 * parent's copy of the work tree shares its parent's. A chat's direct children get their own. A caller asks the environment and never which one it is.
 *
 * Every path in and out is an absolute path as the project's computer spells it, so callers compare paths with this
 * process's own path rules. An environment with another platform translates. A read that the environment cannot answer
 * rejects; only `pathExists` and `fileExists` answer false for a path that is not there.
 *
 * Instruction files are no part of it: they always come from the project's computer.
 */
export interface ExecutionEnvironment extends RequestEnvironment {
  /** One small word for where the tools run, which the agent's row shows. Undefined on the project's computer. */
  readonly label?: string;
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
  /** The agent's own copy, or undefined when tools edit the project directly. A chat keeps the same copy
   *  throughout a lease, but can change placement between leases. */
  readonly workCopy: WorkCopy | undefined;
}

/** Why the changes in a work copy land: the agent hands off, it starts a child that works outside the copy, its turn waits
 *  for a Resume, or its run ends without an accepted handoff. */
export type LandingPurpose = "handoff" | "child" | "pause" | "end";

/** What became of the changes. `unlanded` is final for a handoff and an end, which fail the attempt (ARCH-SESSIONS-059);
 *  after a pause the changes stay in the copy, and a later landing brings them. */
type Landing = { readonly kind: "landed" } | { readonly kind: "unlanded"; readonly work: UnlandedWork };

/** A conflict waits in the files of the copy. `text` tells the agent which files, and what to do. */
interface RefusedLanding { readonly kind: "refused"; readonly text: string }

/**
 * An agent's copy of its work tree, which lies outside the project's computer. Its changes reach the directory there only
 * by a landing (ARCH-TOOLS-096), which takes the files as they are at that moment. Landings of one copy run in the order
 * of the calls, and one that finds no change costs little.
 *
 * A `pause` landing with no release after it means that the agent waits in this runtime and keeps this environment. The
 * implementation can suspend what lies behind it. `continues` tells that the agent goes on with the same object, which can
 * be hours later, so the implementation then continues or replaces what it suspended. Only after a release does a Resume
 * open the environment again.
 *
 * The agent that opened the environment owns the landings at its handoff and its ends, and the release. A child that
 * shares the copy only works in it.
 */
export interface WorkCopy {
  /** Whether `path` lies in the copied work tree. A child whose directory does works in this copy (ARCH-SESSIONS-058),
   *  and a file that does exists for others only once it landed. `path` is canonical, as `ExecutionEnvironment.directory`
   *  and `mutationPath` return it, and does not have to exist. */
  holds(path: string): boolean;
  /** The worktrees, branches, commits, and stashes in the copy whose content no landing brings back, as text for the
   *  agent (ARCH-TOOLS-099). Each is named once, so a later call names only new ones, or answers undefined. */
  leftBehind(signal?: AbortSignal): Promise<string | undefined>;
  /** Lands the changes. Only a purpose whose agent can act on a conflict gets a refusal. The implementation counts the
   *  conflicts, and answers `unlanded` after a bounded number of refusals. A pause and an end leave no conflict markers.
   *  Rejects promptly when `signal` aborts, and then keeps the changes. The implementation settles such a cut landing
   *  before it acts on a release that follows, because the caller waits for neither. */
  land(purpose: "handoff" | "child", signal?: AbortSignal): Promise<Landing | RefusedLanding>;
  land(purpose: "pause" | "end", signal?: AbortSignal): Promise<Landing>;
  /** What did not land yet, for a landing that rejected: the changed files, and the name of the kept changes. It answers
   *  at once from what the implementation knows, also while the connection to the copy hangs. */
  kept(): Pick<UnlandedWork, "files" | "kept">;
  /** A session goes on in the copy: a child that shares it continues its earlier run, or the agent goes on after a `pause`
   *  landing, whose commands and children need the copy before it makes a call. Settles once `commands` holds each command
   *  of the session that still runs in the copy, because its restored wait counts them (ARCH-TOOLS-095). */
  continues(sessionId: string, commands: BackgroundWorkRegistry): Promise<void>;
  /** The run of a child that shared the copy ended or paused, so the commands that it left there end. Not called when the
   *  next runtime continues the child. */
  childEnded(sessionId: string): void;
  /** Tells that this runtime uses the copy no more, after the last landing. The caller does not wait for what follows.
   *  It speaks only for the `open` that gave this environment. A Resume that overtakes a Cancel opens the session's
   *  environment again before the Cancel releases its own. That `open` waits for the release, so two runs never share one
   *  environment object.
   *  - `settled`: the agent's run ended. A Resume, which a canceled agent never gets, opens the environment again and continues from the kept changes.
   *  - `paused`: the agent waits for a Resume, which opens the environment again.
   *  - `handed_over`: this runtime leaves, and the next one continues the agent with the same copy. Nothing landed. */
  release(cause: "settled" | "paused" | "handed_over"): void;
}
