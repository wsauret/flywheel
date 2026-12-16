import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAssetResolution } from "../../../src/infra/definitions/agent-assets/loader.js";
import { temporaryDirectories } from "../../helpers/directories.js";

describe("whole-file agent asset resolution", () => {
  const temporaryDirectory = temporaryDirectories();

  it("keeps external content byte-for-byte, including legacy-looking installer fields", () => {
    const tmp = temporaryDirectory("flywheel-agent-assets-");
    const project = join(tmp, "project", ".flywheel");
    const source = join(tmp, "source");
    mkdirSync(project, { recursive: true });
    mkdirSync(source);
    const stamped = `---\nbase_default_hash: ${"a".repeat(64)}\n---\nproject prompt`;
    writeFileSync(join(project, "system-prompt.md"), stamped);

    const resolution = loadAssetResolution(
      [
        { dir: project, layer: "project" },
        { dir: source, layer: "bundled" },
      ],
      "system-prompt.md",
      "bundled prompt",
    );

    expect(resolution.selected?.value).toBe(stamped);
    expect(resolution.selected?.source.identity).toBe(createHash("sha256").update(stamped).digest("hex"));
  });
});
