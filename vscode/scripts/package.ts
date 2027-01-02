/**
 * Packages this extension as one universal VSIX.
 *
 * The package carries no runtime. On a machine with no Flywheel the extension
 * installs the current release through the platform's bootstrap installer
 * (ARCH-DISTRIBUTION-032), so the one file serves every operating system, every CPU, and
 * every remote host.
 *
 * The root `package.json` states the one version of Flywheel and the
 * extension. vsce stamps it into the package and leaves the version in this
 * directory's `package.json` alone.
 *
 * Usage:
 *   bun run scripts/package.ts [--out <file>]   # default: flywheel-<version>.vsix
 */

import { rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { stageLegalPayload, LEGAL_PAYLOAD_FILES } from "../../scripts/legal-payload.js"
import { version } from "../../package.json"

const ROOT = resolve(import.meta.dir, "..")
const FLYWHEEL = resolve(ROOT, "..")

function runIn(cmd: string[]): void {
  const result = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "inherit", stderr: "inherit", windowsHide: true })
  if (result.exitCode !== 0) throw new Error(`\`${cmd.join(" ")}\` failed`)
}

/** Writes the package to `out` and returns its path. */
export async function packageExtension(out = join(ROOT, `flywheel-${version}.vsix`)): Promise<string> {
  await stageLegalPayload(FLYWHEEL, ROOT)
  try {
    runIn(["bun", "run", "scripts/build.ts", "--production"])
    runIn(["bunx", "@vscode/vsce", "package", version, "--no-git-tag-version", "--no-update-package-json", "--no-dependencies", "--out", out])
  } finally {
    for (const name of LEGAL_PAYLOAD_FILES) rmSync(join(ROOT, name), { force: true })
  }
  return out
}

if (import.meta.main) {
  const [flag, out, ...extra] = process.argv.slice(2)
  if ((flag !== undefined && (flag !== "--out" || out === undefined)) || extra.length > 0) throw new Error("state only --out <file>")
  await packageExtension(out === undefined ? undefined : resolve(out))
}
