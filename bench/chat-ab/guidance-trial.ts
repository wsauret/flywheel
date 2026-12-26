import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Redacted, Schema } from "effect";
import { createCliLauncher } from "../../src/cli/account-service/runtime-launch.js";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import { bytesIdentity, structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { createJsonFile, readJsonFile } from "../../src/orchestration/modules/development/benchmark/campaign/json-lines.js";
import { requireStrictBenchmarkSettlement } from "./benchmark-infrastructure.js";
import { campaignArtifactReference, readCampaignArtifact } from "./campaign-artifacts.js";
import { campaignHeadlessOutcome } from "./campaign-execution.js";
import { captureCampaignResult } from "./campaign-runner.js";
import { CampaignArtifactSchema, CampaignHash } from "./campaign-store.js";
import { preparedFlywheelInvocation, type CampaignInvocationCapture } from "./campaign-subject.js";
import { ChatOutcomeSchema, type ChatOutcome } from "./chat-store.js";
import { validateGuidanceSnapshot } from "./guidance-auth.js";
import { guidanceFamily } from "./guidance-campaign.js";
import type { GuidanceThrottle } from "./guidance-capacity.js";
import { loadGuidanceCases, type GuidanceTask } from "./guidance-cases.js";
import { guidanceRecord, type GuidanceRecord } from "./guidance-report.js";
import { stageGuidanceVerification } from "./guidance-verification.js";
import { REPO_ROOT } from "./harness-paths.js";
import { openWorkerPromptSource, workerPromptCapture } from "./worker-prompt.js";
import { requestsByProvider, servedByUnlistedProvider } from "./worker-providers.js";
import {
  prepareWorkerOutput, publishWorkerArtifacts, workerCapacity, workerProgress, WorkerRequest as Request,
  workerStagedAuth, workerStrict as strict, workerSubjectContext, workerSubjectDirectory, workerSubjectScope, workerSubjectUid,
} from "./worker-trial.js";

type TrialRequest = typeof Request.Type;
const Trial = Schema.Struct({
  ...Request.fields, record: Schema.Unknown, evidence: CampaignArtifactSchema,
  promptEvidence: Schema.optionalKey(CampaignArtifactSchema),
  requestsByProvider: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Int))),
});
const Evidence = Schema.Struct({ requestIdentity: CampaignHash, outcome: ChatOutcomeSchema });

// The caller can report the failing stage without forwarding any subject output or parser errors.
const failureCodes = { setup: 64, snapshot: 65, preflight: 66, fixture: 67, subject: 68, capture: 69 };
type Progress = ReturnType<typeof workerProgress<keyof typeof failureCodes>>;

async function taskOf(request: TrialRequest, historical = false): Promise<GuidanceTask> {
  const [task] = await loadGuidanceCases([request.case]);
  if (!task || (task.contentIdentity !== request.contentIdentity && !(historical && task.historicalContentIdentity === request.contentIdentity))) {
    throw new Error("Guidance case identity changed");
  }
  return task;
}

/** Regrade the retained native outcome, not the cached score. All references travel with the directory. */
export async function gradeGuidanceTrial(directory: string): Promise<GuidanceRecord> {
  const { evidence, record: _cached, promptEvidence, requestsByProvider: _served, ...request } = Schema.decodeUnknownSync(Trial, strict)(JSON.parse(await readJsonFile(join(directory, "trial.json")) ?? "null"));
  if (Boolean(promptEvidence) !== Boolean(request.prompt)) throw new Error("Guidance prompt evidence is missing");
  if (promptEvidence) await readCampaignArtifact(directory, promptEvidence);
  const { requestIdentity, outcome } = Schema.decodeUnknownSync(Evidence, strict)(JSON.parse(await readCampaignArtifact(directory, evidence)));
  const { cell } = outcome;
  if (requestIdentity !== structuredIdentity(request) || outcome.status !== "completed" || cell.task !== request.case || cell.treatment !== request.arm || cell.repeat !== request.repeat) {
    throw new Error("Guidance trial identity mismatch");
  }
  const record = await guidanceRecord(directory, outcome, (await taskOf(request, true)).guidance);
  if (record.checks === null) throw new Error("Guidance evidence is missing or invalid");
  return record;
}

async function executeTrial(request: TrialRequest, task: GuidanceTask, snapshot: Redacted.Redacted<string>, workspace: string, directory: string, progress: Progress): Promise<GuidanceThrottle | undefined> {
  const source = join("/opt/treatments", request.revision);
  const selection = await openWorkerPromptSource(REPO_ROOT, source, request);
  if (task.guidance.kind !== "challenge") await stageGuidanceVerification(source, task.guidance.verification);
  const launcher = await createCliLauncher();
  try {
    const control = ownedCommandRunner(launcher.scope);
    const isolated = workerSubjectScope(launcher.scope);
    const run = ownedCommandRunner(isolated);
    const settings = { model: request.model, effort: request.effort, authProfile: "benchmark" };
    const family = await guidanceFamily({ ...settings, name: "guidance", tasks: [task.id], repeats: 1, treatments: { [request.arm]: request.revision } }, [task], {
      async assign(project, home) {
        if (!task.challenge) await workerSubjectDirectory(`${project}.git`);
        const assigned = await control(["chown", "-R", `${workerSubjectUid}:${workerSubjectUid}`, project, home], { cwd: "/", env: { PATH: process.env.PATH } });
        if (assigned.exitCode !== 0 || assigned.timedOut) throw new Error("Fixture ownership failed");
      },
      run: (command, options) => run(command, { ...options, env: { ...options?.env, BUN_INSTALL_CACHE_DIR: "/opt/fixture-cache" } }),
    });
    const stagedAuth = workerStagedAuth(workspace, request.provider, snapshot);
    progress.enter("preflight");
    const preflight = await workerSubjectDirectory(join(workspace, "preflight"));
    await preparedFlywheelInvocation(source, settings, { stagedAuth }).preflight(
      await workerSubjectContext(isolated, workspace, preflight, join(directory, "preflight")),
    );
    progress.enter("fixture");
    const sandbox = await family.provision(task, control, workspace, request.arm, "flywheel");
    progress.enter("subject");
    const subject = await workerSubjectContext(isolated, workspace, sandbox.dir, directory,
      selection?.nativeProject ? { FLYWHEEL_EVAL_PROJECT_ROOT: sandbox.dir } : {});
    const cell = { treatment: request.arm, task: task.id, repeat: request.repeat };
    const capture: CampaignInvocationCapture = { executions: [], questionArtifacts: new Map(), answered: new Set(), approvals: 0 };
    const capacity = workerCapacity(source, subject);
    const invocation = preparedFlywheelInvocation(source, settings, { stagedAuth, observePrompt: capacity.observePrompt, onProgress: progress.onProgress });
    const result = await invocation.execute(subject, family.message(task, request.arm, "flywheel"), capture, family.challenge?.(task), family.person?.(task));
    if (result.outcome === "failed") {
      const refusal = await capacity.refusal(result);
      if (refusal) return refusal;
      throw new Error("Guidance subject failed");
    }
    if (servedByUnlistedProvider(result.evidence, request.provider)) throw new Error("An unlisted provider served the guidance subject");
    progress.enter("capture");
    const audit = workerPromptCapture(request, selection, capture.executions, directory, subject.projectRoot,
      invocation.searchEvents.bind(undefined, subject));
    const artifacts: Pick<ChatOutcome, "report" | "diff" | "grade" | "guidance"> = { ...family.emptyCapture(), report: null, diff: null };
    await captureCampaignResult(directory, directory, result, artifacts, () => family.capture(task, sandbox, run, result.handoff, {
      executions: capture.executions, cell, artifactRoot: directory, directory,
      searchEvents: audit.search,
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
    const promptEvidence = await audit.write();
    await createJsonFile(join(directory, "trial.json"), JSON.stringify({
      ...request, record, evidence, promptEvidence, requestsByProvider: requestsByProvider(result.evidence),
    }));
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
  progress.enter("snapshot");
  const snapshot = Redacted.make(await Bun.stdin.text());
  const secrets = validateGuidanceSnapshot(Redacted.value(snapshot), request.provider);
  progress.enter("setup");
  await prepareWorkerOutput(output);
  const workspace = await mkdtemp(join(tmpdir(), "guidance-"));
  try {
    await chmod(workspace, 0o711);
    const directory = join(workspace, "evidence");
    await mkdir(directory, { mode: 0o700 });
    const limit = await executeTrial(request, task, snapshot, workspace, directory, progress);
    progress.enter("capture", limit ? "failed" : "finished");
    if (limit) {
      const refusal = join(workspace, "refusal");
      await mkdir(refusal, { mode: 0o700 });
      await createJsonFile(join(refusal, "throttle.json"), JSON.stringify(limit));
      await publishGuidanceArtifacts(refusal, output, []);
      process.exitCode = 75;
      return;
    }
    await publishGuidanceArtifacts(directory, output, secrets);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

/** Copy controller evidence to an existing private mount. Refuse credential echoes before exporting any files. */
export async function publishGuidanceArtifacts(directory: string, output: string, secrets: readonly Redacted.Redacted<string>[]): Promise<void> {
  await publishWorkerArtifacts(directory, output, secrets, "Unsafe guidance evidence");
}

if (import.meta.main) {
  const [action, path, output, ...extra] = process.argv.slice(2);
  using progress = workerProgress<keyof typeof failureCodes>("guidance", "setup");
  try {
    if (action === "grade" && path && !output) console.log(JSON.stringify(await gradeGuidanceTrial(resolve(path))));
    else if (action === "run" && path && output && !extra.length) await runGuidanceTrial(resolve(path), resolve(output), progress);
    else throw new Error("Invalid guidance trial arguments");
    progress.finish("finished");
  } catch {
    // Snapshot parsing and subject diagnostics can contain private input.
    console.error(`Guidance trial failed during ${action === "run" ? progress.stage : "grading"}`);
    process.exitCode = action === "run" ? failureCodes[progress.stage] : 1;
    progress.finish("failed");
  }
}
