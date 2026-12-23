import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { resolveAssetRef, type AssetLocation } from "../../../../src/workflows/definitions/definition-assets.js";
import { withLoadedContent } from "../../../../src/workflows/definitions/loader.js";
import { WorkflowDefinitionSchema } from "../../../../src/workflows/schema/workflow-schema.js";
import { Schema } from "effect";
import { temporaryDirectories } from "../../../helpers/directories.js";

const PROJECT: AssetLocation = { dir: "/scratch/project/workflows", path: "nested/flow.yaml" };
const temporary = temporaryDirectories();

describe("resolveAssetRef", () => {
  it("resolves a relative path from the folder of the file that wrote it", () => {
    expect(resolveAssetRef(PROJECT, "contracts/one.json")).toEqual({ dir: PROJECT.dir, path: "nested/contracts/one.json" });
    expect(resolveAssetRef(PROJECT, "../contracts/plan.json")).toEqual({ dir: PROJECT.dir, path: "contracts/plan.json" });
  });

  // Paths are POSIX on every platform, so a Windows path fails the same way
  // on macOS, Linux, and Windows instead of reading a different file.
  it.each([
    ["contracts\\one.json", "backslash"],
    ["C:/contracts/one.json", "drive prefix"],
    ["c:contracts", "drive prefix"],
    ["/etc/one.json", "must be relative"],
    ["", "must not be empty"],
    ["../../outside.json", "leaves the folder"],
    ["contracts/", "does not name a file"],
  ])("rejects %j: %s", (ref, message) => {
    expect(() => resolveAssetRef(PROJECT, ref)).toThrow(message);
  });
});

describe("the contract files of a workflow", () => {
  const targets = { fields: { targets: { type: "list", max: 4, unique: "id", description: "The targets.", of: { type: "object", fields: { id: { type: "string", description: "The id." } } } } } };
  const solo = (input: unknown) => {
    const dir = temporary("flywheel-definition-assets-");
    mkdirSync(join(dir, "contracts"));
    writeFileSync(join(dir, "contracts", "result.json"), JSON.stringify({ summary: "What the work did.", fields: { result: { type: "string", description: "The result." } } }));
    writeFileSync(join(dir, "contracts", "targets.json"), JSON.stringify(input));
    const definition = Schema.decodeUnknownSync(WorkflowDefinitionSchema)({
      id: "solo", name: "Solo", input: "contracts/targets.json",
      phases: [{ phase: "work", brief: "Do the work.", output: "contracts/result.json" }],
    });
    return { dir, load: () => withLoadedContent(definition, { location: { dir, path: "solo.yaml" }, provenance: { id: "solo", layer: "project", filePath: join(dir, "solo.yaml") } }) };
  };

  it("load from the folder of the workflow file, once, with the briefs", () => {
    const workflow = solo(targets).load();
    expect(workflow.briefs.get("work")?.briefId).toBe("solo.work");
    expect(workflow.briefs.get("work")?.output.fields.map(({ key }) => key)).toContain("result");
    expect(workflow.inputContract?.fields).toMatchObject([{ key: "targets", type: "list", max: 4, unique: "id" }]);
  });

  it("refuse an input contract that declares an output envelope key, and name the file", () => {
    const { dir, load } = solo({ summary: "Not an input key.", fields: {} });
    expect(load).toThrow(`Workflow "solo" input: ${join(dir, "contracts", "targets.json")}: invalid input contract:\nsummary: `);
  });
});
