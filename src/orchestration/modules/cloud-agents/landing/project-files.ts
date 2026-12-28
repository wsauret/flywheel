import { createHash } from "node:crypto"
import { posix } from "node:path"
import { FLYWHEEL_DIR_NAME } from "../../../../infra/platform/files/project-state-directory.js"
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

/** Files in which tools keep a login, by name. Git can list them, which says nothing about what they hold. */
const CREDENTIAL_NAMES = /^(?:\.envrc|\.mcp\.json|.+\.env|\.npmrc|\.yarnrc|\.yarnrc\.yml|\.netrc|_netrc|\.pypirc|pip\.(?:conf|ini)|\.git-credentials|\.dockercfg|\.dockerconfigjson|auth\.json|(?:.*[-_.])?(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|xml|properties|txt|conf|cfg))?|nuget\.config|settings\.xml|gradle\.properties|\.terraformrc|terraform\.rc|.+\.tfvars(?:\.json)?|\.pgpass|\.my\.cnf|\.htpasswd|\.vault-token|kubeconfig|service[-_]?account.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx))$/i
const CREDENTIAL_PATHS = /(?:^|\/)(?:\.docker\/config\.json|\.bundle\/config|\.aws\/config|\.kube\/config)$/i

/** Whether no model gets the content of the file. */
export const isPrivateFile = (path: string): boolean => isEnvironmentFile(path) || CREDENTIAL_NAMES.test(path.slice(path.lastIndexOf("/") + 1)) || CREDENTIAL_PATHS.test(path)

/** Whether a path belongs to Flywheel's state. Git itself refuses a pack with a name that leaves the directory or that
 *  a file system reads as Git metadata, and applies the same rules as here to `.git`: letter case, characters that
 *  macOS leaves out of a name, and the forms and short names of Windows. */
export function isForeign(path: string): boolean {
  return path.split(/[\\/]/).some(name => {
    const plain = name.normalize("NFKD").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().replace(/(?::.*|[. ]+)$/, "")
    return plain === FLYWHEEL_DIR_NAME || /^flywhe~\d+$/.test(plain)
  })
}

/** Names that cannot be copied to a Windows directory. */
export function isUnnameableOnWindows(path: string): boolean {
  // oxlint-disable-next-line eslint/no-control-regex -- boundary: Windows refuses the control characters by code
  return path.split("/").some(name => /[<>:"\\|?*\u0000-\u001f]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name))
}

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
