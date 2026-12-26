import { createHash } from "node:crypto"
import { posix } from "node:path"
import type { TreeEntry } from "./git-directory.js"

/** The files of a project that cloud machines treat in their own way. */

/** The tracked, repeatable script that prepares the machines of a project (ARCH-RUNTIME-103). */
export const SETUP_SCRIPT = ".agents/setup"

/** The files by which the package managers and the version managers decide what an installation holds. */
const DEPENDENCY_FILES: ReadonlySet<string> = new Set([
  "package.json", "bun.lock", "bun.lockb", "bunfig.toml", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", ".npmrc", ".yarnrc.yml", "deno.json", "deno.jsonc", "deno.lock",
  "pyproject.toml", "uv.lock", "poetry.lock", "pdm.lock", "Pipfile", "Pipfile.lock", "setup.py", "setup.cfg", "environment.yml",
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml", "go.mod", "go.sum", "go.work", "go.work.sum",
  "Gemfile", "Gemfile.lock", "composer.json", "composer.lock", "mix.exs", "mix.lock", "Package.swift", "Package.resolved",
  "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.lockfile", "libs.versions.toml", "Directory.Packages.props", "packages.lock.json", "global.json",
  "mise.toml", ".mise.toml", ".tool-versions", ".nvmrc", ".node-version", ".python-version", ".ruby-version", "flake.nix", "flake.lock",
])
const DEPENDENCY_NAMES = /^requirements.*\.(?:txt|in)$|\.(?:gemspec|csproj|fsproj)$/

/** Whether a change of the file can change what the setup script installs. */
function isDependencyFile(path: string): boolean {
  const name = posix.basename(path)
  return DEPENDENCY_FILES.has(name) || DEPENDENCY_NAMES.test(name)
}

/** Whether the file can hold credentials by its name, so that it goes to a cloud machine only when the project tracks it
 *  or the person allowed it. */
export const isEnvironmentFile = (path: string): boolean => /(?:^|[\\/])\.env(?:\.[^\\/]*)?$/i.test(path)

/** What decides whether the setup script must run again. */
export interface SetupDigests {
  /** Empty for a project without a setup script. */
  readonly setupScript: string
  readonly dependencyFiles: string
}

/** Reads no file, because the entries of a state name the content of each. */
export function setupDigests(entries: ReadonlyMap<string, TreeEntry>): SetupDigests {
  const script = entries.get(SETUP_SCRIPT)
  const dependencies = createHash("sha256")
  for (const [path, { mode, id }] of entries) if (isDependencyFile(path)) dependencies.update(`${mode} ${id} ${path}\0`)
  return { setupScript: script === undefined ? "" : `${script.mode} ${script.id}`, dependencyFiles: dependencies.digest("hex") }
}
