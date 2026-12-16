import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";

// Guards the alpha oxlint <-> eslint-plugin-solid jsPlugin bridge. oxlint loads
// eslint-plugin-solid through its experimental JS-plugin API (oxlint.config.ts
// jsPlugins); if a version bump, a plugin-API change, or a config regression breaks
// that bridge, the solid rules silently stop firing and src/ loses its reactivity
// gate with a green lint. This test runs the PRODUCTION config over the permanent
// coverage fixtures and asserts the rules still fire -- so a broken bridge fails CI.
const repoRoot = resolve(import.meta.dir, "../..");
const oxlint = join(repoRoot, "node_modules", ".bin", "oxlint");
const config = join(repoRoot, "oxlint.config.ts");
// Blank Flywheel's packaged ast-grep napi-rs override; oxlint must load its own native binding.
const oxlintEnv = { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: "" };

interface Diagnostic {
  filename: string;
  code: string;
  severity: string;
  labels: { span: { line: number } }[];
}

describe("oxlint <-> eslint-plugin-solid jsPlugin bridge", () => {
  const coverage = "oxlint-solid-coverage.tsx";
  const typed = "oxlint-solid-typed-reactivity.tsx";
  const result = spawnSync(oxlint, ["--config", config, "--format=json", `tests/fixtures/${coverage}`, `tests/fixtures/${typed}`], {
    cwd: repoRoot,
    encoding: "utf8",
    env: oxlintEnv,
    windowsHide: true,
  });
  const { diagnostics }: { diagnostics: Diagnostic[] } = JSON.parse(result.stdout);
  const rules = new Map(diagnostics.filter((d) => basename(d.filename) === coverage).map((d) => [d.code, d.severity]));

  it("reports the configured Solid errors and warnings and fails lint on errors", () => {
    // Other plugins also report errors in these fixtures, so an exit code alone is insufficient.
    expect(result.status).toBe(1);
    expect(Object.fromEntries(rules)).toMatchObject({
      "solid(no-destructure)": "error",
      "solid(jsx-no-duplicate-props)": "error",
      "solid(jsx-no-undef)": "error",
      "solid(no-innerhtml)": "error",
      "solid(prefer-for)": "error",
      "solid(no-react-specific-props)": "warning",
      "solid(self-closing-comp)": "warning",
    });
    expect(rules.has("solid(style-prop)")).toBe(false);
  });

  it("warns on unguarded reads but honors both eslint-disable and oxlint-disable", () => {
    const reads = diagnostics.filter((d) => d.code === "solid(reactivity)" && basename(d.filename) === coverage);
    expect(reads.map((d) => d.labels[0]!.span.line).toSorted((a, b) => a - b)).toEqual([47, 66, 87]);
  });

  it("warns when a component captures the value of an Accessor prop", () => {
    const reads = diagnostics.filter((d) => d.code === "solid(reactivity)" && basename(d.filename) === typed);
    expect(reads.map((d) => [d.severity, d.labels[0]!.span.line])).toEqual([["warning", 16]]);
  });
});
