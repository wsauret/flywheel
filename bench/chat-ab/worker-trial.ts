import { closeSync, constants, createReadStream, openSync, writeSync } from "node:fs";
import { chmod, chown, cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Redacted, Schema } from "effect";
import { EffortSchema } from "../../src/infra/definitions/workflow/workflow-types.js";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import type { LauncherScope } from "../../src/infra/process-supervisor.js";
import type { OwnedProcess } from "../../src/infra/supervision/launch/owned-subprocess.js";
import { decodeExecutionEvidence } from "../../src/protocol/session/execution-evidence.js";
import type { HeadlessBenchmarkInput } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution.js";
import type { HeadlessBenchmarkExecution } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";
import { CampaignHash, CampaignId } from "./campaign-store.js";
import type { CampaignSubjectContext } from "./campaign-subject.js";
import { terminalProviderLimit, watchGuidanceCapacity, type GuidanceThrottle } from "./guidance-capacity.js";
import { WorkerPrompt } from "./worker-prompt.js";
import { listedProviders } from "./worker-providers.js";

export const WorkerCommit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
export const WorkerRequest = Schema.Struct({
  case: CampaignId, contentIdentity: CampaignHash, arm: Schema.Literals(["baseline", "candidate"]),
  repeat: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), revision: WorkerCommit,
  model: Schema.NonEmptyString, effort: EffortSchema, provider: Schema.NonEmptyString,
  controller: Schema.optionalKey(CampaignHash), prompt: Schema.optionalKey(WorkerPrompt),
});
export const workerStrict = { onExcessProperty: "error" } as const;
export const workerSubjectUid = 10001;

function openProgressDescriptor(): number | undefined {
  const inherited = Number(process.env.FLYWHEEL_WORKER_PROGRESS_FD);
  if (!Number.isSafeInteger(inherited) || inherited < 3) return undefined;
  try {
    // Reopen with close-on-exec so the subject cannot inherit the log. A full pipe drops progress instead of delaying work.
    return openSync(`/dev/fd/${inherited}`, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK);
  } catch {
    return undefined;
  } finally {
    try { closeSync(inherited); } catch { /* Progress is optional. */ }
  }
}

type HeadlessBenchmarkProgress = Parameters<NonNullable<HeadlessBenchmarkInput["onProgress"]>>[0];

/** Reports trusted phase changes and sanitized prompt events to the worker's private log. */
export function workerProgress<Stage extends string>(suite: "coding" | "guidance", initialStage: Stage) {
  const fd = openProgressDescriptor();
  let stage = initialStage;
  let started = performance.now();
  let promptNumber = 0;
  const emit = (event: HeadlessBenchmarkProgress | { stage: Stage; event: "started" | "finished" | "failed"; elapsedMs: number },
    prompt?: number) => {
    if (fd === undefined) return;
    try {
      writeSync(fd, `${JSON.stringify({ kind: "eval_progress", suite, ...event, prompt })}\n`);
    } catch { /* The log is not a measurement dependency. */ }
  };
  const finish = (event: "finished" | "failed") => emit({ stage, event, elapsedMs: Math.round(performance.now() - started) });
  emit({ stage, event: "started", elapsedMs: 0 });
  return {
    get stage() { return stage; },
    enter(next: Stage, previous: "finished" | "failed" = "finished") {
      if (next === stage) return;
      finish(previous);
      stage = next;
      started = performance.now();
      emit({ stage, event: "started", elapsedMs: 0 });
    },
    finish,
    onProgress: fd === undefined ? undefined : (event: HeadlessBenchmarkProgress) => {
      if (event.stage === "prompt" && event.event === "started") promptNumber++;
      emit(event, promptNumber);
    },
    [Symbol.dispose]() {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* The log is not a measurement dependency. */ }
      }
    },
  };
}

// The owned command supervisor starts as root. Do not let it read the subject's bunfig, preloads or HOME.
export function workerSubjectScope(scope: LauncherScope, onHeadlessLaunch?: (subject: OwnedProcess) => void): LauncherScope {
  return {
    ...scope,
    open: policy => workerSubjectScope(scope.open(policy), onHeadlessLaunch),
    async spawnOwned(command, options) {
      if (!options?.cwd || !options.env) throw new Error("A trial launch needs a sandbox and a clean environment");
      const variables = Object.entries(options.env).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]);
      const subject = await scope.spawnOwned([
        "setpriv", "--no-new-privs", `--reuid=${workerSubjectUid}`, `--regid=${workerSubjectUid}`, "--clear-groups",
        "env", "-C", options.cwd, ...variables, ...command,
      ], { ...options, cwd: "/", env: { PATH: process.env.PATH } });
      if (command[0] === process.execPath && command[3] === "--headless") onHeadlessLaunch?.(subject);
      return subject;
    },
  };
}

export async function workerSubjectDirectory(path: string): Promise<string> {
  await mkdir(path, { mode: 0o700 });
  await chown(path, workerSubjectUid, workerSubjectUid);
  return path;
}

export function workerStagedAuth(directory: string, provider: string, snapshot: Redacted.Redacted<string>): NonNullable<HeadlessBenchmarkInput["stagedAuth"]> {
  return {
    directory, providers: listedProviders(provider),
    async write(path) {
      await writeFile(path, Redacted.value(snapshot), { flag: "wx", mode: 0o600 });
      await chown(path, workerSubjectUid, workerSubjectUid);
      await chown(dirname(path), workerSubjectUid, workerSubjectUid);
    },
  };
}

export async function workerSubjectContext(
  launcher: LauncherScope, workspace: string, projectRoot: string, artifactDir: string, extra?: CampaignSubjectContext["env"],
): Promise<CampaignSubjectContext> {
  const home = await workerSubjectDirectory(join(workspace, crypto.randomUUID()));
  const tmp = await workerSubjectDirectory(join(workspace, crypto.randomUUID()));
  return {
    launcher, projectRoot, artifactDir, wrapCommand: command => command,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: tmp, TMUX_TMPDIR: tmp,
      FLYWHEEL_AUTH_PROFILE: "benchmark", FLYWHEEL_DISABLE_UPDATE_CHECK: "1", ...extra,
    },
  };
}

/** The release signal is a typed provider limit proved in this prompt's own session tree. */
export function workerCapacity(source: string, subject: CampaignSubjectContext) {
  const run = ownedCommandRunner(subject.launcher);
  let started = 0;
  let limit: GuidanceThrottle | undefined;
  const read = async (args: readonly string[], signal?: AbortSignal): Promise<string> => {
    const result = await run([process.execPath, "--conditions=browser", join(source, "scripts/source-cli.ts"), "events",
      ...args, "--project-root", subject.projectRoot], { cwd: subject.projectRoot, env: subject.env, ...(signal ? { signal } : {}) });
    if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) throw new Error("Worker capacity evidence is unavailable");
    return result.stdout;
  };
  const providerEvents = (id: string, signal?: AbortSignal) => read(["search", "--session", id,
    "--type", "model.requested", "--type", "model.response_received", "--type", "chat.turn.stopped",
    "--since", String(started), "--limit", "0", "--json"], signal);
  return {
    async observePrompt(id: string, signal: AbortSignal): Promise<"cancel" | void> {
      started = Date.now();
      limit = await watchGuidanceCapacity(subject.projectRoot, signal, async (member, current) => {
        if (member !== id) {
          const evidence = decodeExecutionEvidence(JSON.parse(await read(["evidence", "--session", id], current)));
          if (evidence.rootSessionId !== id || evidence.projectRoot !== subject.projectRoot) throw new Error("Worker capacity evidence identity does not match");
          if (!evidence.sessions.some(session => session.sessionId === member)) return { owned: false, events: "" };
        }
        return { owned: true, events: await providerEvents(member, current) };
      });
      if (limit) return "cancel";
    },
    async refusal(result: HeadlessBenchmarkExecution, stoppedForCapacity = false): Promise<GuidanceThrottle | undefined> {
      if ((stoppedForCapacity || result.reason === "subject prompt cancelled by benchmark") && limit) return limit;
      if (result.reason === "subject turn failed (api_error)" && result.sessionId) {
        return terminalProviderLimit(await providerEvents(result.sessionId), result.sessionId, started);
      }
    },
  };
}

export async function prepareWorkerOutput(output: string): Promise<void> {
  await mkdir(output, { recursive: true, mode: 0o700 });
  await chmod(output, 0o700);
  if ((await readdir(output)).length) throw new Error("Worker output directory is not empty");
}

/** Copy checked files from a controller-owned, private stage after the subject has settled. */
export async function publishWorkerArtifacts(
  directory: string, output: string, secrets: readonly Redacted.Redacted<string>[], unsafeEvidenceMessage: string,
): Promise<void> {
  const needles = secrets.flatMap(secret => {
    const value = Redacted.value(secret);
    return [Buffer.from(value), Buffer.from(JSON.stringify(value).slice(1, -1))];
  });
  const overlap = Math.max(0, ...needles.map(needle => needle.length - 1));
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile() || needles.some(needle => needle.length === 0)) throw new Error(unsafeEvidenceMessage);
    if (!needles.length) continue;
    let suffix = Buffer.alloc(0);
    for await (const bytes of createReadStream(join(entry.parentPath, entry.name))) {
      const block = Buffer.concat([suffix, bytes]);
      if (needles.some(needle => block.includes(needle))) throw new Error(unsafeEvidenceMessage);
      suffix = block.subarray(Math.max(0, block.length - overlap));
    }
  }
  const names = await readdir(directory);
  // A trial record is the completion marker. A failed copy must not leave one.
  const ordered = names.filter(name => name !== "trial.json");
  if (names.includes("trial.json")) ordered.push("trial.json");
  const owner = await stat(output);
  for (const name of ordered) {
    const path = join(output, name);
    await cp(join(directory, name), path, { recursive: true, force: false, errorOnExist: true });
    if (process.platform === "linux" && owner.uid !== process.getuid?.()) {
      await chown(path, owner.uid, owner.gid);
      if ((await stat(path)).isDirectory()) {
        for (const child of await readdir(path, { recursive: true })) await chown(join(path, child), owner.uid, owner.gid);
      }
    }
  }
}
