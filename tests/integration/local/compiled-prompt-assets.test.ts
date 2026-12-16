import { afterEach, beforeEach, expect, it } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { writeAgentAssetsManifest } from "../../../scripts/build-manifest.js";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const ASSETS_SRC = join(REPO_ROOT, "src", "infra", "definitions", "agent-assets");
const source = {
  prompt: readFileSync(join(ASSETS_SRC, "system-prompt.md"), "utf-8"),
  doctrine: readFileSync(join(ASSETS_SRC, "engineering-doctrine.md"), "utf-8"),
};

let tmp: string;
let assetsDir: string;
let projectRoot: string;
let userDataRoot: string;

/** Run both production loaders against the same staged artifact and directory authorities. */
async function resolveAssets(): Promise<typeof source> {
  const probe = join(tmp, "print-assets.ts");
  writeFileSync(probe, `
    import { loadSystemPrompt, loadEngineeringDoctrine } from ${JSON.stringify(join(assetsDir, "system-prompt.ts"))};
    const roots = ${JSON.stringify({ projectRoot, userDataRoot })};
    process.stdout.write(JSON.stringify({ prompt: loadSystemPrompt(roots), doctrine: loadEngineeringDoctrine(roots) }));
  `);

  const proc = Bun.spawn(["bun", probe], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`prompt probe failed (${exitCode}): ${stderr}`);
  return JSON.parse(stdout);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "flywheel-compiled-assets-"));
  cpSync(join(REPO_ROOT, "src", "infra"), join(tmp, "src", "infra"), { recursive: true });
  mkdirSync(join(tmp, "scripts"));
  copyFileSync(join(REPO_ROOT, "scripts", "automation-pin.json"), join(tmp, "scripts", "automation-pin.json"));
  assetsDir = join(tmp, relative(REPO_ROOT, ASSETS_SRC));
  rmSync(assetsDir, { recursive: true, force: true });
  projectRoot = join(tmp, "project");
  userDataRoot = join(tmp, "home", ".flywheel");
  for (const dir of [assetsDir, projectRoot, userDataRoot]) mkdirSync(dir, { recursive: true });
  const isolatedNodeModules = join(tmp, "node_modules");
  mkdirSync(isolatedNodeModules);
  symlinkSync(join(REPO_ROOT, "node_modules", "effect"), join(isolatedNodeModules, "effect"), process.platform === "win32" ? "junction" : "dir");
  for (const file of ["loader.ts", "system-prompt.ts"]) {
    copyFileSync(join(ASSETS_SRC, file), join(assetsDir, file));
  }
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

it("resolves both compiled assets from the manifest, then user overrides, then project overrides", async () => {
  await writeAgentAssetsManifest(join(assetsDir, "manifest.ts"));
  expect(await resolveAssets()).toEqual(source);

  writeFileSync(join(userDataRoot, "system-prompt.md"), "user prompt");
  writeFileSync(join(userDataRoot, "engineering-doctrine.md"), "user doctrine");
  expect(await resolveAssets()).toEqual({ prompt: "user prompt", doctrine: "user doctrine" });

  const project = join(projectRoot, ".flywheel");
  mkdirSync(project);
  writeFileSync(join(project, "system-prompt.md"), "project prompt");
  writeFileSync(join(project, "engineering-doctrine.md"), "project doctrine");
  expect(await resolveAssets()).toEqual({ prompt: "project prompt", doctrine: "project doctrine" });
});

it("reads both source files in dev mode with an empty manifest", async () => {
  for (const file of ["manifest.ts", "system-prompt.md", "engineering-doctrine.md"]) {
    copyFileSync(join(ASSETS_SRC, file), join(assetsDir, file));
  }
  expect(await resolveAssets()).toEqual(source);
});
