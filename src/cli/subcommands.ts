// Single source of truth for the CLI's bare subcommands. The kernel nouns are
// the table below; every other noun comes from the installed module catalog
// through `installedCliNouns()`, so a module contributes `flywheel <noun>
// <verb>` the way it contributes tools and no module noun is typed here. The
// root-args guard (rootCliAction) and main() both resolve a name through
// `subcommandDispatch()`, so the guard and the router cannot disagree.
//
// Each dispatcher lazily imports its owner and invokes it with the args that
// follow the subcommand name, so an unused subcommand never pulls its module
// onto the startup path, and the catalog itself loads only for a name the
// kernel table does not know. Every dispatcher receives the directory
// authorities the composition root selected (ARCH-DIRECTORIES-003); a command that needs
// project state takes `projectRoot` from them and never resolves a project
// directory itself. It also receives the command's launcher context, so a
// subcommand that starts a process launches it into the one generation the
// composition root owns.

import { importComposing } from "./composition/module-registries.js"
import { usageError } from "../infra/diagnostics/usage-error.js"
import type { AccountDirectories, StartupDirectories } from "../infra/platform/files/directory-authorities.js"
import type { LauncherContext } from "../infra/process-supervisor.js"
import type { ProjectStateStandby } from "../orchestration/app-service/project-state/project-state-standby.js"
import type { FirstPartyModule, FirstPartyModuleComposition, InstalledCliNoun } from "../orchestration/module-contract/module-catalog.js"
import type { CliCommandContext, CliVerb, CliVerbSummary, CommandProcessResources } from "../orchestration/module-contract/cli-contribution.js"
import type { AccountModuleAnswerHandler, AccountModuleRequest } from "../protocol/runtime/account-attach.js"

export type SubcommandDispatch = (args: readonly string[], directories: StartupDirectories, launcher: LauncherContext, resources: CommandProcessResources) => void | Promise<void>

/** One verb of a kernel noun that `nounDispatch` selects. `answersHelp` means what it means on a module's `CliVerb`. */
interface KernelVerb {
  readonly answersHelp?: true
  readonly run: SubcommandDispatch
}

interface KernelVerbs {
  readonly [verb: string]: KernelVerb
}

const HELP_VERBS = new Set(["help", "--help", "-h"])
const HELP_FLAGS = new Set(["--help", "-h"])

/** Prints `usage` and answers true when `args` asks for help. A noun that does
 *  work before its command runs, such as opening a log, asks this first, so
 *  help does none of that work. */
async function printedHelp(args: readonly string[], usage: () => Promise<string>): Promise<boolean> {
  if (!args.some((arg) => HELP_FLAGS.has(arg))) return false
  console.log(await usage())
  return true
}

/** The verb of `flywheel <noun> <args>` and the arguments it receives, or what the dispatcher answers instead: help
 *  prints `usage` to stdout with exit code 0, a missing verb prints `usage` to stderr with exit code 2, and an unknown
 *  verb prints the reason and the help command to stderr with exit code 2. A help flag among the verb's arguments is help too, unless `answersHelp` says that the verb answers it
 *  itself, so asking for help never runs a verb that does not. A flag after `--` belongs to the command that the
 *  verb passes those arguments to, and is not help. The flags of `leadingOptions` can come before the verb; the verb
 *  receives them first. */
function selectVerb<V>(noun: string, args: readonly string[], verbs: { readonly [verb: string]: V }, usage: string, answersHelp: (verb: V) => boolean, leadingOptions: readonly string[] = []): { readonly verb: V; readonly args: readonly string[] } | undefined {
  const leading = args.findIndex((arg) => !leadingOptions.includes(arg))
  const verb = leading < 0 ? undefined : args[leading]
  if (verb !== undefined && HELP_VERBS.has(verb)) {
    console.log(usage)
    return undefined
  }
  const selected = verb !== undefined && Object.hasOwn(verbs, verb) ? verbs[verb] : undefined
  if (selected === undefined) {
    console.error(verb === undefined ? usage : usageError(`Unknown flywheel ${noun} ${verb.startsWith("-") ? "option" : "command"}: ${verb}`, `flywheel ${noun}`))
    process.exitCode = 2
    return undefined
  }
  const verbArgs = [...args.slice(0, leading), ...args.slice(leading + 1)]
  const terminator = verbArgs.indexOf("--")
  if (!answersHelp(selected) && verbArgs.slice(0, terminator < 0 ? verbArgs.length : terminator).some((arg) => HELP_FLAGS.has(arg))) {
    console.log(usage)
    return undefined
  }
  return { verb: selected, args: verbArgs }
}

function nounDispatch(noun: string, usage: string, verbs: KernelVerbs): SubcommandDispatch {
  return async (args, directories, launcher, resources) => {
    const selected = selectVerb(noun, args, verbs, usage, (verb) => verb.answersHelp === true)
    if (selected) await selected.verb.run(selected.args, directories, launcher, resources)
  }
}

const EVENT_VERBS: KernelVerbs = {
  evidence: {
    answersHelp: true,
    run: async (args, directories) => {
      const { runEventEvidence } = await importComposing(() => import("./events/event-evidence.js"))
      await runEventEvidence(args, directories)
    },
  },
  search: {
    answersHelp: true,
    run: async (args, directories) => {
      const { runEventSearch } = await import("./events/event-search.js")
      await runEventSearch(args, directories)
    },
  },
  maintain: {
    answersHelp: true,
    run: async (args, directories) => {
      const { runMaintain } = await import("./events/event-maintain.js")
      await runMaintain(args, directories)
    },
  },
}

const HEADLESS_VERBS: KernelVerbs = {
  "snapshot-auth": {
    answersHelp: true,
    run: async (args, directories, launcher) => {
      const { createKeyResolver, createOwnedCredentialCommandRunner } = await import("../infra/providers/auth/resolve-key.js")
      const { runHeadlessSnapshotAuth, snapshotAuthProviders } = await importComposing(() => import("./commands/headless-snapshot-auth.js"))
      await runHeadlessSnapshotAuth(args, directories, createKeyResolver(createOwnedCredentialCommandRunner(launcher.scope)), await snapshotAuthProviders(directories))
    },
  },
}

/** A kernel noun: the verbs the root help and the generated CLI reference
 *  list, in that order, and the dispatcher that runs it. */
interface KernelNoun {
  /** Every verb reads the data folder of the project itself (`CliVerb.readsProjectData`). */
  readonly readsProjectData?: true
  readonly verbs: readonly CliVerbSummary[]
  readonly dispatch: SubcommandDispatch
}

interface KernelNouns {
  readonly [noun: string]: KernelNoun
}

/** The kernel nouns, in the order the root help lists them. A capability that
 *  adopts the module contract moves its noun into its descriptor and out of
 *  this table. */
export const SUBCOMMANDS: KernelNouns = {
  auth: {
    verbs: [
      { syntax: "login", description: "Choose a model provider and sign in." },
      { syntax: "login --<provider>", description: "Sign in to one provider, such as --copilot." },
      { syntax: "login --provider <id>", description: "Sign in to a [custom_providers] entry." },
      { syntax: "status", description: "Show the sign-in status of every provider." },
      { syntax: "logout", description: "Choose a provider and remove its credentials." },
      { syntax: "logout --<provider>", description: "Remove one provider's credentials." },
      { syntax: "logout --provider <id>", description: "Remove a [custom_providers] entry's credentials." },
      { syntax: "add-server <address> [--id <id>]", description: "Add an OpenAI-compatible server, such as Ollama or a company gateway. It asks for the API key when the server wants one." },
      { syntax: "remove-server <id>", description: "Remove a server from flywheel.toml. Sign out first when it has a key." },
    ],
    dispatch: async (args, directories, launcher) => {
      const { createKeyResolver, createOwnedCredentialCommandRunner } = await import("../infra/providers/auth/resolve-key.js")
      const { openExternalUrl } = await import("../infra/substrate/output/notify/open-external-url.js")
      const { promptFromReadline } = await import("./readline-prompt.js")
      const { composeRealmModuleSnapshot } = await importComposing(() => import("../orchestration/module-contract/module-composition.js"))
      const { MODULE_IDS } = await import("../protocol/runtime/module-ids.js")
      const { AUTH_OPERATIONS, runAuth } = await importComposing(() => import("./commands/auth.js"))
      const { createCatalogSettlement } = await importComposing(() => import("../orchestration/auth/catalog-settlement.js"))
      const { createServerSetup } = await importComposing(() => import("../orchestration/app-service/auth/login/server-setup.js"))
      const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(launcher.scope))
      await runAuth([...args], directories, {
        actions: AUTH_OPERATIONS,
        composition: (moduleIds) => composeRealmModuleSnapshot({ moduleIds }),
        prompt: promptFromReadline,
        resolveKey,
        settleCatalog: createCatalogSettlement({
          userDataRoot: directories.userDataRoot,
          resolveKey,
          launcher: launcher.scope,
          moduleSelection: () => composeRealmModuleSnapshot({ moduleIds: MODULE_IDS }),
        }),
        openBrowser: (url) => openExternalUrl(launcher.scope, url),
        launcher: launcher.scope,
        log: console.log,
        // Plain text: Bun colours console.error from the state of stdout, so a
        // redirected stderr would otherwise receive escape sequences.
        error: (...values) => process.stderr.write(`${values.map(String).join(" ")}\n`),
        exit: process.exit,
        serverSetup: createServerSetup,
      })
    },
  },
  // The entry has already opened the account log for this command
  // (`prepareCliStartup`), because a service start counts itself there, and
  // `runCliCommand` closes it after it disposes the launcher.
  serve: {
    verbs: [{ syntax: "[install|uninstall]", description: "Run or manage the account service." }],
    dispatch: async (args, directories, launcher, resources) => {
      // A start pre-starts the first project's state Worker, which loads that
      // role's code while this thread loads the service's. Nothing
      // proves at this point who asked for the start: a client that finds a
      // registered service down asks its service manager, exactly as the
      // manager starts it at login, so every start pre-starts it.
      const { startsService } = await import("./account-service/serve-contract.js")
      let stateStandby: ProjectStateStandby | undefined
      if (startsService(args)) {
        const { runtimeWorkerUrl } = await import("./account-service/runtime-launch.js")
        const { startProjectStateStandby } = await import("../orchestration/app-service/project-state/project-state-standby.js")
        stateStandby = startProjectStateStandby(runtimeWorkerUrl())
      }
      try {
        const { releaseHarnessRuntimeOptions, runServe } = await importComposing(() => import("./account-service/serve.js"))
        process.exitCode = await runServe(
          args,
          directories,
          launcher,
          resources.persistentProcessManager,
          resources.allowPersistentProcesses,
          { ...releaseHarnessRuntimeOptions(process.env), ...(stateStandby === undefined ? {} : { stateStandby }) },
        )
      } finally {
        await stateStandby?.dispose()
      }
    },
  },
  web: {
    verbs: [{ syntax: "", description: "Open this project's sessions in the local browser." }],
    dispatch: async (args, directories, launcher, resources) => {
      if (await printedHelp(args, async () => (await import("./commands/web.js")).WEB_USAGE)) return
      const { Log } = await import("../infra/diagnostics/log.js")
      // Diagnostics go to the project's debug log the way every attach does;
      // the terminal shows the link and nothing else.
      await Log.init({ stateDir: directories.stateDir })
      const { createAccountRuntimeAttach } = await import("./account-service/runtime-attach.js")
      const { openExternalUrl } = await import("../infra/substrate/output/notify/open-external-url.js")
      const { runWeb } = await import("./commands/web.js")
      const { releaseHarnessHub } = await import("./account-service/release-harness.js")
      const attach = createAccountRuntimeAttach({ ...directories, allowPersistentProcesses: resources.allowPersistentProcesses })
      // The link lets in one browser once, and under the release harness that is
      // the harness's own browser, not the one of the person at this desktop.
      await runWeb(args, directories, attach, async (url) => releaseHarnessHub(process.env) === undefined && await openExternalUrl(launcher.scope, url))
    },
  },
  kill: {
    verbs: [{ syntax: "[all] [installed|dev] [--dry-run]", description: "Stop every Flywheel process of this account home, or with 'all' every one on this machine. The hard reset, for a runtime nothing else will end." }],
    dispatch: async (args, directories) => {
      if (await printedHelp(args, async () => (await import("./commands/kill.js")).KILL_USAGE)) return
      const { Log } = await import("../infra/diagnostics/log.js")
      // The account log, where the services this command ends write theirs.
      await Log.init({ userDataRoot: directories.userDataRoot })
      const { runKill } = await import("./commands/kill.js")
      process.exitCode = await runKill(args, directories)
    },
  },
  font: {
    verbs: [
      { syntax: "status", description: "Show the Monaspace Argon install status." },
      { syntax: "install", description: "Install the bundled Monaspace Argon font." },
      { syntax: "dismiss", description: "Hide the Flywheel font tip." },
      { syntax: "reset", description: "Show the Flywheel font tip again." },
    ],
    dispatch: async (args, directories, launcher) => {
      const { runFont } = await importComposing(() => import("./commands/font.js"))
      await runFont([...args], directories, launcher.scope)
    },
  },
  sessions: {
    verbs: [{ syntax: "list [--json]", description: "List open and closed sessions in this local project with full IDs, groups, last activity times and titles. Use --json for one JSON array." }],
    dispatch: nounDispatch("sessions", `Usage: flywheel sessions list [--project-root <dir>] [--json]
       flywheel --session-id <id> [--project-root <dir>]

List open and closed sessions in the current local project. The list
excludes subagents and workflows. Listing opens no session, marks nothing as
read and starts no work.

Options:
  --project-root <dir>  List or open sessions in this project instead.
  --json                Print the list as one JSON array. No sessions: [].
  -h, --help            Show this help and exit.

Columns and JSON fields:
  id            Full 12-digit hexadecimal session ID.
  group         Needs you, Working or Recent, in that order. Working and
                Recent show the most recently active sessions first. If live
                status is unavailable, unknown groups are null in JSON.
  lastActiveAt  Last activity in UTC. JSON uses ISO 8601 or null if unknown.
  title         Session title. Different sessions can have the same title.

Find the session, then replace the example ID with its ID in the same project:
  flywheel sessions list
  flywheel --session-id 0123456789ab
  flywheel sessions list --project-root ./my-project --json

In the terminal, /status shows the current ID. To copy another ID, press
Ctrl+S, select the session, then press Ctrl+Y.

Use --session-id (or --session) to open a session in the terminal without
resuming a paused turn. If no session matches, Flywheel exits with status 1
without creating one. If the list is incomplete, Flywheel prints the
available sessions, reports the errors on stderr and exits with status 1.`, {
      list: {
        run: async (args, directories, _launcher, resources) => {
          const { runSessionsList } = await import("./commands/sessions.js")
          process.exitCode = await runSessionsList(args, { ...directories, allowPersistentProcesses: resources.allowPersistentProcesses })
        },
      },
    }),
  },
  events: {
    readsProjectData: true,
    verbs: [
      { syntax: "search [pattern]", description: "Search this workspace's typed session facts." },
      { syntax: "evidence --session <id>", description: "Read durable execution evidence as JSON." },
      { syntax: "maintain", description: "Compact and maintain the workspace event store." },
    ],
    dispatch: nounDispatch("events", "Usage: flywheel events <search|evidence|maintain> [args]", EVENT_VERBS),
  },
  update: {
    verbs: [{ syntax: "", description: "Check for a newer Flywheel and install it." }],
    dispatch: async (args, directories, launcher) => {
      const { runUpdate } = await importComposing(() => import("./commands/update.js"))
      await runUpdate(args, directories, launcher)
    },
  },
  headless: {
    verbs: [{ syntax: "snapshot-auth --auth-profile <profile> --output <absolute-path>", description: "Export one auth profile as a one-use snapshot that a trusted headless run reads through --auth-snapshot." }],
    dispatch: nounDispatch("headless", "Usage: flywheel headless snapshot-auth --auth-profile <profile> --output <absolute-path>", HEADLESS_VERBS),
  },
}

interface AccountModules {
  /** The catalog snapshot that a verb receives. */
  readonly composition: FirstPartyModuleComposition
  /** The modules that the person left on, also one that is off because a module it builds on is off (PI-CAP-018). */
  readonly selected: readonly string[]
}

/** The account's module selection, composed over `modules`. Dispatch and the
 *  root help only read the config, so a command that changes nothing leaves
 *  the file to the release that serves it; a verb that admits work starts its
 *  own module policy. For a selection that cannot be used, the default modules
 *  apply, and the reason is the line before what the command prints. */
export async function accountModules({ userDataRoot }: Pick<AccountDirectories, "userDataRoot">, modules?: readonly FirstPartyModule[]): Promise<AccountModules> {
  const { readModuleState } = await importComposing(() => import("../orchestration/config/policy/module-policy.js"))
  const { composeRealmModuleSnapshot } = await importComposing(() => import("../orchestration/module-contract/module-composition.js"))
  const state = readModuleState({ userDataRoot })
  if (state.error) console.error(state.error)
  return { composition: composeRealmModuleSnapshot(state, modules), selected: state.moduleIds }
}

/** `flywheel <noun>` for a module noun of the catalog `catalog`: help and
 *  usage errors answer first, then the account's selection decides once per
 *  invocation whether the owner is on, then the verb runs with the command
 *  context. A verb that the account's selection would refuse never answers
 *  help itself, so help answers also while the module is off. */
function moduleNounDispatch(name: string, noun: InstalledCliNoun, catalog: readonly FirstPartyModule[] | undefined): SubcommandDispatch {
  return async (args, directories, launcher, resources) => {
    const { composition: modules, selected: selectedModules } = await accountModules(directories, catalog)
    const runs = (verb: CliVerb, words: readonly string[]) => modules.enabledModuleIds.includes(noun.module) || verb.runsWhileOff === true || verb.runsWhileOff?.(words) === true
    const selected = selectVerb(name, args, noun.verbs, noun.usage, (verb) => verb.answersHelp === true && runs(verb, args.slice(1)), noun.leadingOptions)
    if (!selected) return
    if (!runs(selected.verb, selected.args)) {
      const { moduleDisabledReason } = await import("../protocol/runtime/module-ids.js")
      const off = [noun.module, ...noun.dependencies].filter((id) => !selectedModules.includes(id))
      console.error(`flywheel ${name} is unavailable: ${moduleDisabledReason(off)}.`)
      process.exitCode = 2
      return
    }
    const accountRequest = async (request: AccountModuleRequest, onAnswer: AccountModuleAnswerHandler): Promise<void> => {
      const { createAccountRuntimeAttach } = await import("./account-service/runtime-attach.js")
      const attach = createAccountRuntimeAttach({ ...directories, allowPersistentProcesses: resources.allowPersistentProcesses })
      try {
        await attach.ensure(() => {})
        await attach.requestModule(noun.module, request, onAnswer)
      } finally {
        attach.close()
      }
    }
    // A prompt loads the terminal prompt, so only a loaded one can have cancelled.
    let readline: typeof import("./readline-prompt.js") | undefined
    const prompt: CliCommandContext["prompt"] = async (question, options) => (readline ??= await import("./readline-prompt.js")).promptFromReadline(question, options)
    const cancelledPromptStatus: CliCommandContext["cancelledPromptStatus"] = (cause) => readline !== undefined && cause instanceof readline.PromptCancelled ? readline.promptCancelledExitCode(cause) : undefined
    const machineSetups = modules.contributions.flatMap(({ domain, value }) => domain === "cli" && value.machineSetup ? [value.machineSetup] : [])
    const machineEnrollments = modules.installedContributions.flatMap(({ domain, value }) => domain === "cli" && value.machineEnrollment ? [value.machineEnrollment] : [])
    const machineEstimates = modules.installedContributions.flatMap(({ domain, value }) => domain === "cli" && value.machineEstimate ? [value.machineEstimate] : [])
    await selected.verb.run(selected.args, { directories, launcher, resources, accountRequest, prompt, cancelledPromptStatus, enabledModuleIds: modules.enabledModuleIds, machineSetups, machineEstimates, machineEnrollments })
  }
}

/** The dispatcher for one `flywheel <name>`: a kernel noun from the table, or
 *  a module noun from the installed catalog. A flag is never a noun, so a
 *  flagged launch decides without loading the catalog. A catalog other than
 *  the shipped one is a test's. */
export async function subcommandDispatch(name: string, modules?: readonly FirstPartyModule[]): Promise<SubcommandDispatch | undefined> {
  if (Object.hasOwn(SUBCOMMANDS, name)) return SUBCOMMANDS[name]?.dispatch
  if (name.startsWith("-")) return undefined
  const { installedCliNouns } = await importComposing(() => import("../orchestration/module-contract/module-catalog.js"))
  const noun = installedCliNouns(modules).get(name)
  return noun && moduleNounDispatch(name, noun, modules)
}

/** Whether `flywheel <name> <verb>` reads the data folder of a project without
 *  the account service, so that a person can name that folder (PI-AGENT-210). */
export async function readsProjectData(name: string, verb: string | undefined): Promise<boolean> {
  if (Object.hasOwn(SUBCOMMANDS, name)) return SUBCOMMANDS[name]?.readsProjectData === true
  const { installedCliNouns } = await importComposing(() => import("../orchestration/module-contract/module-catalog.js"))
  const verbs = installedCliNouns().get(name)?.verbs
  return verbs !== undefined && verb !== undefined && Object.hasOwn(verbs, verb) && verbs[verb]?.readsProjectData === true
}

export async function isSubcommand(name: string, modules?: readonly FirstPartyModule[]): Promise<boolean> {
  return (await subcommandDispatch(name, modules)) !== undefined
}
