import { Option, Redacted, Schema } from "effect"
import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { parseEnv } from "node:util"

import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { serveLaneFor } from "../../../../infra/platform/cli-subprocess.js"
import { accountProjectDirectories, type StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { accountAuthDir } from "../../../../infra/platform/files/paths.js"
import { readFileUnder } from "../../../../infra/platform/files/write-file-under.js"
import { parseRepository } from "../../../../protocol/git/repository-reference.js"
import { PRUNED_DIR_NAMES } from "../../../agent-runtime/tools/search/search-rules.js"
import { createAccountProjectRegistry } from "../../../app-service/account/account-project-registry.js"
import type { MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { remoteIdentityFrom } from "../pairing/remote-identity.js"
import { readRemotePairingStore } from "../remote-pairing-store.js"
import type { SetupFile } from "./machine-files.js"

const Project = Schema.Struct({
  home: Schema.NonEmptyString,
  root: Schema.NonEmptyString,
  repositoryRoot: Schema.optionalKey(Schema.NonEmptyString),
  repository: Schema.optionalKey(Schema.String),
})
export type MachineProject = typeof Project.Type
const projectFromLine = Schema.decodeUnknownOption(Schema.fromJsonString(Project))

/** The repository part of the clone URL, not its access method or credentials. */
function repositoryName(value: string): string | undefined {
  const url = URL.parse(value.replace(/^([^@/]+@[^:/]+):/, "ssh://$1/"))
  if (!url || !["https:", "ssh:"].includes(url.protocol) || !url.host || url.search || url.hash) return
  const host = url.host.toLowerCase()
  const path = url.pathname.replace(/\/$/, "").replace(/\.git$/, "")
  return host + (host === "github.com" ? path.toLowerCase() : path)
}

/** Match a setup answer, including GitHub shorthand, against a machine's Git remote.
 *  Let the clone request report invalid input as it does without SSH. */
export function requestedRepositoryName(answer: string): string | undefined {
  try {
    return repositoryName(parseRepository(answer).url)
  } catch {
    return undefined
  }
}

async function repositories(root: string, run: OwnedCommandRunner) {
  const result = await run(["git", "-C", root, "config", "--local", "--get-regexp", "^remote\\..*\\.url$"])
  const names = new Map<string, string>()
  if (result.exitCode === 0 && !result.stdoutTruncated) {
    for (const line of result.stdout.split("\n")) {
      const parts = /^remote\.(.+)\.url (.+)$/.exec(line)
      if (!parts?.[1] || !parts[2]) continue
      const name = repositoryName(parts[2])
      if (name !== undefined) names.set(parts[1], name)
    }
  }
  return names
}

/** On the machine, resolve the relay's opaque placement id against its own
 *  registry. Labels are not unique and a second clone can have a numbered root.
 *  No path or Git URL needs to enter the relay protocol. */
export async function inspectMachineProject(placement: string, directories: StartupDirectories, run: OwnedCommandRunner): Promise<MachineProject> {
  const { userDataRoot, accountHome: home } = directories
  const identity = await remoteIdentityFrom(readRemotePairingStore(userDataRoot, serveLaneFor(process.execPath)))
  const registry = createAccountProjectRegistry({ userDataRoot })
  try {
    const root = (await registry.list()).find(({ projectRoot }) => identity.placementId(projectRoot) === placement)?.projectRoot
    if (root === undefined) throw new Error("The machine no longer offers that project.")
    const { canonicalRepositoryRoot: repositoryRoot } = accountProjectDirectories(directories, root)
    if (!repositoryRoot) return { home, root }
    const names = await repositories(repositoryRoot, run)
    return { home, root, repositoryRoot, repository: names.get("origin") ?? names.values().next().value ?? "" }
  } finally {
    await registry.dispose()
  }
}

/** Read the machine's project through SSH, never by guessing from its label. */
export async function machineProject(host: MachineSetupHost, placement: string): Promise<MachineProject> {
  let project: MachineProject | undefined
  const command = `"$HOME/.local/bin/flywheel" remote machines setup --inspect-project ${host.shellQuoted(placement)}`
  const run = await host.start(command, {
    output: (line) => { project = Option.getOrUndefined(projectFromLine(line)) ?? project },
    say: host.error,
  })
  try {
    if (await run.exited !== 0 || !project || !isAbsolute(project.root) || !isAbsolute(project.home)) throw new Error("Setup could not find the project directory on the machine.")
    if (project.repositoryRoot && !(project.root === project.repositoryRoot || project.root.startsWith(project.repositoryRoot + sep))) throw new Error("The project is outside the machine's repository.")
    return project
  } finally {
    await run.end()
  }
}

/** Only an account copy without a project needs to ask for the home alone. */
export async function machineHome(host: MachineSetupHost): Promise<string> {
  let home: string | undefined
  const run = await host.start('printf \'%s\\n\' "$HOME"', {
    output: (line) => { if (isAbsolute(line)) home = line },
    say: host.error,
  })
  try {
    if (await run.exited !== 0 || !home) throw new Error("Setup could not find the account home on the machine.")
    return home
  } finally {
    await run.end()
  }
}

/** Only a matching remote of the Git work tree containing this invocation
 *  admits project files. A same-named checkout alone is not evidence. */
export async function localClone(directories: StartupDirectories, project: MachineProject, run: OwnedCommandRunner): Promise<string | undefined> {
  const root = directories.canonicalRepositoryRoot
  if (!root || !project.repository) return
  const names = await repositories(root, run)
  return [...names.values()].includes(project.repository) ? root : undefined
}

/** Discover ignored environments with Git, not a walk of the checkout. Read
 *  dotenv values as data, never as shell code. Referenced files stay unopened
 *  until the person has seen and approved their paths. */
export async function environmentFiles(directories: StartupDirectories, root: string, project: MachineProject, run: OwnedCommandRunner) {
  const paths = await run(["git", "-C", root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--",
    ":(glob)**/.env", ":(glob)**/.env.*", ...PRUNED_DIR_NAMES.map((dir) => `:(exclude,glob)**/${dir}/**`)])
  if (paths.exitCode !== 0 || paths.stdoutTruncated) throw new Error("Git could not list the ignored .env files in this clone.")
  const files = new Map<string, () => SetupFile>()
  const home = directories.accountHome
  const auth = accountAuthDir(directories.userDataRoot)
  const environments = new Map<string, string>()
  for (const path of paths.stdout.split("\0")) {
    if (path && lstatSync(join(root, path)).isFile()) environments.set(join(root, path), path)
  }
  const destination = (path: string) => join(project.repositoryRoot ?? project.root, path)
  for (const [file, path] of environments) {
    const bytes = readFileUnder(root, path, { maxBytes: Number.MAX_SAFE_INTEGER })
    if (bytes === undefined) continue
    const text = bytes.toString("utf8")
    const replacements = new Map<string, string>()
    for (const value of Object.values(parseEnv(text))) {
      if (!value || !(value.startsWith("~/") || isAbsolute(value)) || value.includes("\n")) continue
      const source = value.startsWith("~/") ? resolve(home, value.slice(2)) : resolve(value)
      if (source.startsWith(auth + sep)) continue
      // Paths can name directories or tools that only the machine will create.
      const inClone = source === root || source.startsWith(root + sep)
      const inHome = source === home || source.startsWith(home + sep)
      let regular = false
      try {
        if (lstatSync(source).isFile()) {
          if (realpathSync(source).startsWith(auth + sep)) continue
          regular = true
        }
      } catch {
        // A file-system error can quote a private value verbatim.
      }
      if (!inClone && !inHome && !regular) continue
      const target = inClone ? destination(relative(root, source)) : inHome ? join(project.home, relative(home, source)) : source
      replacements.set(value, target)
      if (!regular || environments.has(source) || files.has(source)) continue
      if (inClone) {
        if (relative(root, dirname(source)).split(sep).some((dir) => PRUNED_DIR_NAMES.includes(dir))) continue
        if ((await run(["git", "-C", root, "check-ignore", "-q", "--", source])).exitCode !== 0) continue
      }
      files.set(source, () => {
        const data = readFileUnder(dirname(source), basename(source), { maxBytes: Number.MAX_SAFE_INTEGER })
        if (data === undefined) throw new Error(`Could not read ${source}.`)
        return { path: target, data: Redacted.make(data) }
      })
    }
    const rewritten = text.replace(/^([ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*)(["']?)([^\r\n]*?)\2([ \t]*(?:#.*)?)$/gm,
      (line: string, key: string, quote: string, value: string, suffix: string) => {
        const target = replacements.get(value)
        return target === undefined ? line : `${key}${quote}${target}${quote}${suffix}`
      })
    const data = Redacted.make(Buffer.from(rewritten))
    files.set(file, () => ({ path: destination(path), data }))
  }
  return files
}
