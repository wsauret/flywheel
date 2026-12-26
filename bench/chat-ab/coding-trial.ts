import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Redacted, Schema } from "effect";
import { createCliLauncher } from "../../src/cli/account-service/runtime-launch.js";
import { Log } from "../../src/infra/diagnostics/log.js";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import { createJsonFile } from "../../src/orchestration/modules/development/benchmark/campaign/json-lines.js";
import { captureBenchmarkPipe } from "../../src/orchestration/modules/development/benchmark/execution/artifact-capture.js";
import { requireStrictBenchmarkSettlement } from "./benchmark-infrastructure.js";
import { campaignArtifactReference } from "./campaign-artifacts.js";
import { preparedFlywheelInvocation, type CampaignInvocationCapture, type CampaignSubjectContext } from "./campaign-subject.js";
import { validateGuidanceSnapshot } from "./guidance-auth.js";
import type { GuidanceThrottle } from "./guidance-capacity.js";
import { REPO_ROOT } from "./harness-paths.js";
import { openWorkerPromptSource, workerPromptCapture } from "./worker-prompt.js";
import { requestsByProvider, servedByUnlistedProvider } from "./worker-providers.js";
import {
  prepareWorkerOutput, publishWorkerArtifacts, workerCapacity, WorkerCommit, workerProgress, WorkerRequest,
  workerStagedAuth, workerStrict, workerSubjectContext, workerSubjectScope,
} from "./worker-trial.js";

const Request = Schema.Struct({
  ...WorkerRequest.fields,
  base: WorkerCommit,
  agent_s: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2_147_483)),
});
type CodingRequest = typeof Request.Type;

const failureCodes = { setup: 64, snapshot: 65, fixture: 67, subject: 68, capture: 69, collectionTimeout: 70 };
type Progress = ReturnType<typeof workerProgress<keyof typeof failureCodes>>;

const PROJECT = "/app";
const AUDIT_EVENTS = [
  "session.created", "chat.entries.appended", "tool.input.completed", "tool.result.recorded",
  "tool.execution_output.recorded", "file.read", "file.changed",
];

/** Point the subject at its staged copy of the task image's language homes. Only a Rust task has a cargo home. */
export function subjectToolchainEnv(toolchain: string, path: string | undefined): CampaignSubjectContext["env"] {
  const cargo = join(toolchain, "cargo");
  return {
    GOPATH: join(toolchain, "go"),
    // The task pins a pnpm version. pnpm looks for it here before it downloads one.
    PNPM_HOME: join(toolchain, "pnpm"),
    // Last on PATH: the subject owns this directory, so it must not shadow a system command.
    ...(existsSync(cargo)
      ? { PATH: `${path}:${join(cargo, "bin")}`, CARGO_HOME: cargo, RUSTUP_HOME: join(toolchain, "rustup") }
      : {}),
  };
}

class PatchCollectionTimeout extends Error {}

/** Export the byte-exact patch between the pinned base and the subject's HEAD, never its working tree. */
export async function captureCodingPatch(subject: CampaignSubjectContext, base: string, path: string, timeoutMs = 300_000) {
  const pending = `${path}.${crypto.randomUUID()}`;
  try {
    const scope = subject.launcher.open();
    let sha256: string;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    try {
      const child = await scope.spawnOwned([
        "git", "--no-replace-objects", "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color",
        "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", base, "HEAD", "--",
      ], { cwd: subject.projectRoot, env: subject.env });
      child.stdin?.end();
      const stop = () => { void child.terminate().catch(() => {}); };
      let expired = false;
      timer = setTimeout(() => { expired = true; stop(); }, timeoutMs);
      const [patch, stderr] = await Promise.allSettled([
        captureBenchmarkPipe(child.stdout, pending, undefined, stop),
        captureBenchmarkPipe(child.stderr, `${path}.stderr`, undefined, stop),
      ] as const);
      const exit = await child.exited;
      if (expired) throw new PatchCollectionTimeout("Committed patch capture timed out");
      if (exit.code !== 0 || exit.ownership !== "surrendered" || patch.status !== "fulfilled" || stderr.status !== "fulfilled") {
        throw new Error("Committed patch capture failed");
      }
      sha256 = patch.value.sha256;
    } finally {
      clearTimeout(timer);
      settled = (await scope.close()).settled;
    }
    if (!settled) throw new Error("Patch capture ownership unsettled");
    await link(pending, path);
    return { path: campaignArtifactReference(subject.artifactDir, path), sha256 };
  } finally {
    await rm(pending, { force: true });
  }
}

async function executeTrial(
  request: CodingRequest, instruction: string, snapshot: Redacted.Redacted<string>,
  workspace: string, directory: string, progress: Progress,
): Promise<number> {
  const source = join("/opt/treatments", request.revision);
  const selection = await openWorkerPromptSource(REPO_ROOT, source, request);
  const launcher = await createCliLauncher();
  try {
    let promptStarted = false;
    let deadlineReached = false;
    let stoppedForCapacity = false;
    let stopHeadless: (() => void) | undefined;
    let wallSeconds: number | undefined;
    const isolated = workerSubjectScope(launcher.scope, owned => {
      const started = performance.now();
      stopHeadless = () => { void owned.terminate().catch(() => {}); };
      const timer = setTimeout(() => {
        deadlineReached = true;
        stopHeadless?.();
      }, request.agent_s * 1000);
      void owned.exited.then(exit => {
        clearTimeout(timer);
        if (exit.ownership === "surrendered") wallSeconds = (performance.now() - started) / 1000;
      }, () => clearTimeout(timer));
    });
    const subject = await workerSubjectContext(isolated, workspace, PROJECT, directory, {
      ...subjectToolchainEnv("/opt/subject-toolchain", process.env.PATH),
      ...(selection?.nativeProject ? { FLYWHEEL_EVAL_PROJECT_ROOT: PROJECT } : {}),
    });
    const run = ownedCommandRunner(isolated);
    const git = async (...args: string[]) => {
      const result = await run(["git", "--no-replace-objects", ...args], { cwd: PROJECT, env: subject.env });
      if (result.exitCode !== 0 || result.timedOut || result.stdoutTruncated) throw new Error("Coding fixture Git setup failed");
      return result.stdout.trim();
    };
    progress.enter("fixture");
    if (await git("rev-parse", "--verify", "HEAD") !== request.base) throw new Error("Coding fixture base mismatch");
    await git("config", "--local", "user.name", "Benchmark Subject");
    await git("config", "--local", "user.email", "benchmark@example.invalid");

    progress.enter("subject");
    const capacity = workerCapacity(source, subject);
    const invocation = preparedFlywheelInvocation(source, { ...request, authProfile: "benchmark" }, {
      stagedAuth: workerStagedAuth(workspace, request.provider, snapshot),
      onProgress: progress.onProgress,
      async observePrompt(id, signal) {
        promptStarted = true;
        if (await capacity.observePrompt(id, signal) === "cancel" && !signal.aborted) {
          stoppedForCapacity = true;
          // Leave the controller's scope open for post-settlement accounting queries.
          stopHeadless?.();
        }
      },
    });
    const capture: CampaignInvocationCapture = { executions: [], questionArtifacts: new Map(), answered: new Set(), approvals: 0 };
    const message = `${instruction}\n\nWork in /app. Commit your final changes locally. Only \`git diff --binary ${request.base} HEAD\` will be graded. Do not look up an existing solution or publish your changes.`;
    const result = await invocation.execute(subject, message, capture);
    const status = wallSeconds === undefined || !promptStarted ? null
      : deadlineReached ? "timeout" : result.outcome === "failed" ? null : "completed";
    const totals = result.totalAccounting;
    const accounting = {
      wallSeconds: wallSeconds ?? result.wallMs / 1000,
      billedUsd: totals.billedUsd.kind === "observed" ? totals.billedUsd.value : null,
      estimatedUsd: totals.estimatedUsd.kind === "observed" ? totals.estimatedUsd.value : null,
      childSessions: result.evidence.kind === "observed" ? result.evidence.childSessionCount : null,
      requestsByProvider: requestsByProvider(result.evidence),
    };
    const artifacts = Object.fromEntries(Object.entries(result.artifacts).map(([kind, artifact]) =>
      [kind, { ...artifact, path: campaignArtifactReference(directory, artifact.path) }]));
    await createJsonFile(join(directory, "native.json"), JSON.stringify({
      ...request, ...accounting, outcome: result.outcome, exitCode: result.exitCode, sessionId: result.sessionId,
      reason: result.reason, totalAccounting: totals, approvals: capture.approvals, artifacts,
    }));

    let refusal: GuidanceThrottle | undefined;
    try {
      refusal = await capacity.refusal(result, stoppedForCapacity);
    } catch {
      // The attempt still has accounting, but cannot distinguish capacity from another API failure.
      if (status !== "timeout") return failureCodes.subject;
    }
    if (refusal) {
      await createJsonFile(join(directory, "throttle.json"), JSON.stringify(refusal));
      return 75;
    }
    if (status === null || servedByUnlistedProvider(result.evidence, request.provider)) return failureCodes.subject;
    progress.enter("capture");
    const audit = workerPromptCapture(request, selection, capture.executions, directory, subject.projectRoot,
      invocation.searchEvents.bind(undefined, subject));
    let lookupEvidence: Awaited<ReturnType<typeof captureCodingPatch>> | null = null;
    try {
      // Store rows contain input and hydrated output from the isolated session tree, including children.
      const lookup = await audit.search(undefined, AUDIT_EVENTS, join(directory, "lookup-events.jsonl"));
      lookupEvidence = { path: campaignArtifactReference(directory, lookup.stdout.path), sha256: lookup.stdout.sha256 };
    } catch {
      // Keep the committed patch even if the private lookup export failed.
    }
    const promptEvidence = await audit.write();
    let patch: Awaited<ReturnType<typeof captureCodingPatch>> | null = null;
    let patchCollection: "failed" | "timeout" | undefined;
    try {
      patch = await captureCodingPatch(subject, request.base, join(directory, "model.patch"));
    } catch (error) {
      const expired = error instanceof PatchCollectionTimeout;
      if (status !== "timeout") return expired ? failureCodes.collectionTimeout : failureCodes.capture;
      patchCollection = expired ? "timeout" : "failed";
    }
    if (!lookupEvidence && status !== "timeout") return failureCodes.capture;
    await createJsonFile(join(directory, "trial.json"), JSON.stringify({
      ...request, ...accounting, status, patch, patchCollection, lookupEvidence, promptEvidence,
    }));
    return 0;
  } finally {
    await launcher.dispose();
  }
}

async function runCodingTrial(requestPath: string, output: string, progress: Progress): Promise<number> {
  if (process.platform !== "linux" || process.getuid?.() !== 0 || process.env.CODING_WORKER !== "1"
    || REPO_ROOT !== "/opt/controller" || process.cwd() !== REPO_ROOT) {
    throw new Error("Coding execution requires the disposable worker image");
  }
  requireStrictBenchmarkSettlement();
  const request = Schema.decodeUnknownSync(Request, workerStrict)(JSON.parse(await readFile(requestPath, "utf8")));
  const instruction = await readFile(join("/opt/cases", request.case, "instruction.md"), "utf8");
  progress.enter("snapshot");
  const snapshot = Redacted.make(await Bun.stdin.text());
  const secrets = validateGuidanceSnapshot(Redacted.value(snapshot), request.provider);
  progress.enter("setup");
  await prepareWorkerOutput(output);
  const workspace = await mkdtemp(join(tmpdir(), "coding-"));
  try {
    await chmod(workspace, 0o711);
    const directory = join(workspace, "evidence");
    await mkdir(directory, { mode: 0o700 });
    const code = await executeTrial(request, instruction, snapshot, workspace, directory, progress);
    progress.enter("capture", code ? "failed" : "finished");
    await publishWorkerArtifacts(directory, output, secrets, "Unsafe coding evidence");
    return code;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  Log.suppress();
  const [action, request, output, ...extra] = process.argv.slice(2);
  using progress = workerProgress<keyof typeof failureCodes>("coding", "setup");
  try {
    if (action !== "run" || !request || !output || extra.length) throw new Error("Invalid coding trial arguments");
    process.exitCode = await runCodingTrial(resolve(request), resolve(output), progress);
    progress.finish(process.exitCode === failureCodes.capture || process.exitCode === failureCodes.collectionTimeout ? "failed" : "finished");
  } catch {
    process.exitCode = failureCodes[progress.stage];
    progress.finish("failed");
  }
  if (process.exitCode !== 0 && process.exitCode !== 75) {
    console.error(`Coding trial failed (code ${process.exitCode})`);
  }
}
