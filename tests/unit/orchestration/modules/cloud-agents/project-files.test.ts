import { describe, expect, test } from "bun:test"
import { recipeOf, RUNTIME_CHECKSUMS } from "../../../../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import type { TreeEntry } from "../../../../../src/orchestration/modules/cloud-agents/landing/git-directory.js"
import { isEnvironmentFile, setupDigests } from "../../../../../src/orchestration/modules/cloud-agents/landing/project-files.js"

const entries = (files: { readonly [path: string]: string }): Map<string, TreeEntry> => new Map(Object.entries(files).map(([path, id]) => [path, { mode: "100644", id }]))
const PROJECT = { ".agents/setup": "s1", "package.json": "p1", "packages/a/bun.lock": "l1", "requirements-dev.txt": "r1", "src/index.ts": "i1" }

describe("what decides whether the setup script runs again", () => {
  test.each<[string, { readonly [path: string]: string }, ("setupScript" | "dependencyFiles")[]]>([
    ["the script", { ".agents/setup": "s2" }, ["setupScript"]],
    ["a manifest", { "package.json": "p2" }, ["dependencyFiles"]],
    ["a lock file in a folder", { "packages/a/bun.lock": "l2" }, ["dependencyFiles"]],
    ["a file of requirements", { "requirements-dev.txt": "r2" }, ["dependencyFiles"]],
    ["another source file", { "src/index.ts": "i2", "src/new.ts": "n" }, []],
  ])("%s", (_name, change, changed) => {
    const [before, after] = [setupDigests(entries(PROJECT)), setupDigests(entries({ ...PROJECT, ...change }))]
    expect((["setupScript", "dependencyFiles"] as const).filter((name) => before[name] !== after[name])).toEqual(changed)
  })
})

test("environment files are known by their name in any folder", () => {
  expect([".env", "app/.env.local", "a\\.ENV", ".env.example"].map(isEnvironmentFile)).toEqual([true, true, true, true])
  expect([".envrc", "env", "src/environment.ts", "a.env"].map(isEnvironmentFile)).toEqual([false, false, false, false])
})

test("the image recipe distinguishes tool hosts and rejects a different Bun runtime", () => {
  expect(RUNTIME_CHECKSUMS.get(Bun.version)).toMatch(/^[0-9a-f]{64}$/)
  const bundle = { runtime: Bun.version, digest: "0123456789abcdef" }
  expect(recipeOf(bundle)).not.toBe(recipeOf({ ...bundle, digest: "fedcba9876543210" }))
  expect(() => recipeOf({ ...bundle, runtime: "unknown" })).toThrow(/Bun unknown.*cloud base/)
})