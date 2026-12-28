import { join } from "node:path"

import { type AccountDirectories, canonicalAccountHome, environmentAccountHome } from "../../infra/platform/files/directory-authorities.js"
import { AccountHomeRefusal, type SelectedProject, selectInteractiveStartupProject, selectStartupProject, type StartupDirectoryFallback, type StartupDirectoryFallbackCandidate } from "../../infra/projects/startup-selection.js"
import { FLYWHEEL_DIR_NAME } from "../../infra/platform/files/project-state-directory.js"
import { hasHeadlessFlag } from "../headless-args.js"
import type { RootCliAction } from "../root-args.js"
import { namedProjectData } from "./named-project-data.js"

type RunCliAction = Extract<RootCliAction, { kind: "run" }>

/** A terminal launch that opens a project on another machine instead of one
 *  here: asked for with `--remote`, chosen at the project prompt, or started
 *  in the account home of a paired terminal that knows no project here. */
export interface AnotherMachine {
  readonly kind: "another-machine"
  readonly account: AccountDirectories
}

/** A session listing opens the project through the service without a
 *  prompt. Its help works from the account home too (PI-INTERACTION-069). */
function listsSessions(args: readonly string[]): boolean {
  return args[0] === "sessions" && args[1] === "list" && !args.includes("--help") && !args.includes("-h")
}

/** Whether this run is the terminal or a headless run on a project: a launch
 *  with no subcommand. */
function namesNoSubcommand(args: readonly string[]): boolean {
  const first = args[0]
  return first === undefined || first.startsWith("-")
}

function opensClient(args: readonly string[]): boolean {
  return namesNoSubcommand(args) || args[0] === "web"
}

/** Whether startup asks the person which project root to open. Only a run
 *  that opens a project on a terminal asks: an account or store command has
 *  no project to choose, and an established `.flywheel` directory is found
 *  without a question. */
export function shouldSelectStartupInteractively(
  args: readonly string[],
  stdinIsTty: boolean,
  stdoutIsTty: boolean,
): boolean {
  return opensClient(args) && !hasHeadlessFlag(args) && stdinIsTty && stdoutIsTty
}

/** Whether this run is the terminal on a project. `flywheel web` opens a
 *  project too, but in the web client, so only the terminal offers a project
 *  on another machine, and only it opens the project used last from the
 *  account home. */
function opensTerminal(args: readonly string[]): boolean {
  return namesNoSubcommand(args) && !hasHeadlessFlag(args)
}

/** What directory selection reads of this process. */
interface DirectorySelectionIo {
  /** The environment of this process, which loses what names the data of this run (`namedProjectData`). */
  readonly env: { [name: string]: string | undefined }
  readonly cwd: string
  /** Whether this run asks the person (`shouldSelectStartupInteractively`). */
  readonly interactive: boolean
  readonly choose: (candidates: readonly StartupDirectoryFallbackCandidate[], options: { readonly pairedMachines: number }) => Promise<StartupDirectoryFallback | "another-machine">
  /** How many machines this account's terminal is paired with. */
  readonly pairedMachines: (userDataRoot: string) => Promise<number>
  /** The root of the known project used last on this machine, which is never
   *  the account home. */
  readonly lastUsedProject: (account: AccountDirectories) => Promise<string | undefined>
  /** Moves this process into the directory. */
  readonly enterDirectory: (directory: string) => void
}

/** Selects the run's project, or one on another machine: asked for
 *  with `--remote`, or chosen at the project prompt. A terminal in the
 *  account home, which is no project, moves to the project used last and goes
 *  on as if it had started there. With none, it opens a project on another
 *  machine if it is paired with one and can ask which, and is refused
 *  otherwise (PI-INTERACTION-069). Only a launch in the account home reads the
 *  known projects, and only one that is about to ask the person, or to refuse
 *  the account home, reads this terminal's device store (ARCH-RUNTIME-071). */
export async function selectRunProject(action: RunCliAction, io: DirectorySelectionIo): Promise<SelectedProject | AnotherMachine> {
  const opensProject = opensClient(action.args) || listsSessions(action.args)
  const namedDataDir = await namedProjectData(action, { env: io.env, cwd: io.cwd, opensProject })
  if (action.remote === true) return anotherMachine(environmentAccountHome(io.env))
  const selection = { projectRootOption: action.projectRootOption, ...(namedDataDir === undefined ? {} : { namedDataDir }), env: io.env, cwd: io.cwd, opensProject }
  const terminal = opensTerminal(action.args)
  const paired = async (): Promise<number> => terminal ? await io.pairedMachines(join(environmentAccountHome(io.env), FLYWHEEL_DIR_NAME)) : 0
  try {
    if (!io.interactive) return selectStartupProject(selection)
    const selected = await selectInteractiveStartupProject<"another-machine">(selection, async (candidates) => await io.choose(candidates, { pairedMachines: await paired() }))
    return selected === "another-machine" ? anotherMachine(environmentAccountHome(io.env)) : selected
  } catch (error) {
    if (!(error instanceof AccountHomeRefusal) || !terminal) throw error
    const account = accountDirectories(error.accountHome)
    const lastUsed = await io.lastUsedProject(account)
    if (lastUsed !== undefined) {
      // A successor build that replaces this process starts where it stands.
      io.enterDirectory(lastUsed)
      return selectStartupProject({ projectRootOption: lastUsed, env: {}, cwd: lastUsed, home: account.accountHome })
    }
    if (io.interactive && await paired() > 0) return anotherMachine(error.accountHome)
    throw error
  }
}

function accountDirectories(accountHome: string): AccountDirectories {
  return { accountHome, userDataRoot: join(accountHome, FLYWHEEL_DIR_NAME) }
}

function anotherMachine(accountHome: string): AnotherMachine {
  return { kind: "another-machine", account: accountDirectories(canonicalAccountHome(accountHome)) }
}
