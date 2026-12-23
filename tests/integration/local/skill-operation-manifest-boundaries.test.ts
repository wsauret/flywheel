import { afterEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { activeOperationIds, manifestPath } from "../../../src/orchestration/modules/learning/skills/skill-operation-manifest.js";

const TMP = join(tmpdir(), `flywheel-operation-record-boundaries-${process.pid}-${Date.now()}`);
const GLOBAL_ROOT = join(TMP, "skills");

function writeLinkedFiles(paths: readonly string[]): void {
  const first = paths[0];
  if (!first) return;
  writeFileSync(first, "{}");
  for (const path of paths.slice(1)) linkSync(first, path);
}

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("skill operation manifest scale boundaries", () => {
  test("unrelated entries cannot trip the record bound or hide a record", () => {
    const manifest = manifestPath(GLOBAL_ROOT, "7".padStart(64, "0"));
    const area = dirname(manifest);
    mkdirSync(area, { recursive: true });
    writeLinkedFiles(Array.from({ length: 513 }, (_, index) => join(area, `junk-${index}.json`)));
    writeFileSync(manifest, "{}");

    expect(activeOperationIds(GLOBAL_ROOT)).toEqual(["7".padStart(64, "0")]);
  });
});
