import { describe, expect, test } from "bun:test";
import { chooseOxlintRuns } from "../../../scripts/lint-oxlint.js";

describe("chooseOxlintRuns", () => {
  test("gives each config the changed files under its own targets", () => {
    expect(chooseOxlintRuns(["bench/chat-ab/score.ts", "bench/harbor/hill.ts", "src/tui/app.tsx", "tests/helpers/directories.ts", "tests/preload.ts", "tests/unit/scripts/a.test.ts"], [])).toEqual({
      mode: "changed-files",
      runs: [
        { config: "oxlint.config.ts", paths: ["bench/chat-ab/score.ts", "src/tui/app.tsx", "tests/unit/scripts/a.test.ts"] },
        { config: "oxlint-partial.jsonc", paths: ["bench/chat-ab/score.ts", "bench/harbor/hill.ts", "tests/helpers/directories.ts", "tests/preload.ts"] },
      ],
    });
  });

  test("gives a file below bench/chat-ab only to the config that lints all of bench", () => {
    expect(chooseOxlintRuns(["bench/chat-ab/nested/a.ts"], [])).toEqual({
      mode: "changed-files",
      runs: [{ config: "oxlint-partial.jsonc", paths: ["bench/chat-ab/nested/a.ts"] }],
    });
  });

  test("adds each file that imports a changed file directly, and no file further up", () => {
    const imports = [
      { sourcePath: "tests/helpers/b.ts", targetPath: "src/a.ts" },
      { sourcePath: "src/b.ts", targetPath: "src/a.ts" },
      { sourcePath: "src/c.ts", targetPath: "src/b.ts" },
      { sourcePath: "webview/src/d.ts", targetPath: "src/a.ts" },
      { sourcePath: "src/a.ts", targetPath: "src/e.ts" },
    ];
    expect(chooseOxlintRuns(["src/a.ts"], imports)).toEqual({
      mode: "changed-files",
      runs: [
        { config: "oxlint.config.ts", paths: ["src/a.ts", "src/b.ts"] },
        { config: "oxlint-partial.jsonc", paths: ["tests/helpers/b.ts"] },
      ],
    });
  });

  test("runs nothing for files that oxlint does not lint or that no config covers", () => {
    expect(chooseOxlintRuns([], [])).toEqual({ mode: "changed-files", runs: [] });
    expect(chooseOxlintRuns(["README.md", "src/infra/prompt.md", "vscode/src/extension.ts", "tests/top-level.ts"], [])).toEqual({ mode: "changed-files", runs: [] });
  });

  test.each([
    "oxlint.config.ts",
    "oxlint-partial.jsonc",
    "package.json",
    "bun.lock",
    "scripts/lint-oxlint.ts",
    "scripts/oxlint-plugin-flywheel.js",
    "scripts/oxlint-plugin-flywheel/rules/no-record.js",
    "scripts/oxlint-plugin-anti-slop/effect/index.ts",
  ])("lints the whole tree when %s changed", (path) => {
    expect(chooseOxlintRuns(["src/cli/index.ts", path], [])).toEqual({ mode: "whole-tree", reason: `${path} changed` });
  });

  test("does not lint the whole tree for a plugin that neither config loads or for a nested package.json", () => {
    expect(chooseOxlintRuns(["relay/package.json", "scripts/oxlint-plugin-jev/src/index.ts"], [])).toEqual({
      mode: "changed-files",
      runs: [{ config: "oxlint.config.ts", paths: ["scripts/oxlint-plugin-jev/src/index.ts"] }],
    });
  });

  test("lints the whole tree when the changed paths exceed a Windows command line", () => {
    const paths = Array.from({ length: 1000 }, (_, index) => `src/orchestration/modules/file-${index}.ts`);
    expect(chooseOxlintRuns(paths, []).mode).toBe("whole-tree");
  });
});
