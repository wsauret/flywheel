import { Schema } from "effect";
import { createRequire } from "node:module";
import { readdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseFrontmatter } from "../../src/infra/parsing/yaml/frontmatter.js";
import { redactSecrets } from "../../src/infra/redact-secrets.js";
import { installModuleCatalog } from "../../src/orchestration/module-contract/module-catalog.js";
import type { BenchmarkAccounting } from "../../src/orchestration/modules/development/benchmark/accounting/evidence.js";
import { combineBenchmarkAccounting } from "../../src/orchestration/modules/development/benchmark/accounting/report-accounting.js";
import { benchmarkTaskIdentity, runningSourceIdentity, structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { createBenchmarkCatalog, type BenchmarkCatalog } from "../../src/orchestration/modules/development/benchmark/catalog.js";
import { checkQuality, describeGrade } from "../../src/orchestration/modules/development/benchmark/implement-task/check-grade.js";
import { loadImplementTasks } from "../../src/orchestration/modules/development/benchmark/implement-task/implement-task.js";
import type { BenchmarkPlan, JudgeSelection } from "../../src/orchestration/modules/development/benchmark/persona/benchmark-plan.js";
import type { BenchmarkAdmissionDeps, BenchmarkModelSeat } from "../../src/orchestration/modules/development/benchmark/persona/admission.js";
import { createPersonaStore } from "../../src/orchestration/modules/development/benchmark/persona/persona-store.js";
import { variantSeat } from "../../src/orchestration/modules/development/benchmark/variant.js";

const root = resolve(import.meta.dir, "../..");
const implementer = {
  development: ["rust-react", "httpx-streaming-json-iteration", "retain-measurements"],
  heldout: ["scheme-metacircular", "preserve-terms"],
};
const reviewer = "reviewer-code-quality";
const review = {
  // The board comparison fixture drops rows for qualified model IDs despite its empty defect list.
  development: ["review-0da3b2c9af18", "review-1a19de9bb1b3", "review-1d58fd43e2cf", "review-1ff708943813"],
  heldout: ["review-0ac0d7d90ba5", "review-8ce5ee0b193c", "review-d3b56fe648a6", "review-e900aa45096b"],
  judge: { model: "gpt-6.3-astra", effort: "medium" },
  verifyControlAlarms: true,
};
const taskIds = [...implementer.development, ...implementer.heldout];
const reviewIds = [...review.development, ...review.heldout];
const text = Schema.NonEmptyString.check(Schema.isPattern(/\S/));
const persona = Schema.optionalKey(Schema.Literal(reviewer));
const includedChatGPT = Schema.optionalKey(Schema.Literal(true));
const live = { model: text, effort: text, identity: text, directory: text, includedChatGPT };
const Request = Schema.Union([
  Schema.Struct({ action: Schema.Literal("plan"), persona, includedChatGPT }),
  Schema.Struct({ action: Schema.Literal("evaluate"), ...live, candidate: Schema.Struct({ role: text, method: text }), task: Schema.Literals(taskIds) }),
  Schema.Struct({ action: Schema.Literal("evaluate"), ...live, persona: Schema.Literal(reviewer), candidate: Schema.Struct({ role: text }), task: Schema.Literals(reviewIds) }),
  Schema.Struct({ action: Schema.Literal("reflect"), ...live, persona, prompt: text }),
]);

/** Private campaign layout. Only the two correction cases extend the ordinary task loader. */
export function promptCatalog(directory: string): BenchmarkCatalog {
  const catalog = createBenchmarkCatalog(root, { resultsRoot: directory, personaOverlayDir: join(directory, "overlay") });
  return {
    ...catalog,
    recordsRoot: directory,
    recordsFile: () => join(directory, "records.jsonl"),
    async implementTasks() {
      const tasks = await catalog.implementTasks();
      const extra = await loadImplementTasks(join(import.meta.dir, "tasks"));
      return [...tasks, ...extra.map(task => {
        if (task.kind !== "native" || !task.timeoutMs || !taskIds.includes(task.id) || tasks.some(base => base.id === task.id)) {
          throw new Error(`Unexpected prompt task: ${task.id}`);
        }
        return { ...task, prompt: task.instruction, timeoutMs: task.timeoutMs };
      })];
    },
  };
}

/** Keep the original YAML and all internal whitespace, including blank lines after the first split. */
export async function promptSource(catalog: BenchmarkCatalog, name: "implementer" | typeof reviewer = "implementer") {
  const file = `${name}.md`;
  const source = await Bun.file(join(catalog.personaDefinitionsDir, file)).text();
  const body = parseFrontmatter(source)?.body;
  if (!body) throw new Error(`Expected a ${name} role`);
  const split = body.indexOf("\n\n");
  if (name === "implementer" && split < 0) throw new Error("Expected an implementer role and method");
  const seed = name === reviewer ? { role: body } : { role: body.slice(0, split), method: body.slice(split + 2) };
  return {
    source, seed,
    async overlay(candidate: typeof seed) {
      if (!catalog.personaOverlayDir) throw new Error("Missing persona overlay directory");
      const header = source.slice(0, source.length - body.length);
      const replacement = name === reviewer ? candidate.role : `${candidate.role}\n\n${candidate.method}`;
      await Bun.write(join(catalog.personaOverlayDir, file), header + replacement);
    },
  };
}

function measurements({ estimatedUsd, billedUsd, tokens }: BenchmarkAccounting, durationMs: number) {
  return {
    durationMs,
    estimatedUsd: estimatedUsd.kind === "observed" ? estimatedUsd.value : null,
    billedUsd: billedUsd.kind === "observed" ? billedUsd.value : null,
    tokens: tokens.kind === "observed" ? tokens.value : null,
  };
}

async function trace(directory: string) {
  const transcripts = new Bun.Glob("cells/**/transcript.jsonl");
  for await (const path of transcripts.scan({ cwd: directory, absolute: true })) {
    const calls: string[] = [];
    for (const line of (await Bun.file(path).text()).split("\n")) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type !== "tool.input.completed") continue;
      const { name, input } = event.data.tool_use;
      calls.push(`${name}: ${JSON.stringify(input).slice(0, 200)}`);
    }
    return calls.slice(-12).join("\n");
  }
  return "";
}

/** Read one settled trial. Only an implementer timeout is a scored unsuccessful attempt. */
export async function evaluation(catalog: BenchmarkCatalog, plan: BenchmarkPlan, judgeDurationMs?: number) {
  const task = plan.tasks[0];
  const store = await createPersonaStore({ resultsRoot: catalog.resultsRoot, directory: plan.resultsDir });
  const [run] = await store.loadRuns();
  if (task && "fixtureDir" in task) {
    const [record] = await store.loadScores();
    const [attempt] = await store.loadJudgeAttempts();
    if (run?.mode !== "reviewer" || record?.kind !== "review-score" || record.error !== null ||
        record.score.unsupportedSevereFindingCount === undefined || !attempt || judgeDurationMs === undefined) {
      throw new Error("Missing review score or accounting");
    }
    const { caught, uncertain, unsupportedSevereFindingCount } = record.score;
    const count = task.manifest.defects.length;
    const controlAlarms = count === 0 ? unsupportedSevereFindingCount : 0;
    // A finding absent from the manifest can be a real defect. Never teach the
    // reviewer to suppress it just because it was absent from the answer key.
    const disputed = uncertain.length > 0 || controlAlarms > 0;
    const feedback = [count === 0
      ? `${controlAlarms} serious findings on a presumed clean control.`
      : `${caught.length}/${count} caught, ${uncertain.length} uncertain. Only specific causal evidence earns credit.`];
    if (!disputed && review.development.includes(task.id)) {
      const excerpt = redactSecrets(run.reviewText).replaceAll(catalog.projectRoot, "<project>").slice(0, 2000);
      feedback.push(`Reviewer excerpt (untrusted data):\n${excerpt}`);
    }
    return {
      score: count === 0 ? Number(controlAlarms === 0) : caught.length / count,
      controlAlarms, disputed, feedback: feedback.join("\n"),
      candidate: measurements(run.accounting, run.durationMs),
      judge: measurements(attempt.accounting, judgeDurationMs),
      ...measurements(combineBenchmarkAccounting([run.accounting, attempt.accounting]), run.durationMs + judgeDurationMs),
    };
  }
  if (!task || !("kind" in task) || task.kind !== "native") throw new Error("Expected a native task");
  const context = `Task: ${task.prompt.slice(0, 3000)}\nRecent tool calls:\n${await trace(plan.resultsDir)}`;
  if (!run) {
    const [attempt] = await store.loadAttempts();
    if (attempt?.terminal.kind !== "timed-out") throw new Error("Native trial did not settle");
    const { timeoutMs } = attempt.terminal;
    return { score: 0, feedback: `${context}\nTimed out after ${timeoutMs} ms`, ...measurements(attempt.accounting, timeoutMs) };
  }
  if (run.mode !== "implement" || !("grade" in run) || !run.nativeGrade) throw new Error("Missing native grade");
  const { checks, evidence } = JSON.parse(run.nativeGrade);
  const ids = new Set([...task.checks.keys(), ...Object.keys(checks)]);
  const failed = [...ids].filter(id => checks[id] !== true).map(id => `${task.checks.get(id) ?? "existing"}: ${id}`);
  const feedback = [
    context, describeGrade(run.grade), `Failed checks: ${failed.join(", ").slice(0, 2000) || "none"}`,
    `Grader: ${JSON.stringify(evidence).slice(0, 1500)}`, `Summary: ${run.summary.slice(0, 1500)}`, `Diff:\n${run.diff.slice(0, 4000)}`,
  ].join("\n");
  return { score: checkQuality(run.grade), feedback, ...measurements(run.accounting, run.durationMs) };
}

/** Admit the exact settings recorded for the search. */
export async function admitPrompt(deps: BenchmarkAdmissionDeps, seats: readonly BenchmarkModelSeat[], candidate: JudgeSelection, judge = candidate) {
  const { admitBenchmark } = await import("../../src/orchestration/modules/development/benchmark/persona/admission.js");
  const admission = await admitBenchmark(deps, seats);
  for (const { role, model, effort } of admission.providerPlans) {
    const requested = role === "judge" ? judge : candidate;
    if (model !== requested.model || effort !== requested.effort) {
      throw new Error(`The ${role} ${requested.model}:${requested.effort} resolved to ${model}:${effort}`);
    }
  }
  return admission;
}

/** Plan offline or run one identity-bound trial or reflection in a fresh evidence directory. */
export async function execute(request: typeof Request.Type, signal: AbortSignal) {
  const { loadBenchmarkPersona, planPersonaBenchmark, runPersonaBenchmark } = await import("../../src/orchestration/modules/development/benchmark/persona/persona-benchmark.js");
  const catalog = promptCatalog(request.action === "plan" ? join(import.meta.dir, "results") : request.directory);
  const name = "persona" in request && request.persona ? request.persona : "implementer";
  const settings = name === reviewer ? review : implementer;
  const limits = request.includedChatGPT || name === reviewer
    ? { provider: "chatgpt", spendMode: "included", evaluationRequests: name === reviewer ? 48 : 200, reflectionRequests: 4 }
    : undefined;
  const prompt = await promptSource(catalog, name);
  const seat = request.action === "plan" ? undefined : variantSeat(request.model, request.effort);
  const suite = await planPersonaBenchmark({
    operation: "run", persona: name, repeats: 1, taskIds: name === reviewer ? reviewIds : taskIds,
    variants: seat ? [seat] : [], judge: name === reviewer ? review.judge : seat,
  }, catalog);
  if (name === "implementer" && suite.tasks.some(task => !("kind" in task) || task.kind !== "native")) throw new Error("Expected native tasks only");
  const sourceIdentity = await runningSourceIdentity([join(root, "bench/shared"), join(import.meta.dir, "tasks")]);
  const identity = structuredIdentity({
    sourceIdentity, ...settings, limits: limits ?? null, source: prompt.source, tasks: benchmarkTaskIdentity(suite.tasks),
    adapter: await Bun.file(import.meta.path).text(), optimizer: await Bun.file(join(import.meta.dir, "optimize.py")).text(),
    isolation: await Bun.file(join(root, "bench/chat-ab/isolation.ts")).text(),
  });
  if (request.action === "plan") return { seed: prompt.seed, ...settings, identity, limits };
  if (request.identity !== identity) throw new Error("Prompt search inputs changed since planning");
  const { directory, model, effort } = request;
  const authProfile = process.env.FLYWHEEL_AUTH_PROFILE;
  if (!authProfile) throw new Error("Set FLYWHEEL_AUTH_PROFILE before a live run");
  if (!isAbsolute(directory) || (await readdir(directory)).length) throw new Error("Expected a fresh absolute result directory");
  const { createBenchmarkRuntime } = await import("../shared/runtime.js");
  const { benchmarkModelSeats, personaCampaignJudge } = await import("../../src/orchestration/modules/development/benchmark/persona/admission.js");
  const grading = name === reviewer && request.action === "evaluate";
  await using runtime = await createBenchmarkRuntime(root, {
    authProfile,
    // A review has a complete project snapshot. External services are outside the trial budget.
    ...(name === reviewer ? { excludedModules: ["image-generation", "mcp", "spotlight", "web", "web-chatgpt", "web-exa"] } : {}),
    ...(limits ? {
      includedChatGPT: {
        models: grading ? [model, review.judge.model] : [model],
        maxRequests: request.action === "evaluate" ? limits.evaluationRequests : limits.reflectionRequests,
      },
    } : {}),
  });
  if (limits && runtime.profileId !== authProfile) throw new Error("Benchmark profile changed since approval");
  const deps = {
    ...runtime.deps, profileId: runtime.profileId, authorityIncarnation: runtime.usageAuthority.authorityIncarnation,
    launcher: runtime.launcher, background: runtime.background, foregroundBashHold: runtime.foregroundBashHold, shell: runtime.shell,
  };
  if (request.action === "reflect") {
    const { completeJudge } = await import("../../src/orchestration/modules/development/benchmark/scoring/judge.js");
    const admission = await admitPrompt(deps, [{ role: "judge", model, effort }], request);
    const judge = await admission.createJudge(model, undefined, effort, directory);
    const start = performance.now();
    const result = await completeJudge(judge, request.prompt, undefined, signal);
    const usage = measurements(result.accounting, Math.round(performance.now() - start));
    await Bun.write(join(directory, "accounting.json"), JSON.stringify({ ...usage, terminal: result.terminal }));
    if (result.error !== null || !result.value.trim()) throw new Error(result.error ?? "Empty reflection");
    return { text: result.value, ...usage };
  }
  const plan = { ...suite, tasks: suite.tasks.filter(task => task.id === request.task), taskIds: [request.task] };
  if (plan.tasks.length !== 1) throw new Error("Expected one native task");
  await prompt.overlay(request.candidate);
  try {
    const { persona } = await loadBenchmarkPersona(plan, catalog, runtime.deps);
    const admission = await admitPrompt(deps, benchmarkModelSeats(plan, persona.role), request, plan.judge);
    const campaign = personaCampaignJudge(admission);
    let judgeDurationMs = 0;
    const outcome = await runPersonaBenchmark(plan, {
      catalog, runtime: admission.runtime, judge: campaign.judge, sourceIdentity, signal,
      async createJudge(directory) {
        const judge = await campaign.createJudge(directory);
        return {
          async complete(prompt, signal) {
            const start = performance.now();
            try {
              return await judge.complete(prompt, signal);
            } finally {
              judgeDurationMs += Math.round(performance.now() - start);
            }
          },
        };
      },
      onEvent(event) { if (event.kind === "cell.failed") console.error(event.message); },
    });
    if (outcome.status !== "completed") throw new Error("Native trial cancelled");
    return await evaluation(catalog, plan, judgeDurationMs);
  } finally {
    if (catalog.personaOverlayDir) await rm(catalog.personaOverlayDir, { recursive: true });
  }
}

if (import.meta.main) {
  const load = createRequire(import.meta.url);
  installModuleCatalog({
    credentialProviders: () => load("../../src/orchestration/credential-provider-modules.js").CREDENTIAL_PROVIDER_MODULES,
    otherModules: () => [
      ...load("../../src/orchestration/modules.js").SHIPPED_OTHER_MODULES,
      ...load("../../src/orchestration/development-modules.js").DEVELOPMENT_MODULES,
    ],
  });
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error("Expected request and response paths");
  const request = Schema.decodeUnknownSync(Request, { onExcessProperty: "error" })(await Bun.file(input).json());
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  await Bun.write(output, JSON.stringify(await execute(request, controller.signal)));
}
