import { expect, it } from "bun:test";
import { join } from "node:path";
import { admitPrompt, evaluation, execute, promptCatalog, promptSource } from "../../../bench/prompt/native.js";
import { roleCapture } from "../../helpers/role-capture.js";
import { parseFrontmatter } from "../../../src/infra/parsing/yaml/frontmatter.js";
import { createRuntimeEvent } from "../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import { createBenchmarkCatalog } from "../../../src/orchestration/modules/development/benchmark/catalog.js";
import { loadBenchmarkPersona, planPersonaBenchmark, runPersonaBenchmark } from "../../../src/orchestration/modules/development/benchmark/persona/persona-benchmark.js";
import { PersonaTaskFailure, renderPersonaTaskGuidance } from "../../../src/orchestration/modules/development/benchmark/persona/persona-run.js";
import { unavailableJudgeAccounting } from "../../../src/orchestration/modules/development/benchmark/scoring/judge.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { repoDefinitions } from "../../helpers/project-definitions.js";
import { benchmarkDeps, fakeRuntime, succeedingCommands } from "./_persona-benchmark-fixtures.js";

const temporaryDirectory = temporaryDirectories();
const reviewer = "reviewer-code-quality";
const judge = { model: "gpt-6.3-astra", effort: "medium" };

it("refuses a different resolved effort before starting evaluation or reflection", async () => {
  const model = "gpt-6-luna";
  const runtime = fakeRuntime(() => { throw new Error("offline"); });
  const deps = { ...runtime, captureProviderConnection: async () => ({ ...roleCapture([model, judge.model]), admit: () => runtime }) };
  for (const role of ["candidate", "judge"] as const) {
    const seat = { role, model, effort: "xhigh" };
    await expect(admitPrompt(deps, [seat], seat)).rejects.toThrow("resolved to gpt-6-luna:high");
  }
  const candidate = { role: "candidate", model, effort: "high" } as const;
  const seats = [candidate, { role: "judge", ...judge }] as const;
  await admitPrompt(deps, seats, candidate, judge);
  await expect(admitPrompt(deps, seats, candidate, { ...judge, effort: "high" })).rejects.toThrow("judge gpt-6.3-astra:high resolved to gpt-6.3-astra:medium");
});

it("plans one native cell and replaces only the implementer body in its rendered guidance", async () => {
  const directory = temporaryDirectory("prompt-native-");
  const original = createBenchmarkCatalog(process.cwd());
  const source = await Bun.file(join(original.personaDefinitionsDir, "implementer.md")).text();
  const body = parseFrontmatter(source)!.body;
  const candidate = { role: "Implement the request.", method: "Check the result.\n\nReport evidence." };
  const catalog = promptCatalog(directory);
  const { seed, overlay } = await promptSource(catalog);
  expect(`${seed.role}\n\n${seed.method}`).toBe(body);
  await overlay(candidate);
  const plan = await planPersonaBenchmark({ persona: "implementer", variants: [], operation: "run", taskIds: ["rust-react"] }, catalog);
  expect(plan.tasks).toMatchObject([{ kind: "native", id: "rust-react" }]);
  const runtime = { ...fakeRuntime(() => { throw new Error("offline"); }), definitions: repoDefinitions() };
  const render = async (input: typeof catalog) => {
    const { persona, registry } = await loadBenchmarkPersona(plan, input, runtime);
    return renderPersonaTaskGuidance(persona, registry, runtime);
  };
  const baseline = await render(original);
  const replacement = `${candidate.role}\n\n${candidate.method}`;
  const rendered = await render(catalog);
  expect(rendered.task).toContain(replacement);
  expect(rendered).toEqual({ ...baseline, task: baseline.task.replace(body.trim(), replacement) });
  expect(catalog.recordsFile(plan.persona, plan.stamp)).toStartWith(directory);
});

it("replaces only the reviewer role and preserves the composed review method and tools", async () => {
  const catalog = promptCatalog(temporaryDirectory("prompt-review-"));
  const original = createBenchmarkCatalog(process.cwd());
  const source = await Bun.file(join(original.personaDefinitionsDir, `${reviewer}.md`)).text();
  const body = parseFrontmatter(source)!.body;
  const { seed, overlay } = await promptSource(catalog, reviewer);
  const planned = await execute({ action: "plan", persona: reviewer }, new AbortController().signal);
  expect(planned).toMatchObject({ seed: { role: body }, judge, verifyControlAlarms: true });
  if (!("seed" in planned)) throw new Error("Expected a prompt plan");
  expect(seed).toEqual(planned.seed);
  const role = "Inspect the changes.\n\nTrace the effects.";
  await overlay({ role });
  expect(await Bun.file(join(catalog.personaOverlayDir!, `${reviewer}.md`)).text()).toBe(source.replace(body, role));
  const plan = await planPersonaBenchmark({ persona: reviewer, variants: [], operation: "run", taskIds: [planned.development[0]!] }, catalog);
  const runtime = { ...fakeRuntime(() => { throw new Error("offline"); }), definitions: repoDefinitions() };
  const render = async (input: typeof catalog) => {
    const { persona, registry } = await loadBenchmarkPersona(plan, input, runtime);
    return renderPersonaTaskGuidance(persona, registry, runtime);
  };
  const baseline = await render(original);
  expect(baseline.task).toContain(body.trim());
  expect(await render(catalog)).toEqual({ ...baseline, task: baseline.task.replace(body.trim(), role) });
});

it("scores defects and control alarms and shares only sanitized development excerpts without labels", async () => {
  const runtime = {
    ...fakeRuntime(({ onEvent }) => {
      onEvent(createRuntimeEvent("model.assistant_message.recorded", {
        type: "model.assistant_message.recorded",
        message: { content: [{ type: "text", text: `Reviewed ${process.cwd()}/index.ts` }] },
      }));
      onEvent(createRuntimeEvent("model.usage.measured", {
        budget_stream_id: "review",
        usage_entry: {
          attemptId: crypto.randomUUID(), occurredAt: "2026-01-01T00:00:00.000Z", profileId: "profile",
          attribution: { kind: "candidate", providerId: "openai_api" }, spendMode: "direct_api", credentialLineage: crypto.randomUUID(),
          model: "review-model", tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          classification: "real_spend", price: { kind: "priced", estimatedUsd: 0.25, rateCard: {}, provenance: "test" },
          currency: "USD", coverage: "complete",
        },
      }));
      return { terminal: { kind: "completed" } };
    }),
    definitions: repoDefinitions(),
  };
  const accounting = {
    ...unavailableJudgeAccounting("offline"), billedUsd: { kind: "observed" as const, value: 0 },
    tokens: { kind: "observed" as const, value: 80 },
  };
  const tasks = await createBenchmarkCatalog(process.cwd()).reviewTasks(reviewer);
  for (const { task, severe, expected } of [
    { task: "review-d3b56fe648a6", severe: 1, expected: { score: 0.5, controlAlarms: 0, disputed: true } },
    { task: "review-1d58fd43e2cf", severe: 3, expected: { score: 1, controlAlarms: 0, disputed: false } },
    { task: "review-8ce5ee0b193c", severe: 0, expected: { score: 1, controlAlarms: 0, disputed: false } },
    { task: "review-1ff708943813", severe: 0, expected: { score: 1, controlAlarms: 0, disputed: false } },
    { task: "review-1ff708943813", severe: 2, expected: { score: 0, controlAlarms: 2, disputed: true } },
    { task: "review-1ff708943813", severe: undefined, expected: null },
  ]) {
    const catalog = { ...promptCatalog(temporaryDirectory("review-score-")), reviewTasks: async () => tasks };
    const plan = await planPersonaBenchmark({ persona: reviewer, variants: [], operation: "run", taskIds: [task] }, catalog);
    const fixture = plan.tasks[0]!;
    if (!("fixtureDir" in fixture)) throw new Error("Expected a review fixture");
    const labels = fixture.manifest.defects.map(defect => defect.id);
    const text = JSON.stringify({ caught: labels.slice(0, 1), uncertain: labels.slice(1), unsupported_finding_count: 3, unsupported_severe_finding_count: severe });
    await runPersonaBenchmark(plan, {
      ...benchmarkDeps(runtime, process.cwd(), []), catalog, judge,
      createJudge: async () => ({ complete: async () => ({ text, accounting }) }),
    });
    if (!expected) {
      await expect(evaluation(catalog, plan, 30)).rejects.toThrow("Missing review score");
      continue;
    }
    const result = await evaluation(catalog, plan, 30);
    expect(result).toMatchObject({
      ...expected, billedUsd: 0.25, estimatedUsd: null, tokens: 200,
      candidate: { tokens: 120, billedUsd: 0.25 }, judge: { tokens: 80, billedUsd: 0, durationMs: 30 },
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(30);
    expect(result.feedback).not.toContain(process.cwd());
    if (expected.disputed || task === "review-8ce5ee0b193c") expect(result.feedback).not.toContain("index.ts");
    else expect(result.feedback).toContain("index.ts");
    for (const label of labels) expect(result.feedback).not.toContain(label);
    if (labels.length > 1) expect(result.feedback).toContain("1 uncertain");
    expect(result.feedback).not.toContain("unsupported findings");
  }
});

it("returns native check quality, missing and broken check IDs, trace and separate usage even on timeout", async () => {
  const accounting = { ...unavailableJudgeAccounting("offline"), billedUsd: { kind: "observed" as const, value: 0 } };
  const runOwnedCommand: typeof succeedingCommands = async (command, options) => {
    const output = command.find(arg => arg.startsWith("--output="));
    if (output) await Bun.write(output.slice("--output=".length), "");
    if (command[2] === "grade") {
      const checks = { "hidden.test.ts > keep zeros": true, regression: false };
      await Bun.write(command[6]!, JSON.stringify({ checks, evidence: "validation failed" }));
    }
    return succeedingCommands(command, options);
  };
  const runtime = { ...fakeRuntime(() => { throw new Error("offline"); }), definitions: repoDefinitions(), runOwnedCommand };
  for (const timeout of [false, true]) {
    const catalog = promptCatalog(temporaryDirectory("prompt-cell-"));
    const { seed, overlay } = await promptSource(catalog);
    await overlay(seed);
    const plan = await planPersonaBenchmark({ persona: "implementer", variants: [], operation: "run", taskIds: ["retain-measurements"] }, catalog);
    await runPersonaBenchmark(plan, {
      ...benchmarkDeps(runtime, process.cwd(), []), catalog,
      nativeInvocation: {
        sourceIdentity: "offline",
        async run(request) {
          const event = { type: "tool.input.completed", data: { tool_use: { name: "read", input: { path: "index.ts" } } } };
          await Bun.write(request.transcriptPath!, JSON.stringify(event));
          if (timeout) throw new PersonaTaskFailure({ kind: "timed-out", timeoutMs: 900_000 }, { durationMs: 900_004, accounting }, "timeout");
          return { durationMs: 45, accounting, summary: "Changed the filter", handoff: undefined };
        },
      },
    });
    const result = await evaluation(catalog, plan);
    expect(result).toMatchObject({ score: timeout ? 0 : 0.2, durationMs: timeout ? 900_000 : 45, billedUsd: 0, estimatedUsd: null, tokens: null });
    expect(result.feedback).toContain("index.ts");
    if (!timeout) {
      expect(result.feedback).toContain("existing: regression");
      expect(result.feedback).toContain("core: hidden.test.ts > retain separate measurements");
      expect(result.feedback).toContain("Changed the filter");
    }
  }
});
