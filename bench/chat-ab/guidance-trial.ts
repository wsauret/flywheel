import { chmod, chown, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Redacted, Schema } from "effect";
import { createCliLauncher } from "../../src/cli/account-service/runtime-launch.js";
import { EffortSchema } from "../../src/infra/definitions/workflow/workflow-types.js";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import type { LauncherScope } from "../../src/infra/process-supervisor.js";
import { bytesIdentity, structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { createJsonFile, readJsonFile } from "../../src/orchestration/modules/development/benchmark/campaign/json-lines.js";
import { decodeExecutionEvidence } from "../../src/protocol/session/execution-evidence.js";
import { requireStrictBenchmarkSettlement } from "./benchmark-infrastructure.js";
import { campaignArtifactReference, readCampaignArtifact } from "./campaign-artifacts.js";
import { campaignHeadlessOutcome } from "./campaign-execution.js";
import { captureCampaignResult } from "./campaign-runner.js";
import { CampaignArtifactSchema, CampaignHash, CampaignId } from "./campaign-store.js";
import { preparedFlywheelInvocation, type CampaignInvocationCapture, type CampaignSubjectContext } from "./campaign-subject.js";
import { ChatOutcomeSchema, type ChatOutcome } from "./chat-store.js";
import { validateGuidanceSnapshot } from "./guidance-auth.js";
import { guidanceFamily } from "./guidance-campaign.js";
import { terminalProviderLimit, watchGuidanceCapacity, type GuidanceThrottle } from "./guidance-capacity.js";
import { loadGuidanceCases, type GuidanceTask } from "./guidance-cases.js";
import { guidanceRecord, type GuidanceRecord } from "./guidance-report.js";
import { REPO_ROOT } from "./harness-paths.js";

const Request = Schema.Struct({
  case: CampaignId, contentIdentity: CampaignHash, arm: Schema.Literals(["baseline", "candidate"]),
  repeat: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  model: Schema.NonEmptyString, effort: EffortSchema, provider: Schema.NonEmptyString,
});
type TrialRequest = typeof Request.Type;
const Trial = Schema.Struct({ ...Request.fields, record: Schema.Unknown, evidence: CampaignArtifactSchema });
const Evidence = Schema.Struct({ requestIdentity: CampaignHash, outcome: ChatOutcomeSchema });
const strict = { onExcessProperty: "error" } as const;
const uid = 10001;

// The caller can report the failing stage without forwarding any subject output or parser errors.
const failureCodes = { setup: 64, snapshot: 65, preflight: 66, fixture: 67, subject: 68, capture: 69 };
interface Progress { stage: keyof typeof failureCodes }

async function taskOf(request: TrialRequest): Promise<GuidanceTask> {
  const [task] = await loadGuidanceCases([request.case]);
  if (!task || task.contentIdentity !== request.contentIdentity) throw new Error("Guidance case identity changed");
  return task;
}

/** Regrade the retained native outcome, not the cached score. All references travel with the directory. */
export async function gradeGuidanceTrial(directory: string): Promise<GuidanceRecord> {
  const { evidence, record: _cached, ...request } = Schema.decodeUnknownSync(Trial, strict)(JSON.parse(await readJsonFile(join(directory, "trial.json")) ?? "null"));
  const { requestIdentity, outcome } = Schema.decodeUnknownSync(Evidence, strict)(JSON.parse(await readCampaignArtifact(directory, evidence)));
  const { cell } = outcome;
  if (requestIdentity !== structuredIdentity(request) || outcome.status !== "completed" || cell.task !== request.case || cell.treatment !== request.arm || cell.repeat !== request.repeat) {
    throw new Error("Guidance trial identity mismatch");
  }
  const record = await guidanceRecord(directory, outcome, (await taskOf(request)).guidance);
  if (record.checks === null) throw new Error("Guidance evidence is missing or invalid");
  return record;
}

// Bun starts an owned command supervisor before its payload. It must never read a subject-controlled
// bunfig, preload or HOME as root. Change directory and install the cell environment only after setpriv.
function subjectScope(scope: LauncherScope): LauncherScope {
  return {
    ...scope,
    open: policy => subjectScope(scope.open(policy)),
    spawnOwned(command, options) {
      if (!options?.cwd || !options.env) throw new Error("A trial launch needs a sandbox and a clean environment");
      const variables = Object.entries(options.env).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]);
      return scope.spawnOwned([
        "setpriv", "--no-new-privs", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "env", "-C", options.cwd, ...variables, ...command,
      ], { ...options, cwd: "/", env: { PATH: process.env.PATH } });
    },
  };
}

async function ownedDirectory(path: string): Promise<string> {
  await mkdir(path, { mode: 0o700 });
  await chown(path, uid, uid);
  return path;
}

async function executeTrial(request: TrialRequest, task: GuidanceTask, snapshot: Redacted.Redacted<string>, workspace: string, directory: string, progress: Progress): Promise<GuidanceThrottle | undefined> {
  const source = join("/opt/treatments", request.revision);
  await chmod(source, 0o755);
  const launcher = await createCliLauncher();
  try {
    const control = ownedCommandRunner(launcher.scope);
    const isolated = subjectScope(launcher.scope);
    const run = ownedCommandRunner(isolated);
    const settings = { model: request.model, effort: request.effort, authProfile: "benchmark" };
    const family = await guidanceFamily({ ...settings, name: "guidance", tasks: [task.id], repeats: 1, treatments: { [request.arm]: request.revision } }, [task], {
      async assign(project, home) {
        if (!task.challenge) await ownedDirectory(`${project}.git`);
        const assigned = await control(["chown", "-R", `${uid}:${uid}`, project, home], { cwd: "/", env: { PATH: process.env.PATH } });
        if (assigned.exitCode !== 0 || assigned.timedOut) throw new Error("Fixture ownership failed");
      },
      run: (command, options) => run(command, { ...options, env: { ...options?.env, BUN_INSTALL_CACHE_DIR: "/opt/fixture-cache" } }),
    });
    const stagedAuth = {
      directory: workspace, provider: request.provider,
      async write(path: string) {
        await writeFile(path, Redacted.value(snapshot), { flag: "wx", mode: 0o600 });
        await chown(path, uid, uid);
        await chown(dirname(path), uid, uid);
      },
    };
    const context = async (projectRoot: string, artifactDir: string): Promise<CampaignSubjectContext> => {
      const home = await ownedDirectory(join(workspace, crypto.randomUUID()));
      const tmp = await ownedDirectory(join(workspace, crypto.randomUUID()));
      return {
        launcher: isolated, projectRoot, artifactDir, wrapCommand: command => command,
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, TMUX_TMPDIR: tmp, FLYWHEEL_AUTH_PROFILE: settings.authProfile, FLYWHEEL_DISABLE_UPDATE_CHECK: "1" },
      };
    };
    progress.stage = "preflight";
    const preflight = await ownedDirectory(join(workspace, "preflight"));
    await preparedFlywheelInvocation(source, settings, { stagedAuth }).preflight(await context(preflight, join(directory, "preflight")));
    progress.stage = "fixture";
    const sandbox = await family.provision(task, control, workspace, request.arm, "flywheel");
    progress.stage = "subject";
    const subject = await context(sandbox.dir, directory);
    const cell = { treatment: request.arm, task: task.id, repeat: request.repeat };
    const capture: CampaignInvocationCapture = { executions: [], questionArtifacts: new Map(), answered: new Set(), approvals: 0 };
    let started = 0;
    let limit: GuidanceThrottle | undefined;
    const capacityEvidence = async (args: readonly string[], signal?: AbortSignal): Promise<string> => {
      const result = await run([process.execPath, "--conditions=browser", join(source, "scripts/source-cli.ts"), "events",
        ...args, "--project-root", sandbox.dir], { cwd: sandbox.dir, env: subject.env, ...(signal ? { signal } : {}) });
      if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) throw new Error("Guidance capacity evidence is unavailable");
      return result.stdout;
    };
    const providerEvents = (id: string, signal?: AbortSignal) => capacityEvidence(["search", "--session", id,
      "--type", "model.requested", "--type", "model.response_received", "--type", "chat.turn.stopped",
      "--since", String(started), "--limit", "0", "--json"], signal);
    const invocation = preparedFlywheelInvocation(source, settings, {
      stagedAuth,
      async observePrompt(id, signal) {
        started = Date.now();
        limit = await watchGuidanceCapacity(sandbox.dir, signal, async (member, current) => {
          if (member !== id) {
            const evidence = decodeExecutionEvidence(JSON.parse(await capacityEvidence(["evidence", "--session", id], current)));
            if (evidence.rootSessionId !== id || evidence.projectRoot !== sandbox.dir) throw new Error("Guidance capacity evidence identity does not match");
            if (!evidence.sessions.some(session => session.sessionId === member)) return { owned: false, events: "" };
          }
          return { owned: true, events: await providerEvents(member, current) };
        });
        if (limit) return "cancel";
      },
    });
    const result = await invocation.execute(subject, family.message(task, request.arm, "flywheel"), capture, family.challenge?.(task), family.person?.(task));
    if (result.outcome === "failed") {
      if (result.reason === "subject prompt cancelled by benchmark" && limit) return limit;
      if (result.reason === "subject turn failed (api_error)" && result.sessionId) {
        const terminal = terminalProviderLimit(await providerEvents(result.sessionId), result.sessionId, started);
        if (terminal) return terminal;
      }
      throw new Error("Guidance subject failed");
    }
    progress.stage = "capture";
    const artifacts: Pick<ChatOutcome, "report" | "diff" | "grade" | "guidance"> = { ...family.emptyCapture(), report: null, diff: null };
    await captureCampaignResult(directory, directory, result, artifacts, () => family.capture(task, sandbox, run, result.handoff, {
      executions: capture.executions, cell, artifactRoot: directory, directory,
      searchEvents: (id, types, path) => invocation.searchEvents(subject, id, types, path),
    }));
    const attempt = { kind: "attempt" as const, attemptId: crypto.randomUUID(), at: new Date().toISOString(), cell, directory: "." };
    const outcome = campaignHeadlessOutcome(directory, attempt, capture.executions, capture.approvals, {
      ...artifacts, ...(capture.challenge ? { challenge: capture.challenge } : {}),
      ...(capture.challengeReply ? { challengeReply: { path: campaignArtifactReference(directory, capture.challengeReply.path), sha256: capture.challengeReply.sha256 } } : {}),
    }, false, capture.questionArtifacts);
    const bytes = JSON.stringify({ requestIdentity: structuredIdentity(request), outcome });
    const evidence = { path: "outcome.json", sha256: bytesIdentity(bytes) };
    await createJsonFile(join(directory, evidence.path), bytes);
    const record = await guidanceRecord(directory, outcome, task.guidance);
    await createJsonFile(join(directory, "trial.json"), JSON.stringify({ ...request, record, evidence }));
  } finally {
    await launcher.dispose();
  }
}

async function runGuidanceTrial(requestPath: string, output: string, progress: Progress): Promise<void> {
  if (process.platform !== "linux" || process.getuid?.() !== 0 || process.env.GUIDANCE_WORKER !== "1" || REPO_ROOT !== "/opt/controller" || process.cwd() !== REPO_ROOT) {
    throw new Error("Guidance execution requires the disposable worker image");
  }
  requireStrictBenchmarkSettlement();
  const request = Schema.decodeUnknownSync(Request, strict)(JSON.parse(await readFile(requestPath, "utf8")));
  const task = await taskOf(request);
  progress.stage = "snapshot";
  const snapshot = Redacted.make(await Bun.stdin.text());
  const secret = validateGuidanceSnapshot(Redacted.value(snapshot), request.provider);
  progress.stage = "setup";
  await mkdir(output, { recursive: true, mode: 0o700 });
  await chmod(output, 0o700);
  if ((await readdir(output)).length) throw new Error("Guidance output directory is not empty");
  const workspace = await mkdtemp(join(tmpdir(), "guidance-"));
  try {
    await chmod(workspace, 0o711);
    const directory = join(workspace, "evidence");
    await mkdir(directory, { mode: 0o700 });
    const limit = await executeTrial(request, task, snapshot, workspace, directory, progress);
    progress.stage = "capture";
    if (limit) {
      const refusal = join(workspace, "refusal");
      await mkdir(refusal, { mode: 0o700 });
      await createJsonFile(join(refusal, "throttle.json"), JSON.stringify(limit));
      await publishGuidanceArtifacts(refusal, output, []);
      process.exitCode = 75;
      return;
    }
    await publishGuidanceArtifacts(directory, output, [secret]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

/** Copy controller evidence to an existing private mount. Refuse credential echoes before exporting any files. */
export async function publishGuidanceArtifacts(directory: string, output: string, secrets: readonly Redacted.Redacted<string>[]): Promise<void> {
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = await readFile(join(entry.parentPath, entry.name));
    if (secrets.some(secret => bytes.includes(Redacted.value(secret)))) throw new Error("Unsafe guidance evidence");
  }
  for (const name of await readdir(directory)) {
    await cp(join(directory, name), join(output, name), { recursive: true, force: false, errorOnExist: true });
  }
  // A Linux bind mount belongs to the caller. Root-only captures must remain readable after the worker exits.
  const owner = await stat(output);
  if (process.platform === "linux" && owner.uid !== process.getuid?.()) {
    for (const name of await readdir(output, { recursive: true })) await chown(join(output, name), owner.uid, owner.gid);
  }
}

if (import.meta.main) {
  const [action, path, output, ...extra] = process.argv.slice(2);
  const progress: Progress = { stage: "setup" };
  try {
    if (action === "grade" && path && !output) console.log(JSON.stringify(await gradeGuidanceTrial(resolve(path))));
    else if (action === "run" && path && output && !extra.length) await runGuidanceTrial(resolve(path), resolve(output), progress);
    else throw new Error("Invalid guidance trial arguments");
  } catch {
    // Snapshot parsing and subject diagnostics can contain private input.
    console.error(`Guidance trial failed during ${action === "run" ? progress.stage : "grading"}`);
    process.exitCode = action === "run" ? failureCodes[progress.stage] : 1;
  }
}
