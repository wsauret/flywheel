import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { OwnedCommandRunner } from "../../src/infra/owned-command.js";
import { ownedCommandRunner } from "../../src/infra/owned-command.js";
import type { LauncherScope } from "../../src/infra/process-supervisor.js";
import type { Effort } from "../../src/infra/definitions/workflow/workflow-types.js";
import { bytesIdentity, directoryIdentity, structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { canonicalModelId } from "../../src/infra/providers/model-id.js";
import { executeClaudeCodeBenchmark } from "../../src/orchestration/modules/development/benchmark/execution/claude-code-execution.js";
import { executeHeadlessBenchmark, type HeadlessBenchmarkInput } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution.js";
import type { HeadlessBenchmarkExecution } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";
import { writeArtifactFile } from "../../src/orchestration/modules/development/benchmark/campaign/json-lines.js";
import type { CampaignExecutionOutcome, CampaignRoles, CampaignTreatmentRecord } from "./campaign-store.js";
import { campaignDesignAnswer, campaignPersonReply, campaignWorkflowApproval, recordCampaignAnswer, type ScriptedPerson } from "./campaign-policy.js";
import { challengeConversationEvidence } from "./challenge-reply.js";
import { REPO_ROOT } from "./harness-paths.js";
import { prepareSourceTreatment, resolveSourceTreatment, validatePreparedTreatment } from "./source-treatment.js";
import { operatorAccountHome, type CellAgent, type CellIsolation } from "./isolation.js";
import { cellAuthExport, claudeCodeTokenEnvironment } from "../shared/claude-setup-token.js";
import { captureBenchmarkPipe } from "../../src/orchestration/modules/development/benchmark/execution/artifact-capture.js";
import { campaignToolExclusionEvidence } from "./campaign-tool-evidence.js";

export type CampaignSubjectKind = "flywheel" | "claude-code";
interface SubjectSettings {
  readonly model: string;
  readonly effort: Effort;
  readonly authProfile: string;
  readonly roles?: CampaignRoles;
  readonly workflowsMode?: "on";
}
export type CampaignTreatment =
  | { readonly subject?: "flywheel"; readonly revision: string; readonly patches?: readonly string[]; readonly model?: string; readonly effort?: Effort; readonly authProfile?: string; readonly roles?: CampaignRoles; readonly disabledTools?: readonly string[] }
  | { readonly subject: "claude-code"; readonly model?: string; readonly effort?: Effort; readonly ultracode?: true; readonly plugin?: string };

const PLUGIN_BUILDER = "scripts/build-claude-plugin.ts";

export interface CampaignSubjectContext {
  readonly launcher: LauncherScope;
  readonly projectRoot: string;
  readonly artifactDir: string;
  readonly env: { readonly [name: string]: string | undefined };
  readonly wrapCommand: (command: readonly string[]) => readonly string[];
  readonly claudeCodeSessionId?: string;
}
export interface CampaignInvocationCapture {
  readonly executions: HeadlessBenchmarkExecution[];
  readonly questionArtifacts: Map<number, HeadlessBenchmarkExecution["artifacts"]>;
  readonly answered: Set<string>;
  approvals: number;
  challenge?: CampaignExecutionOutcome["challenge"];
  challengeReply?: HeadlessBenchmarkExecution["artifacts"][string];
}
export interface PreparedCampaignSubject {
  readonly kind: CampaignSubjectKind;
  readonly isolationAgent: CellAgent;
  readonly environment: { readonly [name: string]: string };
  confinement(hiddenTaskDirs: readonly string[]): Parameters<CellIsolation["confine"]>[0];
  preflight(context: CampaignSubjectContext): Promise<string>;
  record(id: string, settingsIdentity: string): CampaignTreatmentRecord;
  validate(): Promise<void>;
  searchEvents?(context: CampaignSubjectContext, sessionId: string | undefined, type: string | readonly string[], path: string, keepLine?: (line: string) => boolean): ReturnType<typeof captureCampaignEventSearch>;
  /** `challenge` is delivered after the first run. `person` answers the questions of a run without a challenge. */
  execute(context: CampaignSubjectContext, message: NonNullable<HeadlessBenchmarkInput["message"]>, capture: CampaignInvocationCapture, challenge?: string, person?: ScriptedPerson): Promise<HeadlessBenchmarkExecution>;
}

async function binaryIdentity(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** Claude Code's CLI takes dashed model ids rather than Flywheel's decimal canonical ids. */
function claudeCodeModelId(model: string): string {
  return canonicalModelId(model).replace(/(\d)\.(\d)/g, "$1-$2");
}

function controllerWriteDenied(): string[] {
  return [join(REPO_ROOT, "node_modules", ".cache")];
}

/** Keep the original JSONL lines selected by the artifact owner. */
export function selectCampaignEventLines(stream: ReadableStream<Uint8Array>, keep: (line: string) => boolean): ReadableStream<Uint8Array> {
  let pending = "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const encoder = new TextEncoder();
  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      const retained = lines.filter(keep);
      if (retained.length) controller.enqueue(encoder.encode(`${retained.join("\n")}\n`));
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending && keep(pending)) controller.enqueue(encoder.encode(pending));
    },
  }));
}

/** Stream one public event search into immutable artifacts before returning to cell cleanup. */
export async function captureCampaignEventSearch(input: HeadlessBenchmarkInput, sessionId: string | undefined, type: string | readonly string[], path: string, keepLine?: (line: string) => boolean) {
  const scope = input.launcher.open();
  let response: { stdout: HeadlessBenchmarkExecution["artifacts"][string]; stderr: HeadlessBenchmarkExecution["artifacts"][string] } | undefined;
  let failure: { cause: unknown } | undefined;
  try {
    const command = [...input.commandPrefix, "events", "search", ...(sessionId ? ["--session", sessionId] : []),
      ...(typeof type === "string" ? [type] : type).flatMap((value) => ["--type", value]),
      "--limit", "0", "--json", "--project-root", input.projectRoot];
    const reader = await scope.spawnOwned(input.wrapCommand ? input.wrapCommand(command) : command, {
      cwd: input.projectRoot, env: input.env,
    });
    reader.stdin?.end();
    const stop = () => { void reader.terminate().catch(() => {}); };
    const pipes = await Promise.allSettled([
      captureBenchmarkPipe(reader.stdout && keepLine ? selectCampaignEventLines(reader.stdout, keepLine) : reader.stdout, path, undefined, stop),
      captureBenchmarkPipe(reader.stderr, `${path}.stderr`, undefined, stop),
    ] as const);
    const exit = await reader.exited;
    const [stdout, stderr] = pipes;
    if (exit.code !== 0 || exit.ownership !== "surrendered" || stdout.status !== "fulfilled" || stderr.status !== "fulfilled") throw new Error(`Subject ${type} capture failed`);
    response = { stdout: stdout.value, stderr: stderr.value };
  } catch (cause) {
    failure = { cause };
  }
  const closure = await scope.close();
  if (!closure.settled) throw new Error(`Subject ${type} capture ownership unsettled: ${closure.reason}`, { cause: failure?.cause });
  if (failure) throw failure.cause;
  return response!;
}

/** Resolve immutable subject identity without submitting candidate work. Preparation and execution are subject-owned. */
export async function resolveCampaignSubject(treatment: CampaignTreatment, settings: SubjectSettings, run: OwnedCommandRunner, family?: string) {
  if (treatment.subject === "claude-code") {
    const found = Bun.which("claude", { PATH: process.env.PATH });
    if (!found) throw new Error("claude-code requires claude on PATH");
    const binaryPath = await realpath(found);
    const binarySha256 = await binaryIdentity(binaryPath);
    const version = await run([binaryPath, "--version"], { cwd: REPO_ROOT });
    if (version.exitCode !== 0 || version.timedOut || version.stdoutTruncated || !version.stdout.trim()) throw new Error("Claude Code --version failed");
    const pluginSource = treatment.plugin === undefined ? undefined : await resolveSourceTreatment(REPO_ROOT, treatment.plugin, run);
    if (pluginSource) {
      const builder = await run(["git", "cat-file", "-e", `${pluginSource.revision}:${PLUGIN_BUILDER}`], { cwd: REPO_ROOT });
      if (builder.exitCode !== 0) throw new Error(`Plugin revision ${treatment.plugin} (${pluginSource.revision}) has no ${PLUGIN_BUILDER}; name a Flywheel revision that builds the Claude plugin`);
    }
    const binary = { subject: "claude-code" as const, binaryPath, binarySha256, binaryVersion: version.stdout.trim(), model: claudeCodeModelId(settings.model), effort: settings.effort,
      ...(treatment.ultracode ? { ultracode: true as const } : {}) };
    // The built plugin's content identity joins the record once preparation builds it.
    const identity = { ...binary, ...(pluginSource ? { plugin: { revision: pluginSource.revision } } : {}) };
    return {
      kind: "claude-code" as const, identity,
      async prepare(directory: string): Promise<PreparedCampaignSubject> {
        // Build from the revision's own tree, so the plugin cannot drift from a Flywheel treatment of the same revision.
        // The build is deterministic, so a resumed campaign rebuilds it and its manifest refuses a different result.
        const plugin = pluginSource && await (async () => {
          const prepared = await prepareSourceTreatment({ repoRoot: REPO_ROOT, harnessRoot: REPO_ROOT, directory: join(directory, "source"), source: pluginSource, run });
          const dir = join(directory, "plugin");
          const build = await run(["bun", "run", "build:claude-plugin", "--out", dir], { cwd: prepared.root, timeoutMs: 600_000 });
          if (build.exitCode !== 0 || build.timedOut) throw new Error(`Claude plugin build failed at ${pluginSource.revision} (exit ${build.exitCode})\n${build.stderr}`);
          return { dir, record: { revision: pluginSource.revision, identity: await directoryIdentity(dir) } };
        })();
        return {
          // The cell cannot read the login keychain, so the CLI runs on a setup token, which its shell commands inherit.
          kind: "claude-code", isolationAgent: { kind: "claude-code" }, environment: await claudeCodeTokenEnvironment(),
          confinement: () => ({ hidden: [], own: [], readonly: [binaryPath, ...(plugin ? [plugin.dir] : [])], writeDenied: controllerWriteDenied() }),
          preflight: async () => structuredIdentity({ ...identity, ...(family ? { family } : {}) }),
          record: (id, settingsIdentity) => ({ id, ...binary, ...(plugin ? { plugin: plugin.record } : {}), settingsIdentity }),
          async validate() {
            if (await binaryIdentity(binaryPath) !== binarySha256) throw new Error(`Claude Code binary changed during campaign: ${binaryPath}`);
            if (plugin && await directoryIdentity(plugin.dir) !== plugin.record.identity) throw new Error(`Claude plugin changed during campaign: ${plugin.dir}`);
          },
          async execute(context, message, capture) {
            if (typeof message !== "string") throw new Error("Claude Code accepts baseline task messages, not Flywheel inline skills");
            const execution = await executeClaudeCodeBenchmark({ ...context, sessionId: context.claudeCodeSessionId, artifactDir: join(context.artifactDir, "run-0"), binaryPath, model: identity.model, effort: settings.effort, ultracode: treatment.ultracode === true, ...(plugin ? { pluginDir: plugin.dir } : {}), message });
            capture.executions.push(execution);
            return execution;
          },
        };
      },
    };
  }
  const source = await resolveSourceTreatment(REPO_ROOT, treatment.revision, run, treatment.patches);
  return {
    kind: "flywheel" as const, identity: { ...source, ...(treatment.disabledTools ? { disabledTools: treatment.disabledTools } : {}) },
    async prepare(directory: string): Promise<PreparedCampaignSubject> {
      const prepared = await prepareSourceTreatment({ repoRoot: REPO_ROOT, harnessRoot: REPO_ROOT, directory, source, run });
      const authExport = await cellAuthExport(await operatorAccountHome(), settings.authProfile, REPO_ROOT);
      return {
        kind: "flywheel", isolationAgent: { kind: "flywheel", authProfile: settings.authProfile },
        environment: { FLYWHEEL_DISABLE_UPDATE_CHECK: "1", ...(settings.roles ? { FLYWHEEL_ROLES: JSON.stringify(settings.roles) } : {}) },
        confinement: (hiddenTaskDirs) => ({
          hidden: hiddenTaskDirs.map((path) => join(prepared.root, relative(REPO_ROOT, path))),
          own: [join(prepared.root, "node_modules", ".cache")],
          readonly: [prepared.root], writeDenied: controllerWriteDenied(),
        }),
        record: (id, settingsIdentity) => ({
          id, revision: source.revision, sourceIdentity: prepared.sourceIdentity,
          dependencyIdentity: structuredIdentity({ declarations: source.dependencyIdentity, installed: prepared.installedDependencyIdentity }),
          harnessIdentity: prepared.harnessIdentity, settingsIdentity,
          ...(settings.roles ? { roles: settings.roles } : {}),
          ...(treatment.disabledTools ? { disabledTools: treatment.disabledTools } : {}),
          ...(source.patches ? { patches: source.patches } : {}),
          ...(settings.workflowsMode ? { workflowsMode: settings.workflowsMode } : {}),
        }),
        validate: () => validatePreparedTreatment(prepared, run),
        ...preparedFlywheelInvocation(prepared.root, settings, { authExport, disabledTools: treatment.disabledTools, family }),
      };
    },
  };
}

/** A prepared source tree serves both the isolated native campaign and a disposable trial.
 *  It runs its own public CLI for preflight, each turn and every evidence query. */
export function preparedFlywheelInvocation(root: string, settings: SubjectSettings, options: {
  readonly family?: string;
  readonly disabledTools?: readonly string[];
  readonly authExport?: HeadlessBenchmarkInput["authExport"];
  readonly stagedAuth?: HeadlessBenchmarkInput["stagedAuth"];
  readonly observePrompt?: HeadlessBenchmarkInput["observePrompt"];
  readonly onProgress?: HeadlessBenchmarkInput["onProgress"];
}): Pick<PreparedCampaignSubject, "preflight" | "execute"> & Required<Pick<PreparedCampaignSubject, "searchEvents">> {
  const { family, authExport, stagedAuth, observePrompt, onProgress, disabledTools } = options;
  const input = (context: CampaignSubjectContext) => ({
    ...context, commandPrefix: [process.execPath, "--conditions=browser", join(root, "scripts/source-cli.ts")],
    profile: settings.authProfile, model: settings.model, effort: settings.effort,
    ...(authExport ? { authExport } : {}),
    inspectRoles: true,
    disabledTools, stagedAuth, observePrompt, onProgress,
    requireWorkflowsOn: settings.workflowsMode === "on",
  });
  return {
    async preflight(context) {
      const result = await executeHeadlessBenchmark(input(context));
      if (result.outcome !== "preflight" || !result.plan || result.evidence.kind !== "observed") {
        throw new Error(`Flywheel preflight requires Agent Client Protocol v1 headless chat, its model and effort configuration options, its dev.flywheel/settings, and events evidence (${result.reason ?? result.outcome}; artifacts ${context.artifactDir})`);
      }
      const chat = result.plan.assignments.find((row) => row.slot.kind === "role" && row.slot.roleId === "chat")!;
      return structuredIdentity({ profileId: result.plan.profile.effectiveId, model: chat.model, effort: chat.effort,
        ...(settings.roles ? { roles: settings.roles } : {}), ...(disabledTools ? { disabledTools } : {}), ...(settings.workflowsMode ? { workflowsMode: result.workflowsMode } : {}), ...(family ? { family } : {}) });
    },
    searchEvents: (context, sessionId, type, path, keepLine) => captureCampaignEventSearch(input(context), sessionId, type, path, keepLine),
    async execute(context, message, capture, challenge, person) {
      const subject = input(context);
      const reader = ownedCommandRunner(context.launcher);
      // The design question a challenge revises: left open by the first run, then answered by the challenge prompt.
      let designOpen: string | undefined;
      let delivered = false;
      let designApproved = false;
      let personApprovals = 0;
      let asked = false;
      const answerQuestion: NonNullable<HeadlessBenchmarkInput["answerQuestion"]> = (form) => {
        asked = true;
        const workflowAnswer = campaignWorkflowApproval(form, capture.answered);
        if (workflowAnswer) {
          recordCampaignAnswer(capture, form.toolCallId, "approve");
          return workflowAnswer;
        }
        const designAnswer = campaignDesignAnswer(form, capture.answered);
        if (challenge === undefined) {
          if (designAnswer) {
            if (!person || personApprovals >= person.designApprovals) return undefined;
            personApprovals++;
            recordCampaignAnswer(capture, form.toolCallId, "approve");
            return designAnswer;
          }
          const reply = person?.reply === undefined ? undefined : campaignPersonReply(form, capture.answered, person.reply);
          if (reply) recordCampaignAnswer(capture, form.toolCallId, "reply");
          return reply;
        }
        if (!designAnswer) return undefined;
        if (!delivered) {
          designOpen = form.toolCallId;
          return undefined;
        }
        if (designApproved) return undefined;
        designApproved = true;
        recordCampaignAnswer(capture, form.toolCallId, "approve");
        return designAnswer;
      };
      const questions = async (sessionId: string) => {
        const request = await reader(subject.wrapCommand([
          ...subject.commandPrefix, "events", "search", "--session", sessionId,
          "--type", "agent_input.*", "--limit", "0", "--json", "--project-root", context.projectRoot,
        ]), { cwd: context.projectRoot, env: subject.env });
        const path = join(context.artifactDir, `run-${capture.executions.length - 1}`, "questions.jsonl");
        await writeArtifactFile(path, request.stdout);
        await writeArtifactFile(`${path}.stderr`, request.stderr);
        capture.questionArtifacts.set(capture.executions.length - 1, {
          questions: { path, sha256: bytesIdentity(request.stdout), bytes: Buffer.byteLength(request.stdout) },
          questionsStderr: { path: `${path}.stderr`, sha256: bytesIdentity(request.stderr), bytes: Buffer.byteLength(request.stderr) },
        });
        if (request.exitCode !== 0 || request.stdoutTruncated || request.stderrTruncated || request.timedOut) throw new Error("Subject question evidence command failed");
      };
      const execute = async (invocation: HeadlessBenchmarkInput) => {
        asked = false;
        let execution = await executeHeadlessBenchmark({ ...invocation, answerQuestion });
        if (disabledTools?.length) {
          try {
            if (execution.evidence.kind !== "observed") throw new Error("Tool exclusion request inventory is unavailable");
            const requestEvidence = execution.evidence.value;
            const audit = await captureCampaignEventSearch(invocation, undefined, ["prompt.assembled", "tool_surface.selected", "context.application.recorded", "context.transformer.applied"], join(invocation.artifactDir, "tool-surfaces.jsonl"));
            execution = { ...execution, artifacts: { ...execution.artifacts, toolSurfaces: audit.stdout, toolSurfacesStderr: audit.stderr } };
            const proof = campaignToolExclusionEvidence(await readFile(audit.stdout.path, "utf8"), requestEvidence, disabledTools);
            const path = join(invocation.artifactDir, "disabled-tools.json");
            const text = JSON.stringify(proof);
            await writeArtifactFile(path, text);
            execution = { ...execution, artifacts: { ...execution.artifacts, disabledTools: { path, sha256: bytesIdentity(text), bytes: Buffer.byteLength(text) } } };
            if (proof.violations.length) execution = { ...execution, outcome: "failed", reason: `Disabled tools were offered: ${proof.violations.map(row => `${row.sessionId}/${row.requestId}:${row.tool}`).join(", ")}` };
          } catch (error) {
            execution = { ...execution, outcome: "failed", reason: `Disabled tool exposure could not be verified from recorded requests: ${error instanceof Error ? error.message : String(error)}` };
          }
        }
        capture.executions.push(execution);
        // The typed question facts behind each form the run asked, or the question it left open.
        if (execution.sessionId && (asked || execution.outcome === "input_required")) await questions(execution.sessionId);
        return execution;
      };
      let result = await execute({ ...subject, message, artifactDir: join(context.artifactDir, "run-0") });
      if (challenge === undefined) return result;
      const sessionId = result.sessionId;
      const revise = result.outcome === "input_required" ? designOpen : undefined;
      if (!sessionId || !(revise || result.outcome === "complete" || result.outcome === "incomplete")) {
        capture.challenge = { delivered: "none", reason: result.outcome === "input_required" ? "root question is not a single design approval" : `first run ended ${result.outcome}` };
        return result;
      }
      const before = await captureCampaignEventSearch(subject, sessionId, "chat.entries.appended", join(context.artifactDir, "challenge-before.jsonl"));
      capture.questionArtifacts.set(0, { ...capture.questionArtifacts.get(0), challengeBefore: before.stdout, challengeBeforeStderr: before.stderr });
      const challengePosition = challengeConversationEvidence(await readFile(before.stdout.path, "utf8"), sessionId).position;
      capture.challenge = { delivered: revise ? "revise-design" : "message" };
      if (revise) recordCampaignAnswer(capture, revise, "revise-design");
      delivered = true;
      // A new process resumes the session, so the challenge run keeps its own artifacts.
      result = await execute({
        ...subject, sessionId, message: challenge, artifactDir: join(context.artifactDir, `run-${capture.executions.length}`),
        ...(revise ? { answers: revise } : {}),
      });
      const after = await captureCampaignEventSearch(subject, sessionId, "chat.entries.appended", join(context.artifactDir, "challenge-after.jsonl"));
      const index = capture.executions.length - 1;
      capture.questionArtifacts.set(index, { ...capture.questionArtifacts.get(index), challengeAfter: after.stdout, challengeAfterStderr: after.stderr });
      const text = challengeConversationEvidence(await readFile(after.stdout.path, "utf8"), sessionId, challengePosition).text;
      const path = join(context.artifactDir, "challenge-reply.md");
      await writeArtifactFile(path, text);
      capture.challengeReply = { path, sha256: bytesIdentity(text), bytes: Buffer.byteLength(text) };
      return result;
    },
  };
}
