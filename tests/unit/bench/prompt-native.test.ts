import { expect, it } from "bun:test";
import { join } from "node:path";
import { admitPrompt, evaluation, promptCatalog, promptSource } from "../../../bench/prompt/native.js";
import { roleCapture } from "../../helpers/role-capture.js";
import { parseFrontmatter } from "../../../src/infra/parsing/yaml/frontmatter.js";
import { createBenchmarkCatalog } from "../../../src/orchestration/modules/development/benchmark/catalog.js";
import { loadBenchmarkPersona, planPersonaBenchmark, runPersonaBenchmark } from "../../../src/orchestration/modules/development/benchmark/persona/persona-benchmark.js";
import { PersonaTaskFailure, renderPersonaTaskGuidance } from "../../../src/orchestration/modules/development/benchmark/persona/persona-run.js";
import { unavailableJudgeAccounting } from "../../../src/orchestration/modules/development/benchmark/scoring/judge.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { repoDefinitions } from "../../helpers/project-definitions.js";
import { benchmarkDeps, fakeRuntime, succeedingCommands } from "./_persona-benchmark-fixtures.js";

const temporaryDirectory = temporaryDirectories();

it("refuses a different resolved effort before starting evaluation or reflection", async () => {
  const model = "gpt-6-luna";
  const runtime = fakeRuntime(() => { throw new Error("offline"); });
  const deps = { ...runtime, captureProviderConnection: async () => ({ ...roleCapture([model]), admit: () => runtime }) };
  for (const role of ["candidate", "judge"] as const) {
    const seat = { role, model, effort: "xhigh" };
    await expect(admitPrompt(deps, [seat], seat)).rejects.toThrow("resolved to gpt-6-luna:high");
  }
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
