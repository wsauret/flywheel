import { join, posix, relative, resolve, sep } from "node:path"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { usageError } from "../../../../infra/diagnostics/usage-error.js"
import { projectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { foldersAt } from "../../../../infra/projects/project-place.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { parseRepository } from "../../../../protocol/git/repository-reference.js"
import { canCreateProject, machineStatus, projectPlacements, type RemoteRuntimeSummary } from "../../../../protocol/modules/remote/machine-picker.js"
import { isMachinePlacement } from "../../../../protocol/modules/remote/project-creation.js"
import type { RemoteSelection } from "../../../../protocol/modules/remote/relay-device.js"
import type { AuthProfileDescriptor } from "../../../../infra/providers/auth/store/auth-profile-store.js"
import { selectedAuthProfile } from "../../../auth/auth-profile-manager.js"
import type { KnownProject } from "../../../app-service/account/known/known-projects.js"
import type { CliCommandContext, MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { releaseFit, type ReleaseSide } from "../../../module-contract/terminal-remote.js"
import { confirm } from "../terminal/confirm.js"
import { shellQuoted, type SshCommand } from "../terminal/ssh-run.js"
import { createProjectFrom, pairedMachineAwake } from "../terminal/terminal-remote.js"
import type { MachineAccount, SentAccountProfile } from "./account/machine-account.js"
import type { AdoptedProfile } from "./account/settings-adoption.js"
import { buildClone, buildItems, cloneLocation, clonePlan, exportDirectory, planLines, type ClonePlan, type ProjectProfiles } from "./clone/machine-clone.js"
import { readExport, removeExport, type SealedExport } from "./clone/machine-export.js"
import { accountFiles, awsSignInFile, environmentFiles, flywheelFiles, machinePath, repositoryPrivateFiles, type SetupItem } from "./machine-files.js"
import { signInToGitHub } from "./machine-github-sign-in.js"
import { askForSsh, machineInstaller, pairMachine, SSH_EXAMPLE, type PairingSteps, type SetupClient } from "./machine-pairing.js"
import { localClone, machineProject, projectRepository, requestedRepositoryName } from "./machine-repository.js"
import { installRepositoryTools, repositoryToolsCommand } from "./machine-repository-tools.js"
import { DATA_APART_REFUSED, sendExport, takesDataApart, type TransferResult } from "./clone/machine-transfer.js"
import { projectToSendThrough } from "./profile-send.js"
import { confirmAccount, machineOptions, type AwsDestination, type ManagedMachine, type ManagedMachineFactory } from "./aws/managed-machine.js"
import { MACHINE_SETUP_USAGE } from "./usage.js"

export interface MachineSetupDependencies<Client extends SetupClient> extends PairingSteps, Pick<CliCommandContext, "directories" | "machineSetups" | "machineEstimates" | "machineEnrollments"> {
  readonly aws?: ManagedMachineFactory
  /** Runs Git on this computer. */
  readonly runCommand: OwnedCommandRunner
  /** Redraws the upload's one line in place. Absent without a terminal. */
  readonly status?: (text: string) => void
  /** The exit status for a rejection of `prompt` that the person caused, as
   *  `CliCommandContext.cancelledPromptStatus` answers it. */
  readonly cancelledPromptStatus: CliCommandContext["cancelledPromptStatus"]
  readonly openClient: () => Promise<Client>
  /** Opens a page in this computer's browser, and resolves whether the browser took it. */
  readonly openUrl: (url: string) => Promise<boolean>
  /** The auth profile that a project here uses, and all of this computer's. */
  readonly profiles: (projectRoot: string) => ProjectProfiles
  /** This computer's projects, the last used one first. */
  readonly projects: () => readonly KnownProject[]
  /** This computer's settings that a machine can take, with those of the
   *  profile. A provider's address in them can hold a key. */
  readonly settings: (profileId: string | undefined) => Parameters<MachineAccount["adoptSettings"]>[0]
  /** Reaches the machine's account over SSH, which needs no project there. */
  readonly openAccount: (host: MachineSetupHost) => Promise<MachineAccount>
  /** Sends one auth profile, named by its id here and there, to the account
   *  that `runtime` reaches, and makes it the default there. Answers whether
   *  all of it arrived. */
  readonly sendProfile: (runtime: MachineAccount["runtime"], profile: AdoptedProfile, machine: string) => Promise<boolean>
  /** Sends one auth profile through a project over the relay, for a machine
   *  that no SSH command reached, and ends `client`. */
  readonly sendProfileThrough: (client: Client, selection: RemoteSelection, profileId: string) => Promise<number>
  /** Runs `work`, and runs `cleanUp` first when a signal ends this process. */
  readonly cleaningUp: <T>(cleanUp: () => void, work: () => Promise<T>) => Promise<T>
  /** Opens the project `handoff` names in this terminal, as `flywheel
   *  --remote` does, and answers its exit status once the person leaves it. */
  readonly open: (handoff: string) => Promise<number>
}

const REPOSITORY_EXAMPLE = "octocat/Spoon-Knife"
const REPOSITORY_PROMPT = `GitHub repository to clone on the machine, for example ${REPOSITORY_EXAMPLE} (Enter: skip) `
const OPEN_LATER = "To open it later, run `flywheel --remote`."

/** What every step but the relay's own profile send reads. */
type SetupSteps = Omit<MachineSetupDependencies<SetupClient>, "openClient" | "sendProfileThrough">

/** What the command line answers before setup asks. */
interface SetupRequest {
  readonly aws?: AwsDestination
  readonly sendAwsProfile: boolean
  /** The person's SSH command: every word from `ssh` on. */
  readonly ssh?: SshCommand
  /** The local project to clone, by folder or name. */
  readonly clone?: string
  readonly fresh: boolean
  readonly repository?: string
  readonly profile?: string
  readonly copyEnv: boolean
  readonly open: boolean
}

/** The machine that every step after the pairing works on. */
interface Machine {
  readonly runtimeId: string
  readonly label: string
}

/** What a clone or a fresh start left on the machine. */
interface Prepared {
  readonly root?: string
  readonly project?: { readonly name: string; readonly selection: RemoteSelection }
  /** Whether each requested part arrived. */
  readonly complete: boolean
  /** The machine's service restarted, so what a connection from before that
   *  shows of the machine can be about the old service. */
  readonly restarted?: boolean
}

/** `flywheel remote machines setup [--clone <project> | --fresh]
 *  [--repository <r>] [--copy-env] [--profile <p>] [--no-open] [ssh ...]`, on
 *  the person's own computer (PI-REMOTE-037). It pairs this computer with
 *  another machine, over the person's own SSH command when they use one, and
 *  there installs or updates Flywheel to this computer's release; without
 *  SSH, from the link the machine shows. One question then decides the rest:
 *  clone this computer's environment (PI-REMOTE-047), or start fresh
 *  (PI-REMOTE-051). A clone shows all that it sends and asks once more, and
 *  no yes or no question follows. At the end the project opens. With no
 *  terminal, setup asks nothing, flags decide, and nothing opens
 *  (PI-REMOTE-040). `--help` or `-h` before the SSH command prints the setup
 *  help. Answers the exit status: 0 when setup reached its end, printed its
 *  help, or was told not to start, or the status of the opened project's
 *  terminal; 1 when a step stopped setup or a part did not arrive; 2 for a
 *  usage error; and the prompt's status when the person ended a question,
 *  130 for Ctrl+C. */
export async function runMachineSetup<Client extends SetupClient>(args: readonly string[], dependencies: MachineSetupDependencies<Client>): Promise<number> {
  let deps = dependencies
  const request = parseSetupArguments(args)
  if (request === "help") {
    deps.print(MACHINE_SETUP_USAGE)
    return 0
  }
  if (request === undefined) {
    deps.error(usageError(`Setup takes --clone <project> or --fresh, --repository <owner/repo or git address>, --copy-env, --profile <profile name or id>, and --no-open, and then the SSH command you use to connect to the machine, for example ${SSH_EXAMPLE}.`, "flywheel remote machines setup"))
    return 2
  }
  let managed: ManagedSetup | undefined
  let client: Client | undefined
  try {
    const named = request.profile === undefined ? undefined : requestedProfile(request.profile, deps.profiles(deps.directories.projectRoot).availableProfiles)
    const wanted = request.clone === undefined ? undefined : requestedProject(request.clone, deps.projects())
    if (request.aws) {
      managed = await prepareManaged(request, request.aws, wanted, named, deps)
      if (!managed) return 0
      // A power change can begin between two SSH sessions of one setup.
      const { guard } = managed.connection
      const { runSsh } = deps
      deps = { ...deps, runSsh: (command, terminal) => {
        const words = [...command.words.slice(0, -1), guard(command.words.at(-1) ?? "")]
        return runSsh({ ...command, words }, terminal)
      } }
    }
    client = await deps.openClient()
    const paired = await pairMachine(client, managed?.connection.ssh ?? request.ssh, deps, !!managed)
    const runtime = await awakeMachine(client, paired.runtimeId)
    const refusal = releaseRefusal(runtime, deps.release)
    if (refusal !== undefined) throw new Error(refusal)
    const host = paired.ssh && setupHost(paired.ssh, deps)
    const source = managed ? managed.clone?.plan.project : await chooseStart(request, wanted, !!host, deps)
    let prepared: Prepared | undefined
    if (source !== undefined && host && paired.ssh) {
      // An upload can outlast the relay connection, and nothing uses it.
      client.close()
      client = undefined
      prepared = await cloneEnvironment(source, runtime, host, paired.ssh, request, named, deps, managed?.clone)
      if (prepared === undefined) return 0
      if (prepared.project) client = await deps.openClient()
    } else {
      prepared = await startFresh(client, runtime, host, paired.ssh, request, named, deps, managed)
      if (named && !host) {
        // The person did not choose this project, so it does not open.
        const through = prepared.project?.selection.placementId ?? projectToSendThrough(runtime, client.snapshot().selected)?.id
        if (through === undefined) throw new Error(`To send a profile to ${runtime.label} without SSH, set up a project first. Run setup again with --repository <owner/repo or git address>.`)
        const sender = client
        client = undefined
        prepared = { ...prepared, complete: await deps.sendProfileThrough(sender, { runtimeId: runtime.runtimeId, placementId: through }, named.id) === 0 }
      } else if (prepared.restarted === true) {
        client.close()
        client = undefined
        client = await deps.openClient()
      }
    }
    const { project, complete } = prepared
    if (project && client) {
      await awakeMachine(client, paired.runtimeId)
      client.select(project.selection)
    }
    client?.close()
    client = undefined
    if (managed && host) {
      if (project) deps.print(OPEN_LATER)
      if (!complete) return 1
      if (prepared.root) {
        const { account, destination: { profile, region }, connection: { instance } } = managed
        for (const enroll of deps.machineEnrollments ?? []) await enroll(host, { root: prepared.root, account, profile, region, instance }, deps.runCommand)
      }
      const { connection } = managed
      managed = undefined
      await connection.cleanup()
    }
    const status = complete ? 0 : 1
    if (project === undefined) return status
    if (!request.open || !deps.interactive) {
      if (!request.aws) deps.print(OPEN_LATER)
      return status
    }
    return await deps.open(`${project.selection.runtimeId}.${project.selection.placementId}`)
  } catch (cause) {
    const cancelled = deps.cancelledPromptStatus(cause)
    deps.error(cancelled === undefined ? errorMessage(cause) : "Setup stopped. Run `flywheel remote machines setup` again to go on from here.")
    return cancelled ?? 1
  } finally {
    client?.close()
    if (managed) {
      deps.error("The AWS machine is still available. Repeat the same setup command to retry or use `flywheel remote machines stop --aws` with the same profile and region.")
      await managed.connection.cleanup()
    }
  }
}

interface ManagedSetup {
  readonly account: string
  readonly destination: AwsDestination
  readonly connection: Awaited<ReturnType<ManagedMachine["ensure"]>>
  readonly clone?: { readonly plan: ClonePlan & { readonly sourceMarker: string }; readonly directory: string; readonly sealed: SealedExport | undefined }
  readonly repository: string
  readonly privatePaths: readonly string[]
  readonly signInFile?: SetupItem
}

/** Continue only a copy of this project for this exact machine destination.
 *  Older copies and markers identify a path alone and cannot prove ownership. */
async function prepareClone(source: KnownProject, account: Pick<MachineAccount, "home"> & Partial<Pick<MachineAccount, "exists">>, runtimeId: string, request: SetupRequest, named: AuthProfileDescriptor | undefined, deps: SetupSteps) {
  const location = cloneLocation(source, account.home, deps.directories)
  const directory = exportDirectory(deps.directories, runtimeId, JSON.stringify([location.sourceMarker, location.target]))
  const privateFiles = deps.interactive || request.copyEnv
  const previous = readExport(directory)
  const sealed = previous?.privateFiles.sent === privateFiles ? previous : undefined
  const plan = await clonePlan(source, account, { ...deps, location, continued: sealed, privateFiles, extraProfile: named?.id })
  return { plan, directory, sealed, sourceMarker: location.sourceMarker }
}

/** Plan locally: the machine may not exist, so its folder is checked after
 *  consent. A stopped upload is keyed by destination before pairing. */
async function prepareManaged(request: SetupRequest, destination: AwsDestination, wanted: KnownProject | undefined, named: AuthProfileDescriptor | undefined, deps: SetupSteps): Promise<ManagedSetup | undefined> {
  if (!deps.aws) throw new Error("Managed AWS setup is not available.")
  const source = await chooseStart(request, wanted, true, deps)
  const repository = source ? "" : request.repository ?? (deps.interactive ? await deps.prompt(REPOSITORY_PROMPT) : "")
  if (repository) parseRepository(repository)
  const machine = await deps.aws(destination)
  const { account, home, summary } = await machine.plan()
  deps.print(`AWS profile ${destination.profile}: ${summary}`)
  let clone: ManagedSetup["clone"]
  let privatePaths: readonly string[] = []
  let signInFile: SetupItem | undefined
  if (source) {
    const { plan, directory, sealed, sourceMarker } = await prepareClone(source, { home }, `aws:${account}:${destination.region}`, request, named, deps)
    for (const line of planLines(plan, "the AWS machine", sealed?.createdAt)) deps.print(line)
    deps.print("An existing project stays unchanged. Setup reuses its registered folder. Running sessions in a new copy wait for you to resume them.")
    clone = { plan: { ...plan, sourceMarker }, directory, sealed }
  } else {
    deps.print(repository ? `Clone or reuse ${repository} on the machine and install its tools.` : "Set up the machine without a repository.")
    deps.print(named ? `Send Flywheel profile ${named.displayName}, settings, tool servers, instructions, memory, skills and AWS configuration.` : "No local account or project is copied.")
    if (repository && !named && request.sendAwsProfile) {
      signInFile = awsSignInFile(deps.directories, home, destination.profile)
      if (signInFile) deps.print(`Send the SSO configuration of AWS profile ${destination.profile} unless the machine has an AWS config already.`)
    }
    if (request.copyEnv) {
      const name = requestedRepositoryName(repository)
      const root = name && await localClone(deps.directories, { home, root: home, repository: name }, deps.runCommand)
      if (!root) throw new Error("For --copy-env, specify --repository and run setup from the matching clone.")
      const files = await environmentFiles(deps.directories, root, { home, root: home }, await repositoryPrivateFiles(root, deps.runCommand))
      privatePaths = files.map((file) => file.source)
      for (const path of privatePaths) deps.print(`  Private file: ${path}`)
    }
  }
  deps.print("This computer registers the machine. AWS credentials stay here. Stop the machine to end compute charges. Disk charges continue.")
  if (source || repository) {
    deps.print("Cloud agents for this project: create a machine identity and build resources, upload project files and Git history to AWS and build a private image. A model can edit the setup script using your plan or API key. Workers receive identified project credentials. Builds and workers cost extra.")
    for (const estimate of deps.machineEstimates ?? []) deps.print(await estimate(destination.region))
  }
  if (!await confirmAccount(account, destination, deps.print, deps.interactive ? deps.prompt : undefined)) return
  deps.print("Preparing the AWS host and waiting for Systems Manager. This can take several minutes.")
  return { account, destination, connection: await machine.ensure(machineInstaller(deps) !== undefined), ...(clone ? { clone } : {}), ...(signInFile ? { signInFile } : {}), repository, privatePaths }
}

function requestedProfile(name: string, profiles: readonly AuthProfileDescriptor[]): AuthProfileDescriptor {
  const profile = selectedAuthProfile(profiles, name)
  if (profile === undefined) throw new Error(`This computer has no auth profile named ${name}.${profiles.length === 0 ? "" : ` Its profiles are ${profiles.map(({ displayName }) => displayName).join(", ")}.`}`)
  return profile
}

/** The local project that `--clone` names. Two projects can have one name. */
function requestedProject(name: string, projects: readonly KnownProject[]): KnownProject {
  const folder = projects.find(({ root }) => root === resolve(name))
  const labelled = projects.filter(({ label }) => label.toLowerCase() === name.toLowerCase())
  const found = folder ?? (labelled.length === 1 ? labelled[0] : undefined)
  if (found === undefined) throw new Error(`${labelled.length > 1 ? `Several projects here are named ${name}, so name one by its folder.` : `This computer has no Flywheel project ${name}.`} Its projects are ${projects.map(({ root }) => root).join(", ") || "none"}.`)
  return found
}

/** The local project to clone, or nothing for a fresh start. A flag answers,
 *  and with no terminal setup starts fresh, which sends nothing by itself. */
async function chooseStart(request: SetupRequest, wanted: KnownProject | undefined, host: boolean, deps: SetupSteps): Promise<KnownProject | undefined> {
  if (wanted) {
    if (!host) throw new Error(`A clone needs the SSH command you use to connect to the machine, for example ${SSH_EXAMPLE}.`)
    return wanted
  }
  if (request.fresh || request.repository !== undefined || !deps.interactive) return undefined
  if (!host) {
    deps.print("A clone of your local environment needs SSH, so setup starts fresh.")
    return undefined
  }
  const projects = deps.projects()
  if (projects.length === 0) {
    deps.print("This computer has no Flywheel project to clone, so setup starts fresh.")
    return undefined
  }
  for (;;) {
    const answer = (await deps.prompt("Clone your local environment to the machine, or start fresh? (Enter: clone, f: fresh) ")).toLowerCase()
    if (answer === "f" || answer === "fresh") return undefined
    if (answer === "" || answer === "c" || answer === "clone") return await chooseLocalProject(projects, deps)
  }
}

async function chooseLocalProject(projects: readonly KnownProject[], deps: SetupSteps): Promise<KnownProject> {
  const { executionCwd } = deps.directories
  // The deepest project that holds the current folder is the one it is in.
  const here = projects.filter(({ root }) => executionCwd === root || executionCwd.startsWith(root + sep)).toSorted((left, right) => right.root.length - left.root.length)[0]
  const first = here ?? projects[0]
  if (first === undefined) throw new Error("This computer has no Flywheel project to clone.")
  const listed = [first, ...projects.filter((project) => project !== first)]
  for (const [index, { label, root }] of listed.entries()) {
    const twin = listed.some((other) => other.root !== root && other.label === label)
    deps.print(`  ${index + 1}. ${label}${twin ? ` (${root})` : ""}${root === here?.root ? " (you are here)" : ""}`)
  }
  for (;;) {
    const answer = await deps.prompt(`Project to clone (Enter: ${first.label}) `)
    if (answer === "") return first
    const chosen = /^\d+$/.test(answer) ? listed[Number(answer) - 1] : listed.filter(({ label }) => label.toLowerCase() === answer.toLowerCase()).at(0)
    if (chosen) return chosen
    deps.print(`Type a number from 1 to ${listed.length}.`)
  }
}

/** Clones `source` and the account around it to the machine. Answers nothing
 *  when the person did not start it. */
async function cloneEnvironment(source: KnownProject, machine: RemoteRuntimeSummary, host: MachineSetupHost, ssh: SshCommand, request: SetupRequest, named: AuthProfileDescriptor | undefined, deps: SetupSteps, approved?: ManagedSetup["clone"]): Promise<Prepared | undefined> {
  let directory: string
  let plan: ClonePlan
  let existing: string | undefined
  let sealed = approved?.sealed
  let complete = true
  const account = await deps.openAccount(host)
  try {
    if (approved) {
      directory = approved.directory
      plan = approved.plan
      if (account.home !== plan.target.home) throw new Error("The machine's home differs from the transfer plan. Nothing was sent.")
      const [occupied, matches] = await account.exists([plan.target.root, machinePath(projectStateDir(plan.target.project), approved.plan.sourceMarker)])
      if (occupied) {
        let verified = matches
        for (const placement of projectPlacements(machine)) {
          const { root, repository, stateDir } = await machineProject(host, placement.id)
          if (root !== plan.target.project) continue
          // A first open can move the marker with the rest of the project data.
          if (!verified && stateDir) [verified] = await account.exists([posix.join(stateDir, approved.plan.sourceMarker)])
          if ((await projectRepository(source.root, deps.runCommand)).repository !== repository) throw new Error(`The repository at ${root} differs from this project's repository. No account settings were sent.`)
          if (existing) throw new Error(`Several projects match ${root}. Check the machine's projects.`)
          existing = placement.id
        }
        if (!verified) throw new Error(`Cannot verify that ${plan.target.project} came from this project. No account settings were sent.`)
        if (!existing && !sealed?.units.some(unit => unit.project)) throw new Error(`No registered project matches ${plan.target.project}. Check the folder on the machine before trying again.`)
        plan = { ...plan, occupied: true }
        deps.print(`${plan.target.root} exists on the machine and stays as it is.`)
      }
    } else {
      ({ directory, sealed, plan } = await prepareClone(source, account, machine.runtimeId, request, named, deps))
    }
    if (plan.dataApart && !await takesDataApart(host)) throw new Error(DATA_APART_REFUSED)
    if (!approved) {
      for (const line of planLines(plan, machine.label, sealed?.createdAt)) deps.print(line)
      if (deps.interactive && !await confirm(deps.prompt, "Start?")) {
        deps.print("Nothing was sent.")
        return undefined
      }
    }
    plan.checkSource()
    await signIn(machine, host, ssh, deps)
    plan.checkSource()
    complete = await sendAccount(account, plan.profiles, machine, host, deps)
  } finally {
    await account.close()
  }
  sealed ??= await deps.cleaningUp(() => { removeExport(directory) }, async () => {
    deps.print("Making the copy to send...")
    return await buildClone(plan, directory, deps)
  })
  plan.checkSource()
  const sent = await sendExport(host, sealed, deps)
  for (const path of sent.kept) deps.print(`${path}: the machine keeps its own.`)
  for (const path of sealed.privateFiles.late) deps.error(`${path}: this private file was not in the list that you started with, so it was not sent.`)
  reportFailed(sent, deps)
  complete &&= sent.failed.length === 0
  const placement = sent.placement ?? existing
  if (!placement) {
    if (approved && complete) throw new Error(`Setup could not verify a matching project at ${plan.target.project}.`)
    return { complete }
  }
  if (!complete && !sent.placement) return { complete }
  await installRepositoryTools(host, plan.target.root)
  deps.print(`${source.label} is on ${machine.label}. Sessions that were working here wait there until you resume them.`)
  return { complete, root: plan.target.project, project: { name: source.label, selection: { runtimeId: machine.runtimeId, placementId: placement } } }
}

function reportFailed({ failed }: TransferResult, deps: SetupSteps): void {
  for (const path of failed) deps.error(`${path}: could not be put in its place. Check the folder and its permissions on the machine, then run setup again.`)
}

/** Gives the machine this person's Git identity and its own GitHub sign-in,
 *  which also serves GitHub addresses that name SSH. */
async function signIn(machine: Machine, host: MachineSetupHost, ssh: SshCommand, deps: SetupSteps, identity = true): Promise<void> {
  if (identity) await sendGitIdentity(host, deps)
  const result = await signInToGitHub(ssh, machine.label, { ...deps, askSsh: askForSsh(deps) })
  if (result.kind === "failed") deps.error(`${result.reason} To sign in later, run \`gh auth login\` and \`gh auth setup-git\` on the machine.`)
  else deps.print(`${machine.label} is signed in to GitHub${result.kind === "already" && result.account !== undefined ? ` as ${result.account}` : ""}.`)
}

async function sendGitIdentity(host: MachineSetupHost, deps: SetupSteps): Promise<void> {
  const commands: string[] = []
  for (const key of ["user.name", "user.email"]) {
    const value = (await deps.runCommand(["git", "config", "--global", "--get", key])).stdout.trim()
    if (value !== "") commands.push(`{ git config --global --get ${key} >/dev/null || git config --global ${key} ${shellQuoted(value)}; }`)
  }
  if (commands.length === 0) return
  const run = await host.start(commands.join(" && "), { output: () => {}, say: deps.error })
  try {
    if (await run.exited !== 0) deps.error("The machine could not take your Git name and email.")
  } finally {
    await run.end()
  }
}

/** Sends the account's settings and `profiles`, the default one last, and
 *  then the tool servers, each with its own sign-in on the machine. A
 *  profile's settings go before its accounts, which can use a provider that
 *  the settings define. */
async function sendAccount(account: MachineAccount, profiles: readonly SentAccountProfile[], machine: Machine, host: MachineSetupHost, deps: SetupSteps): Promise<boolean> {
  let complete = true
  for (const profile of profiles.length === 0 ? [undefined] : profiles) {
    const adopted = profile && { from: profile.id, to: await account.adoptProfile(profile) }
    try {
      await account.adoptSettings(deps.settings(profile?.id), adopted)
    } catch (cause) {
      deps.error(`The machine did not take the settings: ${errorMessage(cause)}`)
      complete = false
    }
    if (adopted) complete = await deps.sendProfile(account.runtime, adopted, machine.label) && complete
  }
  for (const send of deps.machineSetups ?? []) await send(deps.directories, host)
  return complete
}

/** Prepares a machine that takes nothing from this computer but what a flag
 *  names: the GitHub sign-in, a repository, and its tools. */
async function startFresh(client: SetupClient, machine: RemoteRuntimeSummary, host: MachineSetupHost | undefined, ssh: SshCommand | undefined, request: SetupRequest, named: AuthProfileDescriptor | undefined, deps: SetupSteps, managed?: ManagedSetup): Promise<Prepared> {
  if (host && ssh) await signIn(machine, host, ssh, deps, false)
  const project = await chooseProject(client, machine, host, managed?.repository ?? request.repository, deps, !!managed)
    ?? (host && request.copyEnv ? await projectOfThisClone(machine, host, deps) : undefined)
  if (!host) {
    if (project) {
      deps.print(`To install the tools and run the repository's commands, run this in the project folder on ${machine.label}:`)
      deps.print(repositoryToolsCommand("."))
    }
    if (request.copyEnv) deps.error("Copying .env files needs SSH. Run setup again with your SSH command.")
    return { complete: true, ...(project ? { project } : {}) }
  }
  let complete = true
  const target = project && await machineProject(host, project.selection.placementId)
  const items: SetupItem[] = managed?.signInFile ? [managed.signInFile] : []
  const clone = target?.repositoryRoot === undefined ? undefined : await localClone(deps.directories, target, deps.runCommand)
  if (request.copyEnv) {
    if (clone && target?.repositoryRoot) {
      const files = await environmentFiles(deps.directories, clone, { home: target.home, root: target.repositoryRoot }, await repositoryPrivateFiles(clone, deps.runCommand))
      for (const file of files) {
        if (!managed || managed.privatePaths.includes(file.source)) items.push(file)
        else deps.error(`${file.source}: not in the transfer plan, so it was not sent.`)
      }
    } else deps.error("No matching local clone. Run setup from your clone of the same repository to copy .env files.")
  }
  if (named) {
    const account = await deps.openAccount(host)
    try {
      complete = await sendAccount(account, [{ id: named.id, displayName: named.displayName, retired: [] }], machine, host, deps)
      // The machine's project can be a folder inside the repository.
      const folders = clone && target?.repositoryRoot ? {
        here: foldersAt(deps.directories.userDataRoot, join(clone, relative(target.repositoryRoot, target.root))),
        there: target.stateDir ?? projectStateDir(target.root),
      } : undefined
      items.push(...flywheelFiles({ ...deps.directories, ...folders?.here }, account.home, folders?.there, deps.error), ...accountFiles(deps.directories, account.home))
    } finally {
      await account.close()
    }
  }
  if (items.length > 0) {
    const directory = exportDirectory(deps.directories, machine.runtimeId, "files")
    // The next run reads these files again, so no copy waits for it.
    const cleanUp = (): void => { removeExport(directory) }
    const sent = await deps.cleaningUp(cleanUp, async () => await sendExport(host, buildItems(items, directory), deps)).finally(cleanUp)
    reportFailed(sent, deps)
    complete &&= sent.failed.length === 0
  }
  // A repository can need the files above when its environment first loads.
  const restarted = target?.repositoryRoot !== undefined && await installRepositoryTools(host, target.repositoryRoot)
  return { complete, restarted, ...(target ? { root: target.root } : {}), ...(project ? { project } : {}) }
}

/** The machine's project of the repository that setup runs in, which is where
 *  `--copy-env` with no repository puts the files. */
async function projectOfThisClone(machine: RemoteRuntimeSummary, host: MachineSetupHost, deps: SetupSteps): Promise<Prepared["project"]> {
  for (const placement of projectPlacements(machine)) {
    if (await localClone(deps.directories, await machineProject(host, placement.id), deps.runCommand)) return { name: placement.projectLabel, selection: { runtimeId: machine.runtimeId, placementId: placement.id } }
  }
  return undefined
}

/** The project for the named repository: over SSH the one the machine has,
 *  else a new clone, asking again with the machine's reason when it could
 *  not. With no terminal, a clone that failed stops setup. */
async function chooseProject(client: SetupClient, runtime: RemoteRuntimeSummary, host: MachineSetupHost | undefined, repository: string | undefined, deps: SetupSteps, fixed = false): Promise<Prepared["project"]> {
  const projects = projectPlacements(runtime)
  let next = repository
  for (;;) {
    const named = next ?? (deps.interactive ? await deps.prompt(REPOSITORY_PROMPT) : "")
    next = undefined
    if (named === "") return undefined
    const wanted = host && requestedRepositoryName(named)
    if (host && wanted) {
      for (const placement of projects) {
        if ((await machineProject(host, placement.id)).repository === wanted) return { name: placement.projectLabel, selection: { runtimeId: runtime.runtimeId, placementId: placement.id } }
      }
    }
    try {
      const selection = await createProjectFrom(client, runtime.runtimeId, named, deps.print)
      const created = client.snapshot().runtimes.find(({ runtimeId }) => runtimeId === runtime.runtimeId)?.placements.find(({ id }) => id === selection.placementId)
      return { name: created?.projectLabel ?? named, selection }
    } catch (cause) {
      if (fixed || !deps.interactive) throw cause
      deps.print(errorMessage(cause))
    }
  }
}

async function awakeMachine(client: SetupClient, runtimeId: string): Promise<RemoteRuntimeSummary> {
  await pairedMachineAwake(client, runtimeId)
  const runtime = client.snapshot().runtimes.find((candidate) => candidate.runtimeId === runtimeId)
  if (!runtime || machineStatus(runtime).kind !== "awake") throw new Error(`${runtime?.label ?? "The machine"} does not answer now. Make sure Flywheel runs on it, then run \`flywheel remote machines setup\` again.`)
  return runtime
}

function setupHost(ssh: SshCommand, deps: SetupSteps): MachineSetupHost {
  return {
    openUrl: deps.openUrl, print: deps.print, error: deps.error, shellQuoted,
    ...(deps.interactive ? { prompt: deps.prompt } : {}),
    // A forced pseudo-terminal would echo the private input and translate bytes.
    start: (command, terminal, stdin) => deps.runSsh({
      words: [...ssh.words, "-T", command], env: ssh.env, ...(stdin === undefined ? {} : { stdin }),
    }, { ...terminal, ask: askForSsh(deps) }),
  }
}

/** Why setup cannot go on with a machine whose release does not fit this
 *  computer's, or nothing. A machine on a later release makes this computer
 *  update first; one on an earlier release is brought up to this computer's
 *  release by the SSH route, and the later steps wait for it otherwise. */
function releaseRefusal(runtime: RemoteRuntimeSummary, release: ReleaseSide): string | undefined {
  const service = runtime.placements.find((placement) => isMachinePlacement(runtime.runtimeId, placement))
  if (service === undefined || !canCreateProject(runtime)) return `${runtime.label} runs a release of Flywheel that cannot set up a project from another computer. Update Flywheel on ${runtime.label}, then run \`flywheel remote machines setup\` again.`
  if (releaseFit(release, service).kind !== "install") return undefined
  return `${runtime.label} runs Flywheel ${service.version}, a later release than this computer's ${release.version ?? "source run"}. Run \`flywheel update\` on this computer, then run \`flywheel remote machines setup\` again.`
}

/** Reads the flags, and every word from `ssh` on as the SSH command, whose
 *  `-h` is SSH's. Answers "help" for a help flag before it, and undefined
 *  for a usage error. */
function parseSetupArguments(args: readonly string[]): SetupRequest | "help" | undefined {
  const options = machineOptions(args, "setup")
  if (!options || options === "help") return options
  const { switches, values, ssh, aws } = options
  const [clone, repository, profile] = [values.get("--clone"), values.get("--repository"), values.get("--profile")]
  const fresh = switches.has("--fresh")
  if (clone !== undefined && (fresh || repository !== undefined)) return undefined
  return {
    ...(aws ? { aws } : {}), sendAwsProfile: values.has("--aws-profile"), fresh, copyEnv: switches.has("--copy-env"), open: !switches.has("--no-open"),
    ...(ssh === undefined ? {} : { ssh }), ...(clone === undefined ? {} : { clone }), ...(repository === undefined ? {} : { repository }), ...(profile === undefined ? {} : { profile }),
  }
}
