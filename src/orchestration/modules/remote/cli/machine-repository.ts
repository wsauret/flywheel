import { Option, Schema } from "effect"
import { isAbsolute } from "node:path"

import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { serveLaneFor } from "../../../../infra/platform/cli-subprocess.js"
import { containingRepositoryRoot, type StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { foldersAt } from "../../../../infra/projects/project-place.js"
import { parseRepository } from "../../../../protocol/git/repository-reference.js"
import { listedProjects } from "../../../app-service/account/known/known-projects.js"
import type { MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { remoteIdentityFrom } from "../pairing/remote-identity.js"
import { readRemotePairingStore } from "../remote-pairing-store.js"

const Project = Schema.Struct({
  home: Schema.NonEmptyString,
  root: Schema.NonEmptyString,
  /** The data folder of the project on the machine. A release without entries
   *  leaves it out, and has it in the project's folder.
   *  Compatibility: last written by v0.1.7. */
  stateDir: Schema.optionalKey(Schema.NonEmptyString),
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

/** Identify a project's repository without exposing a Git URL or its credentials. */
export async function projectRepository(root: string, run: OwnedCommandRunner): Promise<Pick<MachineProject, "repositoryRoot" | "repository">> {
  const repositoryRoot = containingRepositoryRoot(root)
  if (!repositoryRoot) return {}
  const names = await repositories(repositoryRoot, run)
  return { repositoryRoot, repository: names.get("origin") ?? names.values().next().value ?? "" }
}

/** On the machine, resolve the relay's opaque placement id against its own
 *  list of projects. Labels are not unique and a second clone can have a numbered root.
 *  No path or Git URL needs to enter the relay protocol. */
export async function inspectMachineProject(placement: string, directories: StartupDirectories, run: OwnedCommandRunner): Promise<MachineProject> {
  const { userDataRoot, accountHome: home } = directories
  const lane = serveLaneFor(process.execPath)
  const identity = await remoteIdentityFrom(readRemotePairingStore(userDataRoot, lane))
  const root = listedProjects(userDataRoot, lane).find(({ addressName }) => identity.placementId(addressName) === placement)?.root
  if (root === undefined) throw new Error("The machine no longer offers that project.")
  const { stateDir } = foldersAt(userDataRoot, root)
  return { home, root, stateDir, ...await projectRepository(root, run) }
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
    if (project.repositoryRoot && !(project.root === project.repositoryRoot || project.root.startsWith(`${project.repositoryRoot}/`))) throw new Error("The project is outside the machine's repository.")
    return project
  } finally {
    await run.end()
  }
}

/** Only a matching remote of the Git work tree containing this invocation
 *  admits project files. A same-named checkout alone is not evidence. */
export async function localClone(directories: StartupDirectories, project: MachineProject, run: OwnedCommandRunner): Promise<string | undefined> {
  const root = containingRepositoryRoot(directories.executionCwd)
  if (!root || !project.repository) return
  const names = await repositories(root, run)
  return [...names.values()].includes(project.repository) ? root : undefined
}
