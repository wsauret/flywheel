import { constants } from "node:os"
import { join, relative } from "node:path"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { shutdownSignals, type ShutdownSignal } from "../../../../infra/process/shutdown-signals.js"
import { runForegroundSuccessor } from "../../../../infra/update/distribution/foreground-successor.js"
import { LINGER_NOTICE_PREFIX, lingerNotice } from "../../../../protocol/client/process-initiation-copy.js"
import { isUnreadableRepository } from "../../../../protocol/git/repository-reference.js"
import { bootstrapInstallerUrl, updateRepository } from "../../../../protocol/installation.js"
import { canCreateProject, machineStatus, projectPlacements, type MachinePicker, type RemoteRuntimeSummary } from "../../../../protocol/modules/remote/machine-picker.js"
import { isMachinePlacement } from "../../../../protocol/modules/remote/project-creation.js"
import type { RemoteSelection } from "../../../../protocol/modules/remote/relay-device.js"
import { pairingRuntimeId, parsePairingCodeUrl, type Placement } from "../../../../protocol/modules/remote/relay-protocol.js"
import { runtimeCommand } from "../../../app-service/runtime-executable.js"
import type { CliCommandContext, MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { releaseFit, REMOTE_HANDOFF_ENV, type ReleaseSide } from "../../../module-contract/terminal-remote.js"
import { runSsh, shellQuoted, type SshCommand, type SshRun, type SshRunner, type SshTerminal } from "../terminal/ssh-run.js"
import { openTerminalRelayClient } from "../terminal/terminal-device-store.js"
import { createProjectFrom, pairedMachineAwake, presenceSettled } from "../terminal/terminal-remote.js"
import { clonesFromGitHub, signInToGitHub } from "./machine-github-sign-in.js"
import { flywheelFiles, receiveSetupFiles, sendSetupFiles } from "./machine-files.js"
import { environmentFiles, inspectMachineProject, localClone, machineHome, machineProject, requestedRepositoryName, type MachineProject } from "./machine-repository.js"
import { installRepositoryTools, repositoryToolsCommand } from "./machine-repository-tools.js"
import { authProfiles, namedProfile, profileSendDependencies, sendNamedProfile, type NamedProfile } from "./profile-send.js"
import { MACHINE_SETUP_USAGE } from "./usage.js"

/** The relay client as setup uses it: the machine picker, which it ends. */
export type SetupClient = MachinePicker & { close(): void }

export interface MachineSetupDependencies<Client extends SetupClient> extends Pick<CliCommandContext, "directories" | "machineSetups"> {
  /** Runs Git in this computer's own clone. */
  readonly runCommand: OwnedCommandRunner
  /** Shows one line. The machine and SSH write much of what setup shows, so
   *  the terminal strips control characters from it. */
  readonly print: (line: string) => void
  readonly error: (line: string) => void
  /** Whether a person can answer questions on this terminal. Without one,
   *  setup asks nothing: a flag or the answer that Enter gives answers each
   *  question, and a question with neither stops setup. */
  readonly interactive: boolean
  /** Resolves with the trimmed answer, or with `trim: false` the answer as
   *  typed, and rejects when the person presses Ctrl+C, input ends, or
   *  `signal` aborts. */
  readonly prompt: CliCommandContext["prompt"]
  /** The exit status for a rejection of `prompt` that the person caused, as
   *  `CliCommandContext.cancelledPromptStatus` answers it. */
  readonly cancelledPromptStatus: CliCommandContext["cancelledPromptStatus"]
  /** This computer's release, which the machine gets and must not pass. */
  readonly release: ReleaseSide
  /** The repository whose public installer installs releases, or undefined
   *  for a build that names none, such as a local install or a source run. */
  readonly repository: string | undefined
  readonly openClient: () => Promise<Client>
  readonly runSsh: SshRunner
  /** Opens a page in this computer's browser, and resolves whether the browser took it. */
  readonly openUrl: (url: string) => Promise<boolean>
  /** This computer's auth profiles. */
  readonly profiles: () => Promise<readonly NamedProfile[]>
  /** Sends the auth profile `profileId` through the project `selection`
   *  names, as `flywheel remote profile send` does, ends `client`, and
   *  answers the exit status of `flywheel remote profile send`. */
  readonly sendProfile: (client: Client, selection: RemoteSelection, profileId: string) => Promise<number>
  /** Opens the project `handoff` names in this terminal, as `flywheel
   *  --remote` does, and answers its exit status once the person leaves it. */
  readonly open: (handoff: string) => Promise<number>
}

const SSH_EXAMPLE = "ssh ubuntu@203.0.113.7"
const SSH_KEY_EXAMPLE = "ssh -i ~/.ssh/key.pem ubuntu@203.0.113.7"
const REPOSITORY_EXAMPLE = "octocat/Spoon-Knife"
const OPEN_LATER = "To open it later, run `flywheel --remote`."
const LINGER_RESULT = "Lingering: "

/** Where the installer puts the command on the machine, which a command
 *  over SSH reaches with no PATH setup. */
const MACHINE_FLYWHEEL = "$HOME/.local/bin/flywheel"

/** What the steps after the relay client opens read: everything but the
 *  profile send, which alone takes the client's own type. */
type SetupSteps = Omit<MachineSetupDependencies<SetupClient>, "sendProfile">

/** What the command line answers before setup asks. */
interface SetupRequest {
  /** The person's SSH command: every word from `ssh` on. */
  readonly ssh?: SshCommand
  readonly repository?: string
  readonly profile?: string
  readonly copyEnv: boolean
  readonly open: boolean
}

/** This computer's release as the machine's installer takes it. */
interface Installer {
  readonly version: string
  readonly repository: string
}

/** The machine setup paired with, and the SSH command that reached it in this run. */
interface PairedMachine {
  readonly runtimeId: string
  readonly ssh?: SshCommand
}

/** The project setup reached on the machine. */
interface SetUpProject {
  readonly machine: string
  readonly name: string
  readonly selection: RemoteSelection
  readonly target?: MachineProject
}

/** `flywheel remote machines setup [--repository <r>] [--copy-env] [--profile <p>]
 *  [--no-open] [ssh ...]`, on the person's own computer (PI-REMOTE-037). It
 *  pairs this computer with another machine, over the person's own SSH
 *  command when they use one, and there installs or updates Flywheel to this
 *  computer's release; without SSH, from the link the machine shows. It then
 *  keeps or clones a repository, signing the machine in to GitHub over
 *  SSH when it cannot read a GitHub repository (PI-REMOTE-039), prepares the
 *  repository, offers to send a profile and settings, and opens the project. Each question has an
 *  example, Enter keeps what a step already has, and a flag answers its
 *  question without asking. With no terminal, setup asks nothing and never
 *  opens the project (PI-REMOTE-040). `--help` or `-h` before the SSH
 *  command prints the setup help. Answers the exit status: 0 when setup
 *  reached its end or printed its help, or the status of the opened
 *  project's terminal; 1 when a step failed and setup stopped, or the
 *  profile send failed; 2 for a usage error; and the prompt's status when
 *  the person ended a question, 130 for Ctrl+C. */
export async function runMachineSetup<Client extends SetupClient>(args: readonly string[], deps: MachineSetupDependencies<Client>): Promise<number> {
  const request = parseSetupArguments(args)
  if (request === "help") {
    deps.print(MACHINE_SETUP_USAGE)
    return 0
  }
  if (request === undefined) {
    deps.error(`Setup takes --repository <owner/repo or git address>, --copy-env, --profile <profile name or id>, and --no-open, and then the SSH command you use to connect to the machine, for example ${SSH_EXAMPLE}.\n\n${MACHINE_SETUP_USAGE}`)
    return 2
  }
  let named: NamedProfile | undefined
  if (request.profile !== undefined) {
    const profiles = await deps.profiles()
    named = namedProfile(profiles, request.profile)
    if (named === undefined) {
      deps.error(`This computer has no auth profile named ${request.profile}.${profiles.length === 0 ? "" : ` Its profiles are ${profiles.map(({ displayName }) => displayName).join(", ")}.`}`)
      return 1
    }
  }
  let client = await deps.openClient()
  let clientOpen = true
  let project: SetUpProject | undefined
  let sendStatus = 0
  try {
    const paired = await pairMachine(client, request, deps)
    const runtime = await awakeMachine(client, paired.runtimeId)
    const refusal = releaseRefusal(runtime, deps.release)
    if (refusal !== undefined) {
      deps.error(refusal)
      return 1
    }
    project = await chooseProject(client, runtime, paired.ssh, request.repository, deps)
    const host = paired.ssh && setupHost(paired.ssh, deps)
    const target = host && project && (project.target ?? await machineProject(host, project.selection.placementId))
    let localProject: string | undefined
    if (project && !host) {
      deps.print(`To install the tools and run the repository's commands, run this in the project folder on ${project.machine}:`)
      deps.print(repositoryToolsCommand("."))
      if (request.copyEnv) deps.error("Copying .env files needs SSH. Run setup again with your SSH command.")
    } else if (project && host && target?.repositoryRoot) {
      const install = await confirmSetup(deps, `Install the tools for ${project.name} on ${project.machine} and run its commands with mise and direnv?`, true)
      const clone = await localClone(deps.directories, target, deps.runCommand)
      if (clone) localProject = join(clone, relative(target.repositoryRoot, target.root))
      if (clone && (deps.interactive || request.copyEnv)) {
        const files = await environmentFiles(deps.directories, clone, target, deps.runCommand)
        if (files.size > 0) {
          for (const path of files.keys()) deps.print(`  ${path}`)
          if (request.copyEnv || await confirmSetup(deps, `Copy these .env files and the files they name to ${project.machine}? Existing files stay.`, false)) {
            await sendSetupFiles(host, [...files.values()].map((read) => read()))
          }
        }
      } else if (request.copyEnv) deps.error("No matching local clone. Run setup from your clone of the same repository to copy .env files.")
      // A repository can need the approved files on its first evaluation.
      if (install && await installRepositoryTools(host, target.repositoryRoot)) {
        // Presence on the old connection can still refer to the old service.
        client.close()
        clientOpen = false
        client = await deps.openClient()
        clientOpen = true
        await awakeMachine(client, paired.runtimeId)
        client.select(project.selection)
      }
    }
    const profile = named ?? (project && await chooseProfile(project.machine, deps))
    if (profile && project) {
      clientOpen = false
      sendStatus = await deps.sendProfile(client, project.selection, profile.id)
    } else if (profile) {
      deps.error(`To send a profile to ${runtime.label}, set up a project first. Run setup again with --repository <owner/repo or git address>.`)
      sendStatus = 1
    }
    if (host) {
      const servers = deps.machineSetups?.length ? "tool server settings and static keys, " : ""
      const question = `Send ${servers}skills and memory${localProject ? " (including this project's)" : ""} to ${runtime.label}? Existing items stay.`
      if (deps.interactive ? await confirmSetup(deps, question, true) : profile !== undefined) {
        const local = localProject ? { ...deps.directories, projectRoot: localProject } : deps.directories
        await sendSetupFiles(host, flywheelFiles(local, target?.home ?? await machineHome(host), localProject ? target?.root : undefined, deps.error))
        for (const send of deps.machineSetups ?? []) await send(local, host)
      }
    }
    if (clientOpen) client.close()
    clientOpen = false
    if (!project) return sendStatus
    if (!request.open || !deps.interactive || !await openNow(project, deps)) {
      deps.print(OPEN_LATER)
      return sendStatus === 0 ? 0 : 1
    }
  } catch (cause) {
    const cancelled = deps.cancelledPromptStatus(cause)
    deps.error(cancelled === undefined ? errorMessage(cause) : "Setup stopped. Run `flywheel remote machines setup` again to go on from here.")
    return cancelled ?? 1
  } finally {
    if (clientOpen) client.close()
  }
  return await deps.open(`${project.selection.runtimeId}.${project.selection.placementId}`)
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

async function confirmSetup(deps: SetupSteps, question: string, defaultYes: boolean): Promise<boolean> {
  if (!deps.interactive) return defaultYes
  for (;;) {
    const answer = (await deps.prompt(`${question} ${defaultYes ? "Press Enter for yes, or type no" : "Type yes, or press Enter for no"}: `)).toLowerCase()
    if (answer === "") return defaultYes
    if (answer === "y" || answer === "yes") return true
    if (answer === "n" || answer === "no") return false
  }
}

/** Reads the flags, and every word from `ssh` on as the SSH command, whose
 *  `-h` is SSH's. Answers "help" for a help flag before it, and undefined
 *  for a usage error. */
function parseSetupArguments(args: readonly string[]): SetupRequest | "help" | undefined {
  let repository: string | undefined
  let profile: string | undefined
  let copyEnv = false
  let open = true
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]
    if (word === "ssh") {
      const words = args.slice(index)
      if (words.length < 2) return undefined
      return { ssh: { words, env: {} }, open, copyEnv, ...(repository === undefined ? {} : { repository }), ...(profile === undefined ? {} : { profile }) }
    }
    if (word === "--help" || word === "-h") return "help"
    if (word === "--copy-env" && !copyEnv) {
      copyEnv = true
      continue
    }
    if (word === "--no-open" && open) {
      open = false
      continue
    }
    const value = args[index + 1]
    if (value === undefined || value.startsWith("--")) return undefined
    if (word === "--repository" && repository === undefined) repository = value
    else if (word === "--profile" && profile === undefined) profile = value
    else return undefined
    index += 1
  }
  return { open, copyEnv, ...(repository === undefined ? {} : { repository }), ...(profile === undefined ? {} : { profile }) }
}

async function openNow(project: SetUpProject, deps: SetupSteps): Promise<boolean> {
  for (;;) {
    const answer = (await deps.prompt(`Open ${project.name} on ${project.machine} in this terminal now? Press Enter to open it, or type no to finish: `)).toLowerCase()
    if (answer === "" || answer === "y" || answer === "yes") return true
    if (answer === "n" || answer === "no") return false
  }
}

/** Pairs with the machine, over SSH when the person uses it and otherwise
 *  from the link the machine shows. With no terminal, an SSH command that
 *  did not pair stops setup, because Enter at the link question would take
 *  another machine than the one SSH names. */
async function pairMachine(client: SetupClient, request: SetupRequest, deps: SetupSteps): Promise<PairedMachine> {
  const installer = deps.release.version === undefined || deps.repository === undefined ? undefined : { version: deps.release.version, repository: deps.repository }
  const ssh = request.ssh ?? (deps.interactive ? await askSshCommand(deps) : undefined)
  if (ssh !== undefined) {
    const runtimeId = await pairOverSsh(client, ssh, installer, deps)
    if (runtimeId !== undefined) return { runtimeId, ssh }
    if (!deps.interactive) throw new Error("Setup could not pair with the machine over SSH.")
  }
  return { runtimeId: await pairFromLink(client, installer, deps) }
}

async function askSshCommand(deps: SetupSteps): Promise<SshCommand | undefined> {
  for (;;) {
    const answer = await deps.prompt(`If you connect to the machine with SSH, type the command you use, for example ${SSH_EXAMPLE}. Press Enter if you do not use SSH: `)
    if (answer === "") return undefined
    const command = parseSshCommand(answer)
    if (typeof command !== "string") return command
    deps.print(command)
  }
}

/** Unquoted characters with which the shell would do more than run one
 *  command with its words: a pipe, a list, a redirection, a subshell, a
 *  substitution, or a second line. */
const SHELL_OPERATORS = new Set(["|", "&", ";", "<", ">", "(", ")", "`", "\n"])
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The SSH command the person typed, split into words as their shell would
 *  split it, with the `NAME=value` words before `ssh` as SSH's environment
 *  and a leading `~` as their home folder. Answers the one line to show when
 *  the shell would run the line differently from that: an operator, a `$`
 *  variable, an open quote, or a command that is not `ssh`. */
function parseSshCommand(text: string, home = process.env.HOME ?? "~"): SshCommand | string {
  const operators = `Type the SSH command alone, without |, ;, &, <, > or other shell operators, for example ${SSH_EXAMPLE}.`
  const words: { text: string; assignment: boolean }[] = []
  let word: { text: string; assignment: boolean; quoted: boolean } | undefined
  let quote: "'" | "\"" | undefined
  const chars = [...text.trim()]
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? ""
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = { ...word ?? { text: "", assignment: false, quoted: true }, text: `${word?.text ?? ""}${char}` }
      continue
    }
    if (quote === "\"") {
      if (char === "$" || char === "`") return `Write each path in full or start it with ~, without $ variables, for example ${SSH_KEY_EXAMPLE}.`
      if (char === "\"") quote = undefined
      else {
        const next = chars[index + 1]
        const escaped = char === "\\" && (next === "\"" || next === "\\")
        if (escaped) index += 1
        word = { ...word ?? { text: "", assignment: false, quoted: true }, text: `${word?.text ?? ""}${escaped ? next : char}` }
      }
      continue
    }
    if (char === " " || char === "\t") {
      if (word !== undefined) words.push({ text: word.text, assignment: word.assignment })
      word = undefined
      continue
    }
    if (char === "$") return `Write each path in full or start it with ~, without $ variables, for example ${SSH_KEY_EXAMPLE}.`
    if (SHELL_OPERATORS.has(char) || (char === "#" && word === undefined)) return operators
    if (char === "'" || char === "\"") {
      quote = char
      word = { ...word ?? { text: "", assignment: false, quoted: false }, quoted: true }
      continue
    }
    if (char === "\\") {
      const next = chars[index + 1]
      if (next === undefined || next === "\n") return operators
      index += 1
      word = { text: `${word?.text ?? ""}${next}`, assignment: word?.assignment ?? false, quoted: true }
      continue
    }
    const atStart = word === undefined
    word ??= { text: "", assignment: false, quoted: false }
    if (atStart && char === "~" && (chars[index + 1] === undefined || chars[index + 1] === "/" || chars[index + 1] === " ")) {
      word.text = home
      continue
    }
    // The shell reads `NAME=value` as a variable only while the name is unquoted.
    if (char === "=" && !word.assignment && !word.quoted && VARIABLE_NAME.test(word.text) && words.every(({ assignment }) => assignment)) word.assignment = true
    word.text = `${word.text}${char}`
  }
  if (quote !== undefined) return `Close the quote in the SSH command, for example ${SSH_KEY_EXAMPLE}.`
  if (word !== undefined) words.push({ text: word.text, assignment: word.assignment })
  const leading = words.findIndex(({ assignment }) => !assignment)
  const first = leading === -1 ? words.length : leading
  const env = Object.fromEntries(words.slice(0, first).map(({ text: assignment }) => [assignment.slice(0, assignment.indexOf("=")), assignment.slice(assignment.indexOf("=") + 1)]))
  const command = words.slice(first).map(({ text: part }) => part)
  if (command[0] !== "ssh" || command.length < 2) return `Type one command that starts with ssh, for example ${SSH_EXAMPLE}.`
  return { words: command, env }
}

/** Answers each question SSH asks on this terminal, exactly as typed. With
 *  no terminal, the question ends the SSH run and stops setup. */
function askForSsh(deps: SetupSteps): SshTerminal["ask"] {
  return async (question, secret, signal) => {
    if (!deps.interactive) throw new Error(`SSH asked "${question.trim()}", and setup has no terminal to ask it on. Run the SSH command once in a terminal to answer it, or give SSH what it asks for in its options, then run setup again.`)
    return await deps.prompt(question, { ...secret ? { secret: true, keyHint: false } as const : {}, trim: false, signal })
  }
}

/** Runs the person's SSH command with a command for the machine that
 *  installs this computer's release there when the machine needs it and
 *  opens a pairing window, and pairs from the link the window shows. Answers
 *  nothing, after it said why, when no pairing came of it. */
async function pairOverSsh(client: SetupClient, ssh: SshCommand, installer: Installer | undefined, deps: SetupSteps): Promise<string | undefined> {
  deps.print(installer === undefined ? "Connecting to the machine with SSH..." : `Connecting to the machine with SSH. It gets Flywheel ${installer.version} there if it does not have it yet.`)
  const shown = Promise.withResolvers<string>()
  let installerWarning: string | undefined
  let run: SshRun
  try {
    run = await deps.runSsh({ words: [...ssh.words, machineCommand(installer)], env: ssh.env }, {
      output: (line) => {
        const link = pairingLink(line)
        if (link !== undefined) shown.resolve(link)
      },
      say: (line) => {
        // The installer reports before setup can try passwordless sudo.
        // Show its warning only if setup has no newer answer.
        if (line.startsWith(LINGER_NOTICE_PREFIX)) installerWarning = line
        else if (line.startsWith(LINGER_RESULT)) {
          installerWarning = undefined
          deps.error(line)
        } else deps.print(line)
      },
      ask: askForSsh(deps),
    })
  } catch (cause) {
    deps.print(errorMessage(cause))
    return undefined
  }
  try {
    // A question of SSH that nobody answered rejects here and stops setup.
    const link = await Promise.race([shown.promise, run.exited.then(() => undefined)])
    if (link === undefined) {
      deps.print("The machine did not show a pairing link over SSH.")
      return undefined
    }
    try {
      return await pairWith(client, link, deps)
    } catch (cause) {
      deps.print(`Pairing failed: ${errorMessage(cause)}`)
      return undefined
    }
  } finally {
    await run.end()
    if (installerWarning !== undefined) deps.error(installerWarning)
  }
}

/** Shows what to run on the machine, and pairs from the link it shows there,
 *  or, on Enter, takes a machine this computer is already paired with. With
 *  no terminal, only the one machine this computer is paired with can be
 *  taken. */
async function pairFromLink(client: SetupClient, installer: Installer | undefined, deps: SetupSteps): Promise<string> {
  if (!deps.interactive) {
    await presenceSettled(client)
    const paired = client.snapshot().runtimes
    const [only] = paired
    if (only !== undefined && paired.length === 1) return only.runtimeId
    throw new Error(`This computer is paired with ${paired.length === 0 ? "no machine" : "several machines"}, so setup needs the SSH command you use to connect to the machine, for example flywheel remote machines setup ${SSH_EXAMPLE}.`)
  }
  if (installer === undefined) {
    deps.print("Install Flywheel on the machine, then run this command there:")
    deps.print("  flywheel remote pair")
  } else {
    deps.print("Run these two commands on the machine:")
    deps.print(`  curl -fsSL ${shellQuoted(bootstrapInstallerUrl("linux", installer.repository, installer.version))} | FLYWHEEL_VERSION=${shellQuoted(installer.version)} FLYWHEEL_REPO=${shellQuoted(installer.repository)} sh`)
    deps.print("  ~/.local/bin/flywheel remote pair")
  }
  await presenceSettled(client)
  for (;;) {
    const paired = client.snapshot().runtimes
    const keep = paired.length === 1 ? `, or press Enter to use ${paired[0]?.label}` : paired.length > 1 ? ", or press Enter to choose a machine this computer already uses" : ""
    const answer = await deps.prompt(`Paste the link that flywheel remote pair shows there (it starts with https://)${keep}: `)
    if (answer === "") {
      if (paired.length === 0) continue
      return await chooseMachine(paired, deps)
    }
    try {
      return await pairWith(client, answer, deps)
    } catch (cause) {
      deps.print(errorMessage(cause) === "not a Flywheel pairing code" ? `${answer} is not a pairing link.` : `Pairing failed: ${errorMessage(cause)}`)
    }
  }
}

async function chooseMachine(paired: readonly RemoteRuntimeSummary[], deps: SetupSteps): Promise<string> {
  const [only] = paired
  if (only !== undefined && paired.length === 1) return only.runtimeId
  for (;;) {
    for (const [index, runtime] of paired.entries()) deps.print(`  ${index + 1}. ${runtime.label}`)
    const answer = await deps.prompt(`Which machine? Type its number, for example 1: `)
    const chosen = /^\d+$/.test(answer) ? paired[Number(answer) - 1] : undefined
    if (chosen !== undefined) return chosen.runtimeId
  }
}

/** Pairs from `link`, and answers the id of the machine the pairing proved:
 *  the one that holds the private half of the link's key, whatever its name. */
async function pairWith(client: SetupClient, link: string, deps: SetupSteps): Promise<string> {
  const runtimeId = await pairingRuntimeId(parsePairingCodeUrl(link))
  await client.pair(link)
  const paired = client.snapshot().runtimes.find((runtime) => runtime.runtimeId === runtimeId)
  if (paired === undefined) throw new Error("The pairing did not add the machine to this computer.")
  deps.print(`Paired with ${paired.label}.`)
  return paired.runtimeId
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

/** Over SSH, keep a project for the named repository if the machine has one.
 *  Otherwise clone it, asking again with the machine's reason when it could not.
 *  Enter keeps the project the machine opened last for this computer, else
 *  its first open project, else its first one. When the machine could not
 *  read a GitHub repository and `ssh` reached it, setup offers to sign the
 *  machine in to GitHub and then clones again. With no terminal, a clone
 *  that failed stops setup. */
async function chooseProject(client: SetupClient, runtime: RemoteRuntimeSummary, ssh: SshCommand | undefined, repository: string | undefined, deps: SetupSteps): Promise<SetUpProject | undefined> {
  const projects = projectPlacements(runtime)
  const selected = client.snapshot().selected
  const kept = projects.find(({ id }) => selected?.runtimeId === runtime.runtimeId && selected.placementId === id) ?? projects.find(({ state }) => state === "live") ?? projects[0]
  const keep = (placement: Placement) => {
    const selection = { runtimeId: runtime.runtimeId, placementId: placement.id }
    client.select(selection)
    return { machine: runtime.label, name: placement.projectLabel, selection }
  }
  // Once the machine is signed in to GitHub, another sign-in gives it no access.
  let signedIn = false
  let next = repository
  for (;;) {
    const named = next ?? await askRepository(runtime.label, kept?.projectLabel, deps)
    next = undefined
    if (named === "") return kept && keep(kept)
    const wanted = ssh && requestedRepositoryName(named)
    if (ssh && wanted) {
      const host = setupHost(ssh, deps)
      for (const placement of projects) {
        const target = await machineProject(host, placement.id)
        if (target.repository === wanted) return { ...keep(placement), target }
      }
    }
    try {
      const selection = await createProjectFrom(client, runtime.runtimeId, named, deps.print)
      const created = client.snapshot().runtimes.find(({ runtimeId }) => runtimeId === runtime.runtimeId)?.placements.find(({ id }) => id === selection.placementId)
      return { machine: runtime.label, name: created?.projectLabel ?? named, selection }
    } catch (cause) {
      const reason = errorMessage(cause)
      if (ssh === undefined || signedIn || !isUnreadableRepository(reason) || !clonesFromGitHub(named)) {
        if (!deps.interactive) throw cause
        deps.print(reason)
        continue
      }
      deps.print(reason)
      if (!await confirmSetup(deps, `Sign ${runtime.label} in to GitHub so that it can read ${named}?`, true)) continue
      const signIn = await signInToGitHub(ssh, runtime.label, { ...deps, askSsh: askForSsh(deps) })
      if (signIn.kind === "failed") {
        if (!deps.interactive) throw new Error(signIn.reason, { cause })
        deps.print(signIn.reason)
        continue
      }
      signedIn = true
      deps.print(signIn.kind === "signed in"
        ? `${runtime.label} is signed in to GitHub.`
        : `${runtime.label} is already signed in to GitHub${signIn.account === undefined ? "" : ` as ${signIn.account}`}, and git there now uses that sign-in. If the clone fails again, that account has no access to ${named}.`)
      next = named
    }
  }
}

/** Enter keeps the existing project or skips project work on an empty machine. */
async function askRepository(machine: string, kept: string | undefined, deps: SetupSteps): Promise<string> {
  if (!deps.interactive) return ""
  const keep = kept === undefined ? ", or press Enter to skip" : `, or press Enter to keep ${kept}`
  return await deps.prompt(`Which repository should ${machine} clone? Type owner/repo or a git address, for example ${REPOSITORY_EXAMPLE}${keep}: `)
}

/** Asks which of this computer's auth profiles to send, by name or id, and
 *  answers it, or nothing when the person skips, this computer has none, or
 *  no person is at the terminal. */
async function chooseProfile(machine: string, deps: SetupSteps): Promise<NamedProfile | undefined> {
  if (!deps.interactive) return undefined
  const profiles = await deps.profiles()
  if (profiles.length === 0) return undefined
  for (;;) {
    const answer = await deps.prompt(`Which auth profile of this computer should ${machine} use? Type its name (${profiles.map(({ displayName }) => displayName).join(", ")}), or press Enter to skip: `)
    if (answer === "") return undefined
    const profile = namedProfile(profiles, answer)
    if (profile !== undefined) return profile
    deps.print(`This computer has no auth profile named ${answer}.`)
  }
}

/** The pairing link in one line of `flywheel remote pair` output, if the line is one. */
function pairingLink(line: string): string | undefined {
  const text = line.trim()
  if (!text.includes("#p=")) return undefined
  try {
    parsePairingCodeUrl(text)
    return text
  } catch {
    return undefined
  }
}

/** The command SSH runs on the machine, as one argument for the machine's
 *  login shell. With `installer`, a machine with no Flywheel, or with an
 *  earlier release than this computer's, first gets this computer's release
 *  from the public installer of that release. The installer's output goes
 *  to the error output, so the command's output is only the pairing window's. */
function machineCommand(installer: Installer | undefined): string {
  const lines = installer === undefined
    ? [
        `if [ ! -x "${MACHINE_FLYWHEEL}" ]; then echo "Flywheel is not installed on this machine, and the computer that runs setup has no release to install here." >&2; exit 1; fi`,
      ]
    : [
        `v=${shellQuoted(installer.version)}`,
        `build="$HOME/.flywheel/current/build.json"`,
        `have=""`,
        `if [ -f "$build" ]; then have=$(awk -F '"' '$2 == "version" { print $4; exit }' "$build"); fi`,
        `if [ ! -x "${MACHINE_FLYWHEEL}" ] || [ -z "$have" ] || awk -v a="$have" -v b="$v" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 < y[i] + 0); exit 1 }'; then`,
        `  echo "Installing Flywheel $v on this machine..." >&2`,
        `  installer=$(curl -fsSL ${shellQuoted(bootstrapInstallerUrl("linux", installer.repository, installer.version))})`,
        `  printf '%s\\n' "$installer" | FLYWHEEL_VERSION="$v" FLYWHEEL_REPO=${shellQuoted(installer.repository)} sh >&2`,
        "fi",
      ]
  // Pairing ends this SSH session before the machine clones the repository.
  // Neither logind nor sudo can ask for a password here.
  lines.push(
    `if command -v loginctl >/dev/null && [ "$(loginctl show-user "$USER" -p Linger 2>/dev/null)" = Linger=no ]; then`,
    `  if loginctl enable-linger --no-ask-password "$USER" 2>/dev/null || sudo -n loginctl enable-linger "$USER" 2>/dev/null; then`,
    `    printf '%s\\n' "${LINGER_RESULT}turned on for $USER. Flywheel will keep running after you log out." >&2`,
    `  else`,
    `    printf ${shellQuoted(`${LINGER_RESULT}could not turn it on. ${lingerNotice("%s")}\\n`)} "$USER" "$USER" >&2`,
    `  fi`,
    `fi`,
  )
  return `sh -c ${shellQuoted(["set -e", ...lines, `exec "${MACHINE_FLYWHEEL}" remote pair`].join("\n"))}`
}

/** The verb on this process's terminal, browser, launcher, and exit status. */
export async function runMachineSetupCommand(args: readonly string[], context: Pick<CliCommandContext, "directories" | "launcher" | "prompt" | "cancelledPromptStatus" | "machineSetups">): Promise<void> {
  const profileSend = profileSendDependencies(context)
  const runCommand = ownedCommandRunner(context.launcher.scope)
  // Private SSH endpoints of the same release. Neither is a relay request.
  if (args[0] === "--inspect-project" && args[1] && args.length === 2) {
    profileSend.print(JSON.stringify(await inspectMachineProject(args[1], context.directories, runCommand)))
    return
  }
  if (args[0] === "--receive-files" && args.length === 1) {
    await receiveSetupFiles(await Bun.stdin.bytes(), profileSend.print)
    return
  }
  const status = await runMachineSetup(args, {
    directories: context.directories,
    runCommand,
    machineSetups: context.machineSetups ?? [],
    print: profileSend.print,
    error: profileSend.error,
    interactive: profileSend.interactive,
    prompt: profileSend.prompt,
    cancelledPromptStatus: context.cancelledPromptStatus,
    release: profileSend.release,
    repository: updateRepository(),
    openClient: () => openTerminalRelayClient(context.directories.userDataRoot),
    runSsh: (command, terminal) => runInterruptibleSsh(context.launcher.scope, command, terminal),
    openUrl: profileSend.openUrl,
    profiles: () => authProfiles(context.directories),
    sendProfile: (client, selection, profileId) => sendNamedProfile(client, selection, profileId, context.directories, profileSend),
    open: (handoff) => openInTerminal(context.directories, handoff),
  })
  if (status !== 0) process.exitCode = status
}

/** SSH has no terminal of its own, so a signal that ends this process, such
 *  as Ctrl+C while SSH connects or a closed terminal, reaches only this
 *  process. From before SSH's temporary files exist until SSH ends, such a
 *  signal ends SSH, which removes them, and then exits with the signal's
 *  status, without waiting for an answer to a question SSH asked. */
async function runInterruptibleSsh(scope: LauncherScope, command: SshCommand, terminal: SshTerminal): Promise<SshRun> {
  const stopped = new AbortController()
  let stoppedBy: ShutdownSignal = "SIGINT"
  const listeners = shutdownSignals(process.platform).map((signal) => {
    const listener = (): void => {
      if (!stopped.signal.aborted) stoppedBy = signal
      stopped.abort()
    }
    process.on(signal, listener)
    return [signal, listener] as const
  })
  const release = (): void => {
    for (const [signal, listener] of listeners) process.off(signal, listener)
  }
  const exit = (): never => process.exit(128 + constants.signals[stoppedBy])
  let run: SshRun
  try {
    run = await runSsh(scope, command, terminal, stopped.signal)
  } catch (cause) {
    release()
    if (stopped.signal.aborted) exit()
    throw cause
  }
  const ended = run.exited.catch(() => {})
  void ended.finally(release)
  const stop = (): void => { void run.end().finally(exit) }
  if (stopped.signal.aborted) stop()
  else stopped.signal.addEventListener("abort", stop, { once: true })
  return run
}

/** Runs `flywheel --remote` for the project `handoff` names in this
 *  terminal's foreground, which opens it without asking. This process only
 *  waits for its exit, so the signals the terminal sends are the new
 *  terminal's. */
async function openInTerminal(directories: StartupDirectories, handoff: string): Promise<number> {
  const ignore = (): void => {}
  const signals = shutdownSignals(process.platform)
  for (const signal of signals) process.on(signal, ignore)
  try {
    return await runForegroundSuccessor([...runtimeCommand(directories), "--remote"], { ...process.env, [REMOTE_HANDOFF_ENV]: handoff })
  } finally {
    for (const signal of signals) process.off(signal, ignore)
  }
}
