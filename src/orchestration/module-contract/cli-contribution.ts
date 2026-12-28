import type { Redacted } from "effect"
import type { OwnedCommandRunner } from "../../infra/owned-command.js"
import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { LauncherContext } from "../../infra/process-supervisor.js"
import type { PersistentProcessManager } from "../../infra/supervision/persistent/persistent-process-manager.js"
import type { AccountModuleAnswerHandler, AccountModuleRequest } from "../../protocol/runtime/account-attach.js"

/** The process-lifetime resources a command that composes a runtime needs.
 *  Utility verbs ignore them; only a run mode reaches this far. */
export interface CommandProcessResources {
  readonly persistentProcessManager: PersistentProcessManager
  readonly allowPersistentProcesses: boolean
}

/** The paired machine and this computer's browser, after the person agreed to send their settings.
 *  Only stdin can carry secrets. The caller ends every command, also when the browser cannot return.
 *  A refused SSH question rejects `exited` and stops setup. */
export interface MachineSetupHost {
  readonly start: (
    command: string,
    terminal: { readonly output: (line: string) => void; readonly say: (line: string) => void },
    stdin?: Redacted.Redacted<Uint8Array> | AsyncIterable<Redacted.Redacted<Uint8Array>>,
  ) => Promise<{ readonly exited: Promise<number | null>; end(): Promise<void> }>
  readonly shellQuoted: (word: string) => string
  /** Present only with a terminal. Cancel a pending question on browser return. */
  readonly prompt?: CliCommandContext["prompt"]
  readonly openUrl: (url: string) => Promise<boolean>
  readonly print: (line: string) => void
  readonly error: (line: string) => void
}

/** Sends the module's own settings and reports each result on this computer. */
export type MachineSetupContribution = (directories: StartupDirectories, host: MachineSetupHost) => Promise<void>

/** The local CLI verified this destination and the person confirmed it before SSH opened. */
export interface MachineProject {
  readonly root: string
  readonly instance: string
  readonly account: string
  readonly region: string
  readonly profile: string
}

type MachineEnrollment = (host: MachineSetupHost, project: MachineProject, run: OwnedCommandRunner) => Promise<void>

/** What one `flywheel <noun> <verb>` runs against: the directory authorities
 *  the composition root selected (ARCH-DIRECTORIES-003), the launcher generation it owns,
 *  its process resources, and the lane's account service. */
export interface CliCommandContext {
  readonly directories: StartupDirectories
  readonly launcher: LauncherContext
  readonly resources: CommandProcessResources
  /** The modules that the project's selection turns on for this invocation. */
  readonly enabledModuleIds: readonly string[]
  /** Settings senders of the enabled CLI nouns. */
  readonly machineSetups?: readonly MachineSetupContribution[]
  /** Installed modules enroll a managed project through its guarded SSH connection. */
  readonly machineEnrollments?: readonly MachineEnrollment[]
  /** Regional charges to show before the person accepts a managed project. */
  readonly machineEstimates?: readonly ((region: string) => Promise<string>)[]
  /** Sends `request` to the noun's module service in the lane's one account
   *  service, which holds the module's account state live, and calls
   *  `onAnswer` with each answer until the service ends the request. It
   *  finds the service as a terminal does: it starts one when none runs, and
   *  replaces a superseded one. The attach opens no project. The request
   *  ends at the service when this process exits. Rejects with the reason
   *  when no service can serve it. */
  readonly accountRequest: (request: AccountModuleRequest, onAnswer: AccountModuleAnswerHandler) => Promise<void>
  /** Asks one question on this process's terminal and resolves with the
   *  trimmed answer, or with `trim: false` the answer as typed, as a
   *  passphrase is. A `secret` answer is never echoed, and a secret that is
   *  not a key passes `keyHint: false`, so no part of it is shown. A
   *  question that also takes a login token passes the token's start as
   *  `tokenPrefix`: an answer that holds it is never shown, and all rows of
   *  its paste are the answer. `signal`
   *  ends the question when another source answered it first. Rejects when
   *  input ends, the person presses Ctrl+C, or `signal` aborts. */
  readonly prompt: (question: string, options?: { readonly secret?: boolean; readonly keyHint?: false; readonly trim?: false; readonly signal?: AbortSignal; readonly tokenPrefix?: string }) => Promise<string>
  /** The exit status of a command that a rejection of `prompt` ended, when
   *  the person caused it: 130 for Ctrl+C, and 1 when input ended. Undefined
   *  for every other error, an aborted `signal` included. */
  readonly cancelledPromptStatus: (cause: unknown) => number | undefined
}

/** One verb as the root help and the generated CLI reference list it. */
export interface CliVerbSummary {
  /** The verb's syntax after `flywheel <noun>`. */
  readonly syntax: string
  readonly description: string
}

export interface CliVerb extends CliVerbSummary {
  /** Allow setup while the module is off, or admit only a declared read-only
   *  form of this verb. The predicate receives the arguments after the verb. */
  readonly runsWhileOff?: true | ((args: readonly string[]) => boolean)
  /** The verb prints help of its own for `--help` and `-h`, such as a usage
   *  that names its options, or a help flag that belongs to a command it
   *  passes its arguments to. Dispatch then runs it for a help flag, while
   *  the module is on or the verb runs while off. For every other verb,
   *  dispatch prints the noun's usage and does not run the verb. */
  readonly answersHelp?: true
  /** The verb reads or changes the project's stored data itself, in the data
   *  folder that its directories name, and never through the account service.
   *  So it also works on a folder that the person names with
   *  `--project-data`, such as exported evidence (PI-AGENT-210). */
  readonly readsProjectData?: true
  /** Invocations of the verb that the root help and the generated CLI
   *  reference list as rows of their own, after the verb's row, such as a
   *  sub-verb with flags of its own. */
  readonly forms?: readonly CliVerbSummary[]
  readonly run: (args: readonly string[], context: CliCommandContext) => void | Promise<void>
}

/** One `flywheel <noun>` a module contributes; the contribution id is the
 *  noun. Composition rejects two modules that claim one noun. */
export interface CliNounContribution {
  readonly machineSetup?: MachineSetupContribution
  readonly machineEnrollment?: MachineEnrollment
  readonly machineEstimate?: (region: string) => Promise<string>
  /** The noun's usage: help prints it to stdout, also the help of a verb that does not answer help itself, and a
   *  missing or unknown verb prints it to stderr. */
  readonly usage: string
  /** Flags without a value that every verb accepts, which a person can also give before the verb. Dispatch hands
   *  them to the verb with its other arguments. */
  readonly leadingOptions?: readonly string[]
  readonly verbs: { readonly [verb: string]: CliVerb }
}
