import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution.js";
import { loadWorkflowDefinitions } from "../../../helpers/workflow-files.js";
import { decodeWorkflowFile } from "../../../../src/workflows/vm/admission/workflow-file.js";
import type { LoadedBrief } from "../../../../src/workflows/definitions/brief.js";
import type { WorkflowDefinition } from "../../../../src/workflows/schema/workflow-schema.js";
import { fileTemporaryDirectory } from "../../../helpers/directories.js";

const TMP = fileTemporaryDirectory("flywheel-def-loader-test-");
const DIR = join(TMP, "workflows");

/** A workflow whose one phase is `work`, with the given record lines. */
const workflowYaml = (id: string, recordLines: readonly string[]): string => [
  `id: ${id}`,
  `name: ${id}`,
  "phases:",
  "  - phase: work",
  ...recordLines.map((line) => `    ${line}`),
].join("\n");

function write(relativePath: string, text: string): string {
  const path = join(DIR, ...relativePath.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function load(): ReturnType<typeof loadWorkflowDefinitions> {
  return loadWorkflowDefinitions(DIR);
}

function authored(workflow: WorkflowDefinition | undefined, definitionId = "work"): LoadedBrief {
  const loaded = workflow && workflow.briefs.get(definitionId);
  if (!loaded) throw new Error(`agent ${definitionId} did not load`);
  return loaded;
}

afterEach(() => {
  rmSync(DIR, { recursive: true, force: true });
});

describe("loadWorkflowDefinitions", () => {
  // Nested containers multiply values; a long string multiplies bytes.
  const AMPLIFIED = {
    containers: [
      "name: Inline",
      "brief: Do it.",
      "output:",
      "  fields:",
      "    f0: &a0 { type: string, description: Result }",
      ...Array.from({ length: 5 }, (_level, index) => {
        const level = index + 1;
        const aliases = Array.from({ length: 10 }, (_, child) => `k${child}: *a${level - 1}`).join(", ");
        return `    f${level}: &a${level} { type: object, fields: { ${aliases} } }`;
      }),
    ],
    strings: [
      "name: Inline",
      `brief: &long ${"x".repeat(100_000)}`,
      "output:",
      "  fields:",
      "    first: { type: string, description: *long }",
      "    second: { type: string, description: *long }",
    ],
    sequenceKeys: [
      "name: Inline",
      `brief: &long ${"x".repeat(50_000)}`,
      ...Array.from({ length: 10 }, (_, index) => `x-key-${index}: { ? [${Array.from({ length: 100 }, () => "*long").join(", ")}] : v }`),
    ],
  };

  it.each(Object.entries(AMPLIFIED))("refuses YAML alias amplification before normalization (%s)", (_amplifier, body) => {
    const result = decodeWorkflowFile({ file: "aliases.yaml", content: workflowYaml("alias-test", body) });
    if (result.ok) throw new Error("alias amplification decoded");
    expect(result.diagnostics).toEqual([expect.objectContaining({
      file: "aliases.yaml", keyPath: "(root)", message: expect.stringContaining("YAML aliases"),
    })]);
  });

  it("expands small YAML aliases into distinct fields", () => {
    const yaml = workflowYaml("alias-test", [
      "name: Inline", "brief: Do it.", "output:", "  fields:",
      "    first: &text { type: string }", "    second: *text",
    ]);
    write("aliases.yaml", yaml);
    const { results, errors } = load();
    expect(errors).toEqual([]);
    expect(authored(results.get("alias-test")).output.fields.map(({ key }) => key)).toEqual(["first", "second"]);
  });

  // A merge key expands inside the YAML parser itself, before any count over
  // the parsed tree, so the parse must not expand one at all.
  it.each([
    { feature: "cyclic aliases", body: ["name: Inline", "brief: Do it.", "output: &cycle { fields: { self: *cycle } }"], message: "The file contains cyclic YAML aliases" },
    { feature: "a merge key", body: ["name: Inline", "brief: Do it.", "output:", "  fields:", "    first: &text { type: string }", "    second: { <<: *text }"], message: "The file uses a YAML merge key (<<)" },
  ])("refuses $feature", ({ body, message }) => {
    const result = decodeWorkflowFile({ file: "refused.yaml", content: workflowYaml("refused", body) });
    if (result.ok) throw new Error("refused YAML decoded");
    expect(result.diagnostics).toEqual([expect.objectContaining({ keyPath: "(root)" })]);
    expect(result.diagnostics[0]?.message).toStartWith(message);
  });

  it("qualifies the inline brief but defaults its transient write to the phase id", () => {
    write("test.yml", workflowYaml("normal.workflow", ["name: Inline Work", "brief: Do the inline work.", "dependencies: [research]"])
      .replace("phase: work", "phase: review_a"));

    const { results, errors } = load();
    expect(errors).toEqual([]);
    const workflow = results.get("normal.workflow");
    const loaded = authored(workflow, "review_a");
    expect(loaded.briefId).toBe("normal.workflow.review_a");
    expect(loaded.procedure).toEqual({ name: "Inline Work", dependencies: ["research"], subagents: [], body: "Do the inline work." });
    expect(workflow?.phases[0]).not.toHaveProperty("writes");
    const resolved = workflow && resolveWorkflowAgents(workflow).get("review_a");
    expect(resolved?.writes).toEqual([{ id: "review_a", lifetime: "transient" }]);
    expect(resolved?.briefId).toBe("normal.workflow.review_a");
  });

  it("refuses an inline workflow whose id cannot prefix a qualified brief id", () => {
    write("test.yaml", workflowYaml("global_test", ["name: Inline", "brief: Return the result."]));
    const { results, errors } = load();
    expect(results.has("global_test")).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("global_test");
  });

  it("reuses an inline brief's body and dependencies with a record-specific name", () => {
    write("test.yaml", workflowYaml("test-wf", ["brief: Do it.", "dependencies: [research]"])
      + "\n  - phase: again\n    runs: work\n    name: Renamed\n  - phase: third\n    runs: work\n");

    const { results, errors } = load();
    expect(errors).toEqual([]);
    const workflow = results.get("test-wf");
    expect(authored(workflow).procedure.name).toBe("work");
    expect(authored(workflow, "again").procedure).toMatchObject({ name: "Renamed", dependencies: ["research"], body: "Do it." });
    expect(workflow && resolveWorkflowAgents(workflow).get("again")).toMatchObject({ name: "Renamed", dependencies: ["research"], body: "Do it." });
    // A record that names no name and whose brief names none shows its own id.
    expect(authored(workflow, "third").procedure).toMatchObject({ name: "third", body: "Do it." });
  });

  it("resolves an inline brief's output path relative to the workflow file", () => {
    const contract = (summary: string): string => JSON.stringify({ summary, fields: { result: { type: "string", description: "The result." } } });
    write("shared/from-workflow.json", contract("Read through the workflow file."));
    write("test.yaml", [
      "id: test-wf",
      "name: test-wf",
      "phases:",
      "  - phase: other",
      "    brief: Other work.",
      "    output: shared/from-workflow.json",
    ].join("\n"));

    const { results, errors } = load();
    expect(errors).toEqual([]);
    const workflow = results.get("test-wf");
    expect(authored(workflow, "other").output.instructions(true)).toContain("Read through the workflow file.");
    expect(authored(workflow, "other").output.fields.map(({ key }) => key)).toContain("result");
  });

  it("names the contract file when its output contract is invalid", () => {
    const file = write("contracts/bad.json", JSON.stringify({ fields: { result: { type: "nope" } } }));
    write("test.yaml", workflowYaml("test-wf", ["brief: Work.", "output: contracts/bad.json"]));

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain(file);
    expect(errors[0]?.message).toContain("invalid output contract");
  });

  it("refuses a brief name that this workflow file does not hold", () => {
    write("test.yaml", workflowYaml("test-wf", ["runs: fly.absent"]));

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('runs brief "fly.absent", which this file does not hold; write the brief inline');
  });

  it("refuses a Windows contract path on every platform and names the workflow file", () => {
    const file = write("test.yaml", workflowYaml("test-wf", ["brief: Do it.", "output: shared\\\\x.json"]));

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.file).toBe(file);
    expect(errors[0]?.message).toContain("backslash");
  });

  it("refuses a contract path that leaves the workflow folder", () => {
    write("test.yaml", workflowYaml("test-wf", ["brief: Do it.", "output: ../outside/x.json"]));

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("leaves the folder of its definition");
  });

  it("loads a file whose mistake has one reading as that reading, and names each repair in one warning", () => {
    write("split.yaml", workflowYaml("split-wf", ["name: Inline", "brief: Do it.", "output:", "  fields:", "    note: { type: string, description: The change,\n        in one sentence. }"]));

    const { results, errors, decoded } = load();
    expect(errors).toEqual([]);
    expect(results.get("split-wf")?.phases[0]).toMatchObject({ output: { fields: { note: { type: "string", description: "The change, in one sentence." } } } });
    // The second line of the flow mapping sits at its key's column, which
    // js-yaml 5 refuses and js-yaml 4 read.
    expect(decoded.get("split-wf")?.repairs).toEqual([
      { keyPath: "(root)", message: expect.stringContaining("line 10 continues a flow collection or quoted text with less indentation than its key") },
      expect.objectContaining({ keyPath: "phases.0.output.fields.note.description", message: expect.stringContaining("an unquoted comma split this text") }),
    ]);
  });

  it("reports a YAML error on a line whose indentation it raised at the column of the file", () => {
    const decoded = decodeWorkflowFile({ file: "raised.yaml", content: workflowYaml("raised", ["name: Inline", "brief: Do it.", "output:", "  fields:", "    note: { type: string,\n        description: [ }"]) });
    if (decoded.ok) throw new Error("invalid YAML decoded");
    expect(decoded.diagnostics).toEqual([expect.objectContaining({ keyPath: "(root)", message: expect.stringMatching(/^The file is not valid YAML at line 10, column 24: /) })]);
  });

  // Each raise parses the whole file again, so an unbounded count of raised
  // lines costs time that grows with the square of the file.
  it("refuses a file with more under-indented flow lines than the parse raises, at the line it refused", () => {
    const items = Array.from({ length: 100 }, (_, index) => `step${index},`).join("\n");
    const decoded = decodeWorkflowFile({ file: "many.yaml", content: workflowYaml("many", ["name: Inline", "brief: Do it.", `dependencies: [first,\n${items}\nlast]`]) });
    if (decoded.ok) throw new Error("a file with 100 raised lines decoded");
    expect(decoded.diagnostics).toEqual([expect.objectContaining({ keyPath: "(root)", message: expect.stringMatching(/^The file is not valid YAML at line \d+, column 1: deficient indentation$/) })]);
  });

  it("reads a sequence used as a mapping key as the key that its items join to", () => {
    write("key.yaml", workflowYaml("key-wf", ["name: Inline", "brief: Do it.", "output:", "  fields:", "    ? [note]", "    : { type: string, description: The change. }"]));

    const { results, errors } = load();
    expect(errors).toEqual([]);
    expect(results.get("key-wf")?.phases[0]).toMatchObject({ output: { fields: { note: { type: "string", description: "The change." } } } });
  });

  it.each([
    "    note:\n      type: string\n      description: Evidence\n      requird: null",
    "    note: { type: string, description: Evidence, requird: null }",
    "    note: { type: string, description: Evidence, requird: }",
  ])("refuses an explicit null key after a description instead of reading it as text: %s", (note) => {
    const text = workflowYaml("block-key", ["name: Inline", "brief: Do it.", "output:", "  fields:", "    other: { type: string, description: Evidence, requird }", ...note.split("\n")]);
    write("block-key.yaml", text);
    const loaded = load();
    expect(loaded.results.size).toBe(0);
    expect(loaded.errors[0]?.message).toContain("fields.note.requird");
    expect(loaded.errors[0]?.message).not.toContain("fields.other.requird");
  });

  it.each(["string", "path", "number"])("drops files_modified only for an envelope-shaped list (item type %s)", (type) => {
    write("files.yaml", workflowYaml("files", ["name: Inline", "brief: Do it.", "output:", "  fields:", `    files_modified: { type: list, description: Changed files., of: { type: ${type} } }`]));
    const loaded = load();
    if (type === "number") {
      expect(loaded.results.size).toBe(0);
      expect(loaded.errors[0]?.message).toContain("files_modified");
    } else {
      expect(loaded.errors).toEqual([]);
      expect(loaded.results.get("files")?.phases[0]).toMatchObject({ output: { fields: {} } });
      expect(loaded.decoded.get("files")?.repairs.map(({ message }) => message).join("\n")).toContain("dropped this field");
    }
  });

  it.each([
    ["files_modified: { type: number, description: Number of changed files. }", "files_modified"],
    ["files_modified: { type: list, of: { type: path, unexpected: true } }", "files_modified.of.unexpected"],
    ["summary: { type: string, unexpected: true }", "summary.unexpected"],
  ])("refuses an invalid envelope field instead of dropping it: %s", (field, path) => {
    write("files.yaml", workflowYaml("files", ["name: Inline", "brief: Do it.", "output:", "  fields:", `    ${field}`]));
    const loaded = load();
    expect(loaded.results.size).toBe(0);
    expect(loaded.errors[0]?.message).toContain(`fields.${path}`);
  });

  it("rejects a workflow with no phases", () => {
    write("bare.yaml", "id: bare\nname: Bare\n");

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("phases");
  });

  it("reports a nested repeat once and keeps unrelated key errors", () => {
    const result = decodeWorkflowFile({
      file: "nested.yaml",
      content: "id: nested\nname: Nested\nphases:\n  - repeat: { while: a.f, max: 2 }\n    phases:\n      - repeat: { each: plan.items }\n        unexpected: true\n        phases:\n          - phase: a\n            brief: A.\n",
    });
    if (result.ok) throw new Error("a nested repeat decoded");
    expect(result.diagnostics).toEqual([expect.objectContaining({ keyPath: "phases.0.phases.0.unexpected" }), {
      file: "nested.yaml",
      keyPath: "phases.0.phases.0",
      message: "is a repeat inside a repeat, which a workflow cannot hold; put its phases in the outer repeat's phases, or move it to its own place after the outer repeat",
    }]);
  });

  it.each([
    ["a bad key of a while loop", "name: N\nphases:\n  - repeat: { while: a.x, max: 2, bogus: 1 }\n    phases:\n      - phase: a\n        brief: A.\n", { entry: "Repeat 1", keyPath: "phases.0.repeat.bogus", message: "Expected no excess property" }],
    ["a bad key of an each loop", "name: N\nphases:\n  - repeat: { each: a.x, bogus: 1 }\n    phases:\n      - phase: a\n        brief: A.\n", { entry: "Repeat 1", keyPath: "phases.0.repeat.bogus", message: "Expected no excess property" }],
    ["a loop of no kind", "name: N\nphases:\n  - repeat: { max: 2 }\n    phases:\n      - phase: a\n        brief: A.\n", { entry: "Repeat 1", keyPath: "phases.0.repeat", message: "needs a `while` or `each` key" }],
    ["an element of no kind", "name: N\nphases:\n  - brief: A.\n", { keyPath: "phases.0", message: "needs a `repeat` or `phase` or `section` key" }],
    ["an empty section", "name: N\nphases: [{section: review, phases: []}]", { entry: 'Section "review"', keyPath: "phases.0.phases", message: "needs at least one phase" }],
    ["a section key on a phase", "name: N\nphases: [{phase: work, section: review}]", { entry: 'Phase "work"', keyPath: "phases.0.section", message: "Expected no excess property" }],
    ["an empty phases list", "name: N\nphases: []\n", { keyPath: "phases", message: "needs at least one phase" }],
    ["an empty repeat body", "name: N\nphases:\n  - repeat: { while: a.x, max: 2 }\n    phases: []\n", { entry: "Repeat 1", keyPath: "phases.0.phases", message: "needs at least one phase" }],
    ["an empty name", "name: \"\"\nphases:\n  - phase: a\n    brief: A.\n", { keyPath: "name", message: "Expected a value with a length of at least 1" }],
  ])("states %s once, at its own key path", (_case, body, diagnostic) => {
    const result = decodeWorkflowFile({ file: "shape.yaml", content: `id: shape\n${body}` });
    if (result.ok) throw new Error("a malformed file decoded");
    expect(result.diagnostics).toEqual([{ file: "shape.yaml", ...diagnostic }]);
  });

  it.each([
    ["{section: Review, phases: [{phase: work}]}", "phases.0.section"],
    [`{section: ${"a".repeat(33)}, phases: [{phase: work}]}`, "phases.0.section"],
    ["{section: review, phases: [{phase: scan}]}, {section: review, phases: [{phase: check}]}", "phases.1.section"],
    ["{section: review, phases: [{section: inner, phases: [{phase: work}]}]}", "phases.0.phases.0.section"],
    ["{section: review, phases: [{repeat: {each: input.files}, phases: [{phase: work}]}]}", "phases.0.phases.0.repeat"],
    ["{repeat: {each: input.files}, phases: [{section: review, phases: [{phase: work}]}]}", "phases.0.phases.0.section"],
  ])("rejects invalid section syntax at its authored key: %s", (entry, path) => {
    const result = decodeWorkflowFile({ file: "bad.yaml", content: `id: bad\nname: Bad\nphases: [${entry}]` });
    if (result.ok) throw new Error("an invalid section decoded");
    expect(result.diagnostics.map(({ keyPath }) => keyPath)).toContain(path);
  });

  it("rejects a dotted phase id, which would make an output reference ambiguous", () => {
    write("dotted.yaml", workflowYaml("dotted", ["name: Inline", "brief: Do it."]).replace("phase: work", "phase: fly.work"));

    const { errors } = load();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("a phase or agent name must start with a lowercase letter");
  });
});
