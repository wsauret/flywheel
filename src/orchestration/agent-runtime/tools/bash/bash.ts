import { Schema } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MutationEvidenceSchema } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import { withDeadline } from "../../../../infra/timing/with-deadline.js";
import { processLoginShellPath } from "../../../../infra/environment/login-shell-path.js";
import { SCRATCH_MUTATIONS_DIR } from "../../../../infra/platform/files/paths.js";
import { interceptBashCommand, type BashPolicyOptions, type ResolvedShellCommands } from "./policy/bash-command-policy.js";
import type { ShellDialect } from "./policy/bash-write-words.js";
import { recordShellFileReads, recordShownFileVersions } from "./bash-file-reads.js";
import { gitChanges, observeWrittenFiles, repositoryCommands } from "./bash-write-credit.js";
import { hasShellBackgroundJob } from "./policy/bash-parser.js";
import { bashToolSurface, type BashSurfaceOptions, type FileEditToolName } from "./bash-guidance.js";
import { movedDataNotice, placedPathInput, resolveToolPath } from "../files/tool-paths.js";
import { namesFormerDataDir } from "../../../workspace-state/former-data-folder.js";
import { checkNumericRange } from "../input/numeric-input.js";
import { isNestedToolCall } from "../../../../infra/substrate/runtime-facts/runtime-tool-records.js";
import { boundedStringCodeModeOutput, type AdvertisedTool, type BashOperations, type BoundedStringCodeModeOutput, type DispatchedToolContext, type RuntimeTool, type RuntimeToolInput, type ShellCommand, type ToolAdmissionContext, type ToolContext, type ToolResult } from "../types.js";
import type { RuntimePlatform } from "./bash-script.js";
import type { ForegroundBashHold, ForegroundBashHoldController } from "../../../session/control/background-work/foreground-bash-hold.js";
import { DEFAULT_FOREGROUND_HOLD_MS } from "../kernel-tool-deps.js";
import type { LineRanker, ShellRuntimeClient } from "./execution/shell-runtime-types.js";
import { DEFAULT_EXECUTION_OUTPUT_THROTTLE_MS, POST_EXIT_DRAIN_GRACE_MS } from "./execution/shell-execution.js";
import { createToolEnvironmentFactory, refuseBackgroundWork, runPersistentCommand } from "./shell-environment.js";
import { runInPrivateCopy, type MutationExecution } from "./private-copy/bash-project-mutation.js";
import { harnessShellRestriction, restrictedLauncher, type ShellRestriction } from "./shell-restriction.js";
import { WATCH_DEFAULT_DEADLINE_SEC } from "./execution/watch-stream.js";
import { locatedShellSummary, normalizeShellSummary } from "../../../../infra/substrate/output/tools/shell-summary.js";



interface BashInput {
  [key: string]: unknown;
}

const log = Log.create({ service: "agent-bash" });

const MAX_TIMEOUT_SEC = 3600;

/** How long a Git command that changes the repository waits until git-ai can record it (ARCH-TOOLS-089). */
const ATTRIBUTION_WAIT_MS = 10_000;

/** Structured execution evidence carried on current Bash results. */
const SynchronousBashResultDetailsSchema = Schema.Struct({
  background: Schema.Literal(false),
  exitCode: Schema.Number,
  durationMs: Schema.Number,
  /** The command is a search that ran correctly and found no match (PI-INTERACTION-238). Absent for every other
   *  command and in a result recorded before the field existed, so it needs no conversion. */
  noMatch: Schema.optionalKey(Schema.Literal(true)),
  hiddenFailure: Schema.optionalKey(Schema.Literal(true)),
  /** What a mutating command did to the project; absent for every other command. */
  mutationEvidence: Schema.optionalKey(MutationEvidenceSchema),
});
/** Why a held command left its tool call while it still ran. A record written
 *  before a planned replacement could move a command (`replacement`) carries
 *  one of the other two values and parses unchanged. */
const BashReleaseReasonSchema = Schema.Literals(["runtime_cap", "user_detach", "replacement"]);
const ManagedBashResultDetailsSchema = Schema.Struct({
  background: Schema.Literal(true),
  releaseReason: BashReleaseReasonSchema,
  durationMs: Schema.Number,
});
const ExplicitBackgroundBashResultDetailsSchema = Schema.Struct({
  background: Schema.Literal(true),
});
const BashResultDetailsSchema = Schema.Union([
  SynchronousBashResultDetailsSchema,
  ManagedBashResultDetailsSchema,
  ExplicitBackgroundBashResultDetailsSchema,
]);

const BashResultDetailsProjectionSchema = Schema.Struct({
  exitCode: Schema.optionalKey(Schema.Number),
  hiddenFailure: Schema.optionalKey(Schema.Literal(true)),
  noMatch: Schema.optionalKey(Schema.Literal(true)),
  durationMs: Schema.optionalKey(Schema.Number),
  background: Schema.optionalKey(Schema.Boolean),
  releaseReason: Schema.optionalKey(BashReleaseReasonSchema),
});
type BashResultDetails = typeof BashResultDetailsProjectionSchema.Type;

export function parseBashResultDetails(value: unknown): BashResultDetails {
  if (typeof value === "object" && value !== null && Object.keys(value).length === 0) return {};
  const parsed = Schema.decodeUnknownSync(BashResultDetailsSchema, { onExcessProperty: "error" })(value);
  return {
    ...("exitCode" in parsed ? { exitCode: parsed.exitCode } : {}),
    ...("hiddenFailure" in parsed ? { hiddenFailure: parsed.hiddenFailure } : {}),
    ...("noMatch" in parsed ? { noMatch: parsed.noMatch } : {}),
    ...("durationMs" in parsed ? { durationMs: parsed.durationMs } : {}),
    ...("background" in parsed ? { background: parsed.background } : {}),
    ...("releaseReason" in parsed ? { releaseReason: parsed.releaseReason } : {}),
  };
}

/** The line that ends a completed foreground shell command result in an
 *  attempt whose handoff check reads command evidence. The model copies this id into the
 *  handoff's command records, and the check finds the call by it. Empty for every other call. */
function handoffCommandCitation(context: ToolContext, details: unknown): string {
  return context.handoff?.readCommandEvidence && context.toolUseId && details !== undefined && parseBashResultDetails(details).exitCode !== undefined
    ? `\n\n[toolUseId: ${context.toolUseId}]`
    : "";
}

/** Writes a file that a command start needs, and its missing folders, and
 *  resolves once it is complete. Every call runs on Bun's thread pool:
 *  `Bun.write` opens, writes, and closes a small file on the calling thread
 *  before it returns, so a file system that stands still would hold the
 *  executor's event loop. */
async function writeLaunchFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

export const defaultBashOperations: BashOperations = {
  writeScript: async (path, content) => {
    await writeLaunchFile(path, content);
    return Buffer.byteLength(content);
  },
  deleteScript: (path) => Bun.file(path).delete(),
  ensureDir: (path) => { mkdirSync(path, { recursive: true }); },
  // The agent's shell and the person's shell can prepare one scratch folder at
  // the same time, and `installSearchShims` takes a shim that exists as
  // finished. So the file takes its name only when it can run. Windows has no
  // search shims and no execute bit, and a rename there can fail over a
  // `bun.cmd` that a running command holds open, so it writes in place.
  writeExecutable: async (path, content) => {
    if (process.platform === "win32") return writeLaunchFile(path, content);
    const pending = `${path}.${randomUUID()}.tmp`;
    try {
      await writeLaunchFile(pending, content);
      await chmod(pending, 0o755);
      await rename(pending, path);
    } catch (error) {
      await rm(pending, { force: true });
      throw error;
    }
  },
};




/** The language of the shell that runs commands on `platform`. */
export function shellDialect(platform: RuntimePlatform): ShellDialect {
  return platform === "win32" ? "powershell" : "bash";
}

/** The shell policy's view of one call that runs in `cwd`. The command
 *  inherits this process's environment (`createToolEnvironmentFactory`), so
 *  its variables expand the same way here. A writing agent whose write guard
 *  is off has no write scope, so no target refuses its command; a read-only
 *  agent keeps its scratchpad scope whatever the guard says (PI-AGENT-068). */
export function shellPolicyOptions(context: ToolContext, cwd: string, platform: RuntimePlatform, readOnly: boolean, writeGuard: boolean): BashPolicyOptions {
  return {
    ...(context.capabilities ? { capabilities: context.capabilities } : {}),
    ...(readOnly || writeGuard ? { scope: { ...(context.commandFiles ? { temporaryDirectory: cwd } : {}), projectRoot: context.projectRoot, stateDir: context.stateDir, userDataRoot: context.userDataRoot, cwd, scratchDir: context.scratchDir, env: process.env, dialect: shellDialect(platform), readOnly } } : {}),
    ids: { sessionId: context.sessionId, toolUseId: context.toolUseId, modelRequestId: context.modelRequestId },
  };
}

/** The refusal of an input that the bash schema advertises to every agent of a
 *  chat tree but that this agent cannot use now (ARCH-CONTEXT-018). */
function unavailableInput(input: "background" | "persist_after_exit" | "watch", reason?: string): ToolResult {
  return { content: `The ${input} input of bash is unavailable to this agent now${reason === undefined ? "" : `: ${reason}`}. Do not send it again.`, outcome: "error" };
}

/** What the bash tool advertises. Every agent of a chat tree passes the same
 *  values (ARCH-CONTEXT-018), whether or not it can run the tool. */
interface BashAdvertisement {
  platform?: RuntimePlatform;
  /** The file edit tool this request offers, so the shell prompt names it. */
  fileEditTool?: FileEditToolName;
  /** Whether the description states the write roots of the shell write
   *  guard. True by default. */
  writeGuard?: boolean;
  /** False in a headless runtime: the schema offers no `mutates` field, so
   *  dispatch refuses one and every command runs in place. True by default. */
  mutatingDeclaration?: boolean;
  /** What the schema and description advertise beyond the fields above;
   *  `backgroundRefusal` and `persistentProcesses` decide what execution admits. */
  advertised?: Pick<BashSurfaceOptions, "background" | "persistence" | "has" | "unattendedChat">;
}

/** A script receives a command that ran as data, also on a nonzero exit or a deadline: its output without the exit
 *  line, whether that output was cut, the file with the full output or why none was saved, the exit code, the wall
 *  time, and the report of a mutating command's landing. A command that moved to managed work or started in the
 *  background has no exit code yet and carries `background: true` with the text that says so. A call that ran no
 *  command, such as a policy refusal, rejects with its text.
 *
 *  A cut result reaches the script after the tool-output boundary (`limitOutput`) saved its full output:
 *  `retainedFullContent` then names the file, and a `fullContent` that is still present was not saved. */
export const bashCodeModeOutput: BoundedStringCodeModeOutput = Object.freeze({
  kind: "bounded-string",
  encode: (result: ToolResult) => {
    const { content, outcome } = boundedStringCodeModeOutput.encode(result);
    let details: BashResultDetails;
    try { details = parseBashResultDetails(result.details ?? {}); } catch { return { outcome, content, script: "reject" } as const; }
    if (details.exitCode === undefined && details.background !== true) return { outcome, content, script: "reject" } as const;
    if (details.releaseReason === "replacement") return { outcome, content, script: "withhold" } as const;
    const truncated = result.retainedFullContent !== undefined || result.fullContent !== undefined;
    return {
      outcome,
      script: "json",
      content: JSON.stringify({
        output: result.commandOutput?.output ?? content,
        truncated,
        ...(result.retainedFullContent ? { full_output_path: result.retainedFullContent.path } : {}),
        ...(truncated && !result.retainedFullContent ? { full_output_error: "The full output could not be saved to disk." } : {}),
        ...(details.exitCode === undefined ? { background: true } : { exit_code: details.exitCode }),
        ...(details.durationMs === undefined ? {} : { wall_time_seconds: Math.round(details.durationMs / 100) / 10 }),
        ...(result.commandOutput?.landingReport === undefined ? {} : { mutation_report: result.commandOutput.landingReport }),
      }),
    } as const;
  },
});

/** The bash tool without its execution, for an agent that has no session
 *  shell runtime to run it in. */
export function advertisedBashTool(options: BashAdvertisement = {}): AdvertisedTool {
  return {
    name: "bash",
    action: "shell_exec",
    ...bashToolSurface({ ...options.advertised, ...(options.fileEditTool ? { fileEditTool: options.fileEditTool } : {}), mutatingDeclaration: options.mutatingDeclaration ?? true, writeGuard: options.writeGuard ?? true, platform: options.platform ?? process.platform }),
    // `timeout` counts seconds here, which another tool's `timeout` need not (ARCH-TOOLS-069).
    inputKeySynonyms: new Map([["timeout", ["timeout_seconds", "timeout_sec"]]]),
    // bash already escalates its own kill timer up to MAX_TIMEOUT_SEC; the
    // dispatcher's generic watchdog would either race that mechanism or
    // fire first on a legitimately long (up to 3600s) foreground command.
    unboundedDuration: true,
    codeModeOutput: bashCodeModeOutput,
    scriptResult: {
      type: "{ output: string; truncated: boolean; full_output_path?: string; full_output_error?: string; exit_code?: number; wall_time_seconds?: number; background?: true; mutation_report?: string }",
      note: "A nonzero exit resolves. Check exit_code or background. Rejects if no command ran.",
    },
    // Each call is a fresh isolated owned process with no shared session
    // state; same-batch commands are self-selected independent by the model,
    // and residual conflicts fail loudly in the command's own output.
    isConcurrencySafe: true,
  };
}

/** The bash tool. Every command runs as a managed process of `shell`, whose
 *  registry tracks it; a foreground call holds it through `foregroundBashHold`
 *  until it settles, the runtime cap passes, or it is detached or replaced. */
export function createBashDefinition(options: BashAdvertisement & {
  /** The session's shell runtime: it runs every command and owns the registry that tracks it. */
  shell: ShellRuntimeClient;
  /** The session authority that holds a foreground command and moves it to managed work. */
  foregroundBashHold: ForegroundBashHoldController;
  operations?: BashOperations;
  tmpDir?: string;
  executionOutputThrottleMs?: number;
  execPath?: string;
  postExitDrainGraceMs?: number;
  totalYieldMs?: number;
  /** Why this agent may not run a command in the background, such as a turned-off module (`moduleDisabledReason`).
   *  Absent: it may. */
  backgroundRefusal?: string;
  persistentProcesses?: boolean;
  /** Decides whether a background launch is admitted, or answers its refusal; the capability policy of the call by
   *  default. The tool host of a cloud machine replaces it, because the project's computer decided before it sent the call. */
  admitBackground?: (context: ToolContext) => Promise<string | undefined>;
  /** The commands run on a cloud machine (`ManagedShellExecutionOptions.outlivesRuntime`). */
  outlivesRuntime?: true;
  /** The login shell PATH source; this process's probe result by default. */
  loginShellPath?: () => string | undefined;
  /** A read-only persona admits recognized writes only in its scratchpad
   * or to device sinks, and refuses `mutates: true`. */
  readOnly?: boolean;
  /** Reads the guard when a command is checked: false means that a writing
   *  agent's command is refused for no write target. `writeGuard` by default. */
  enforcedWriteGuard?: () => Promise<boolean>;
  /** Scores the lines of long foreground output that an agent reads (ARCH-TOOLS-072). Absent: the shell's own rule
   *  cuts it. */
  rankLines?: LineRanker;
  /** Reads, before each command, the restriction that the macOS acceptance
   *  harness puts on every shell (ARCH-TOOLS-067); this process's environment
   *  by default. A throw refuses the command before any effect. */
  shellRestriction?: () => ShellRestriction | undefined;
}): RuntimeTool {
  const { shell, foregroundBashHold } = options;
  const ops = options.operations ?? defaultBashOperations;
  const platform = options.platform ?? process.platform;
  const tempDir = options.tmpDir ?? tmpdir();
  const execPath = options.execPath ?? process.execPath;
  const executionOutputThrottleMs = options.executionOutputThrottleMs
    ?? DEFAULT_EXECUTION_OUTPUT_THROTTLE_MS;
  const postExitDrainGraceMs = options.postExitDrainGraceMs ?? POST_EXIT_DRAIN_GRACE_MS;
  const totalYieldMs = options.totalYieldMs ?? DEFAULT_FOREGROUND_HOLD_MS;
  const backgroundRefusal = options.backgroundRefusal;
  const backgroundCommands = backgroundRefusal === undefined;
  const persistentProcesses = options.persistentProcesses ?? false;
  const admitBackground = options.admitBackground ?? ((context: ToolContext) => refuseBackgroundWork(context, "command"));
  const readOnly = options.readOnly === true;
  const writeGuard = options.writeGuard ?? true;
  const enforcedWriteGuard = options.enforcedWriteGuard ?? (async () => writeGuard);
  const shellRestriction = options.shellRestriction ?? (() => harnessShellRestriction(process.env));

  const toolEnvironment = createToolEnvironmentFactory({
    operations: ops, platform, execPath,
    loginShellPath: options.loginShellPath ?? (() => processLoginShellPath.current()),
  });


  // The policy's parse of each call, which execution reads for the file-read ledger and the exit status. The dispatcher passes one
  // input object to `executionPolicy` and then to `execute`, and an entry lives only as long as that object.
  const resolvedCommands = new WeakMap<Readonly<RuntimeToolInput>, ResolvedShellCommands>();

  async function runCommandInner(command: string, summary: string | undefined, background: boolean, persistence: "required" | "when-admitted" | false, context: ToolContext, timeoutSec: number | undefined, raw: boolean, mutates: boolean, resolved: ResolvedShellCommands | undefined, watch: boolean, hold: ForegroundBashHold | undefined): Promise<ToolResult> {
    // The wait comes first, so an interrupt that ends it starts no command.
    if (context.attributionIdentity && gitChanges(resolved).length > 0) {
      await withDeadline(awaitWithAbortSignal(context.attributionIdentity.service.readyForCommit(), context.signal), ATTRIBUTION_WAIT_MS).catch(() => undefined);
    }
    if (context.signal?.aborted) {
      return { content: "The bash invocation was aborted before it started. The signal was already triggered; likely the user interrupted the previous turn. Wait for the user's next instruction before retrying.", outcome: "interrupted" };
    }
    let restriction: ShellRestriction | undefined;
    try {
      restriction = shellRestriction();
    } catch (error) {
      log.error("bash refused a command without the acceptance harness shell restriction", { toolUseId: context.toolUseId });
      return { content: `bash cannot run here: ${errorMessage(error)}, so no command can be launched. Report this as an infrastructure failure.`, outcome: "error" };
    }

    // Detachment and persistence admission happen before environment, scratch,
    // script, spool, log, launch, registry, or success-audit effects.
    if (hasShellBackgroundJob(command)) {
      return {
        content: backgroundCommands
          ? `Shell-level backgrounding was not executed.\nSubmit only the command with background=true. It keeps the session working until it ends or is stopped.${persistentProcesses ? " Add persist_after_exit=true for a server that must keep running after the runtime exits; otherwise the runtime's exit ends it." : ""} After it starts as a managed process, use the process tool for lifecycle operations.`
          : `Shell-level backgrounding was not executed.\nRun the command in the foreground; it moves to managed work at the runtime cap${context.capabilityAccess?.unattended ? "" : " or on Detach"}, and the process tool then manages it.`,
        outcome: "error",
      };
    }
    if (persistence) {
      let admitted = false;
      try {
        admitted = await context.admitPersistentProcess?.() === true;
      } catch {
        admitted = false;
      }
      if (admitted) {
        const env = await toolEnvironment(context);
        return runPersistentCommand(command, context, env, platform, restriction);
      }
      if (persistence === "required") {
        return {
          content: "Persistent execution is disabled. Enable allow_persistent_processes or start the runtime with --allow-persistent-processes.",
          outcome: "error",
        };
      }
    }
    const spawnOwned = context.spawnOwned;
    if (!spawnOwned) {
      log.error("bash was called without a process-ownership context");
      return { content: "bash cannot run here: this runtime has no process-ownership context, so no command can be launched. Report this as an infrastructure failure.", outcome: "error" };
    }
    if (background) {
      const refusal = await admitBackground(context);
      if (refusal) return { content: refusal, outcome: "error" };
    }

    // Every foreground command is held for its whole run, so Detach and a
    // planned replacement's move to the background reach it whatever its
    // deadline. The runtime cap runs only when the deadline leaves room for it.
    const held = !background;
    // A command inside a script has no cap of its own (ARCH-TOOLS-080).
    const capped = held && !isNestedToolCall(context) && (timeoutSec === undefined || timeoutSec * 1000 > totalYieldMs);

    // A private copy joins the restriction to its own guard and launches through `spawnOwned` itself.
    const launchShell = restrictedLauncher(restriction, spawnOwned);
    const env = await toolEnvironment(context);
    const execution = {
      command,
      ...(summary === undefined ? {} : { summary }),
      context,
      spawnOwned: launchShell,
      env,
      operations: ops,
      platform,
      tempDir,
      executionOutputThrottleMs,
      rawOutput: raw,
      ...(options.rankLines && !isNestedToolCall(context) ? { rankLines: options.rankLines } : {}),
    };
    const recordWorktrees = shell.worktrees.track(command, context.executionCwd);
    const sessionId = context.sessionId;
    const observers = sessionId && !mutates && !context.commandFiles && !context.executionEnvironment?.workCopy && /\bgit\b/i.test(command)
      ? context.repositoryObservers?.() : undefined;
    const settlements = sessionId && observers?.length ? await Promise.allSettled(observers.map(async observer => observer.checkout?.({
      sessionId, cwd: context.executionCwd, commands: repositoryCommands(command, resolved),
    }))) : [];
    const onExited = async (code: number | null) => {
      recordWorktrees?.();
      await Promise.allSettled(settlements.map(async result => {
        if (result.status === "fulfilled") await result.value?.(code);
      }));
    };
    const launch = (isolated?: MutationExecution): Promise<ToolResult> => shell.run({
      ...execution,
      ...isolated,
      ...(recordWorktrees || settlements.length ? { onExited } : {}),
      ...(held ? { foreground: true as const, hold } : { foreground: false as const }),
      serverLaunch: backgroundCommands
        ? persistentProcesses && !context.commandFiles ? "persistent" : "background"
        : context.capabilityAccess?.unattended ? "unattended-foreground" : "foreground",
      postExitDrainGraceMs,
      ...(capped ? { totalYieldMs } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      ...(watch ? { watch: true as const } : {}),
      ...(options.outlivesRuntime ? { outlivesRuntime: true as const } : {}),
      statusSource: resolved?.statusSource,
    });
    const scratchDir = context.scratchDir ?? tempDir;
    const creditWrites = held && !mutates ? await observeWrittenFiles(command, resolved, context) : undefined;
    const result = mutates
      ? await runInPrivateCopy({ context, spawnOwned, command, env, platform, execPath, pool: shell.privateCopies, scratchDir, home: join(scratchDir, SCRATCH_MUTATIONS_DIR, randomUUID()), ...(restriction ? { restriction } : {}), run: launch })
      : await launch();
    await creditWrites?.();
    // A private copy's reads are of the copy, not the project file.
    if (!mutates) {
      await recordShellFileReads(resolved, parseBashResultDetails(result.details ?? {}).exitCode, context);
      if (typeof result.content === "string") await recordShownFileVersions(command, result.content, context);
    }
    return { ...result, content: `${result.content}${handoffCommandCitation(context, result.details)}` };
  }

  return {
    ...advertisedBashTool(options),
    async execute(input: BashInput, context: DispatchedToolContext) {
      if (typeof input.command !== "string" || input.command.trim().length === 0) {
        return { content: "bash was called without a 'command' string. Provide the shell command you want to run as the 'command' parameter, after a 'summary' of what it is for, e.g. { summary: \"Run the unit tests\", command: \"bun run test\" }.", outcome: "error" };
      }
      const mutates = input.mutates === true;
      if (mutates && readOnly) return { content: "Error: this agent is read-only and may not change project files, so it cannot run a command with 'mutates=true'.", outcome: "error" };
      if (mutates && input.persist_after_exit === true) return { content: "Error: 'mutates=true' cannot be combined with 'persist_after_exit=true': a command that outlives the runtime has no exit at which its changes could land in the project. Run the edit as its own foreground command.", outcome: "error" };
      const timeoutCheck = checkNumericRange(input.timeout, "timeout", { exclusiveMin: 0, max: MAX_TIMEOUT_SEC });
      if ("error" in timeoutCheck) return { content: timeoutCheck.error, outcome: "error" };
      const timeout = timeoutCheck.value;
      const watch = input.watch === true;
      if (watch && input.background === false) return { content: "Error: 'watch=true' runs the command in the background; remove 'background=false'.", outcome: "error" };
      if (watch && input.persist_after_exit === true) return { content: "Error: 'watch=true' cannot be combined with 'persist_after_exit=true': a watch ends at its deadline.", outcome: "error" };
      const background = input.background === true || watch;
      const persistent = input.persist_after_exit === true;
      if (persistent && !background) return { content: "Error: 'persist_after_exit=true' requires 'background=true'", outcome: "error" };
      if (persistent && timeout !== undefined) return { content: "Error: 'persist_after_exit=true' cannot be combined with 'timeout' because the runtime cannot enforce the deadline after it exits", outcome: "error" };
      if (persistent && !persistentProcesses) return unavailableInput("persist_after_exit");
      if (background && backgroundRefusal !== undefined) return unavailableInput(watch ? "watch" : "background", backgroundRefusal);
      const effectiveContext = { ...context, executionCwd: bashCommandCwd(input, context.executionCwd) };
      // The summary is never a reason to refuse a call (PI-AGENT-158): a call without a usable one runs as written.
      // A foreground call is held from here until its row stops showing it as running, so the row offers Detach for as
      // long as it does: a Detach before the launch moves the command as it starts, and one after its exit moves nothing.
      // The row of a direct call ends with this result. The row of a script's call ends when the record of the result is
      // stored, which the script's dispatcher writes after this returns, so the hold ends with that record.
      const hold = !background && context.toolUseId ? foregroundBashHold.register(context.toolUseId) : undefined;
      try {
        return await runCommandInner(input.command, locatedShellSummary(normalizeShellSummary(input.summary), context.commandFiles !== undefined), background, persistent ? "required" : false, effectiveContext, watch ? timeout ?? WATCH_DEFAULT_DEADLINE_SEC : timeout, input.raw_output === true, mutates, resolvedCommands.get(input), watch, hold);
      } finally {
        const recorded = hold && context.script?.recorded;
        if (recorded) void recorded.finally(() => { hold.cleanup(); });
        else hold?.cleanup();
      }
    },
    async executionPolicy(input, context) {
      if (input.needs_this_computer === true && !context.commandFiles) return "Only an agent on a cloud machine can request a command on the project computer.";
      const shellCommand = bashShellCommand(input, context.executionCwd);
      if (!shellCommand) return undefined;
      const policy = shellPolicyOptions(context, shellCommand.cwd, platform, readOnly, await enforcedWriteGuard());
      return (await interceptBashCommand(shellCommand.command, {
        ...policy,
        ...(!policy.scope && context.repositoryObservers && /\bgit\b/i.test(shellCommand.command)
          ? { placement: { cwd: shellCommand.cwd, env: process.env, dialect: shellDialect(platform) } } : {}),
        onResolved: resolved => resolvedCommands.set(input, resolved),
      }))?.message;
    },
    prepareAdmission: async (input, context) => {
      if (input.needs_this_computer !== true && (input.input_files !== undefined || input.output_files !== undefined)) throw new Error("input_files and output_files require needs_this_computer=true.");
      return { repair: repairShellInput(input, context) };
    },
  };
}

function bashCommandCwd(input: Readonly<BashInput>, executionCwd: string): string {
  return typeof input.cwd === "string" ? resolveToolPath(executionCwd, input.cwd) : executionCwd;
}

/** The `bash` registration's shell facet: its `command`, run in its `cwd`
 *  resolved against the execution directory. */
export function bashShellCommand(input: Readonly<BashInput>, executionCwd: string): ShellCommand | undefined {
  return typeof input.command === "string" ? { command: input.command, cwd: bashCommandCwd(input, executionCwd) } : undefined;
}

/** Interprets timeout units, a `cwd` in the home directory or in the project's former data folder, and an implied
 *  background before the shell owner's admission. A command that names that folder runs as it is written, because only
 *  its author knows whether the path is a file to open or a text, so the agent only learns where the data is now. */
function repairShellInput(input: Readonly<RuntimeToolInput>, context: ToolAdmissionContext): { readonly input: RuntimeToolInput; readonly notice: string } | undefined {
  const notices: string[] = [];
  const paths: RuntimeToolInput = {};
  const cwd = input.cwd;
  const placed = typeof cwd === "string" ? placedPathInput({ path: cwd }, context) : {};
  if (placed.repair) {
    paths.cwd = placed.repair.input.path;
    notices.push(placed.repair.notice);
  }
  const { projectRoot, stateDir, userDataRoot } = context;
  if (placed.movedTo === undefined && typeof input.command === "string" && projectRoot !== undefined && stateDir !== undefined
    && namesFormerDataDir({ projectRoot, stateDir, userDataRoot }, input.command, () => bashCommandCwd({ ...input, ...paths }, context.executionCwd))) notices.push(movedDataNotice(context));
  let timeout = input.timeout;
  if (typeof timeout === "number" && Number.isFinite(timeout)) {
    if (timeout >= 10000) {
      const seconds = timeout / 1000;
      timeout = Math.min(seconds, MAX_TIMEOUT_SEC);
      notices.push(`Note: timeout ${input.timeout} was read as milliseconds: ${seconds} seconds${seconds > MAX_TIMEOUT_SEC ? `; capped at ${MAX_TIMEOUT_SEC} seconds` : ""}.`);
    } else if (timeout > MAX_TIMEOUT_SEC) {
      timeout = MAX_TIMEOUT_SEC;
      notices.push(`Note: timeout was capped at ${MAX_TIMEOUT_SEC} seconds.`);
    }
  }
  const implicitBackground = input.persist_after_exit === true && input.background === undefined;
  if (implicitBackground) notices.push("Note: persist_after_exit=true implies a background launch.");
  if (notices.length === 0) return undefined;
  return { input: { ...input, ...paths, ...(timeout !== input.timeout ? { timeout } : {}), ...(implicitBackground ? { background: true } : {}) }, notice: notices.join("\n") };
}
