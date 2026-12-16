import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const KNIP = fileURLToPath(new URL("../../../node_modules/.bin/knip", import.meta.url))
const KNIP_CONFIG = fileURLToPath(new URL("../../../knip.production.jsonc", import.meta.url))
const fixtures: string[] = []

function write(root: string, path: string, content: string): void {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "flywheel-knip-production-"))
  fixtures.push(root)
  write(root, "package.json", JSON.stringify({ name: "fixture", type: "module", main: "src/main.ts", workspaces: ["vscode", "webview"] }))
  write(root, "src/main.ts", "void import('./lazy.js'); import { registry } from './registry.js'; import { productionValue } from './test-only.js'; void registry; void productionValue\n")
  write(root, "src/lazy.ts", "export const lazyCommand = 'lazy'\n")
  write(root, "src/registry-entry.ts", "export const commandEntries = { run: () => 'run' }\n")
  write(root, "src/registry.ts", "import { commandEntries } from './registry-entry.js'; export const registry = { ...commandEntries }\n")
  write(root, "src/cli/composition/worker-entry.ts", "globalThis.postMessage?.('ready')\n")
  write(root, "vscode/package.json", JSON.stringify({ name: "fixture-vscode", type: "module" }))
  write(root, "vscode/src/extension.ts", "/** @externalHost */ export function activate(): void {}\n")
  write(root, "webview/package.json", JSON.stringify({ name: "fixture-webview", type: "module" }))
  write(root, "webview/editor/main.tsx", "document.body.textContent = 'ready'\n")
  write(root, "src/test-only.ts", "export const productionValue = true\n")
  return root
}

async function runKnip(root: string): Promise<{ exitCode: number; output: string }> {
  // Knip loads its config through jiti from the fixture root. The fixture has no
  // node_modules/.cache, so jiti would put its cache in <tmpdir>/jiti, which no
  // test removes. The env value is a boolean only, so the test turns the cache off.
  const process = Bun.spawn([KNIP, "--config", KNIP_CONFIG, "--no-gitignore", "--no-config-hints"], { cwd: root, env: { ...Bun.env, JITI_FS_CACHE: "false" }, stdout: "pipe", stderr: "pipe", windowsHide: true })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
  return { exitCode, output: stdout + stderr }
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("production Knip reachability", () => {
  test("reports test-only, same-file and unused entry exports in one production graph", async () => {
    const root = fixture()
    appendFileSync(join(root, "src/main.ts"), "export const deadEntryExport = true\n")
    appendFileSync(join(root, "src/test-only.ts"), "export const testOnly = true\nexport const internallyUsed = true\nvoid internallyUsed\n")
    write(root, "tests/test-only.test.ts", "import { testOnly } from '../src/test-only.js'; void testOnly\n")

    const result = await runKnip(root)
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("testOnly")
    expect(result.output).toContain("internallyUsed")
    expect(result.output).toContain("deadEntryExport")
  })

  test("keeps lazy commands, registry spreads, worker, extension, and webview roots reachable", async () => {
    const result = await runKnip(fixture())
    expect(result).toEqual({ exitCode: 0, output: "" })
  })
})
