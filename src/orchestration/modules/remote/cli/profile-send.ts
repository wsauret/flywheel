import { Redacted } from "effect"
import { basename, dirname } from "node:path"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { foldersAt } from "../../../../infra/projects/project-place.js"
import { apiKeyReference } from "../../../../infra/providers/auth/store/api-key-reference.js"
import { isCredentialCollection, type Credential } from "../../../../infra/providers/auth/store/auth-store-types.js"
import { loadAuthStoreWithDiagnostics } from "../../../../infra/providers/auth/store/auth-store.js"
import { sanitizeExternalText } from "../../../../infra/substrate/output/control-characters.js"
import { openExternalUrl } from "../../../../infra/substrate/output/notify/open-external-url.js"
import type { AccessProviderAccountIdentity } from "../../../../infra/providers/auth/provider-account.js"
import { readSavedProviderModelPreferences } from "../../../../infra/providers/auth/provider-models/provider-model-preference-store.js"
import { projectPlacements, type RemoteRuntimeSummary } from "../../../../protocol/modules/remote/machine-picker.js"
import type { RelayClient } from "../../../../protocol/modules/remote/relay-client.js"
import type { RemoteSelection } from "../../../../protocol/modules/remote/relay-device.js"
import type { Placement } from "../../../../protocol/modules/remote/relay-protocol.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../protocol/runtime-liveness.js"
import { credentialProviderDisplayName, getAuthStatusWithDiagnostics } from "../../../auth/auth-actions.js"
import { AuthProfileManager, type AuthProfileResolution } from "../../../auth/auth-profile-manager.js"
import { publishCustomProvidersFromConfig } from "../../../config/custom-providers.js"
import { readConfigSnapshot } from "../../../config/loader.js"
import type { CliCommandContext } from "../../../module-contract/cli-contribution.js"
import type { ReleaseSide } from "../../../module-contract/terminal-remote.js"
import { installedCredentialProviderIds, installedCredentialSlotClassifier } from "../../../module-contract/module-composition.js"
import { openTerminalRelayClient } from "../terminal/terminal-device-store.js"
import { sendProfile, type ProfileCredential, type ProfileModelSettings, type ProfileProvider, type ProviderModelChoices, type SendTerminal, type SentProfile } from "../terminal/profile-send.js"
import { openChosen, presenceSettled } from "../terminal/terminal-remote.js"
import { REMOTE_USAGE } from "./usage.js"

export interface ProfileSendDependencies extends SendTerminal {
  readonly error: (line: string) => void
  /** This terminal's release, which decides whether it can attach to the machine's runtime. */
  readonly release: ReleaseSide
}

/** `flywheel remote profile send <profile> [--to <machine>] [--project <n|name>]`,
 *  on the machine that holds the profile (PI-REMOTE-036). It attaches to a
 *  project runtime on a paired machine, waking the project when it is asleep,
 *  and sends the profile there. Answers the exit status: 0 when every
 *  provider ended copied, signed in, or already there, or, with no person at
 *  the terminal, was skipped for a sign-in that waits for one beside at least
 *  one provider or model settings sent; 1 when a provider ended otherwise,
 *  or nothing was done; and 2 for a usage error. */
export async function runProfileSend(args: readonly string[], directories: StartupDirectories, deps: ProfileSendDependencies): Promise<number> {
  const request = parseArguments(args)
  if (request === undefined) {
    deps.error(REMOTE_USAGE)
    return 2
  }
  const profile = readProfile(directories, request.profile)
  if (typeof profile === "string") {
    deps.error(profile)
    return 1
  }
  const client = await openTerminalRelayClient(directories.userDataRoot)
  let target: Awaited<ReturnType<typeof chooseProject>>
  try {
    target = await chooseProject(client, request)
  } catch (cause) {
    client.close()
    deps.error(errorMessage(cause))
    return 1
  }
  if (typeof target === "string") {
    client.close()
    deps.error(target)
    return 1
  }
  return await sendThrough(client, target.selection, profile, deps)
}

/** Sends this machine's auth profile named `name` through the project that
 *  `selection` names, as `flywheel remote profile send` does, for a command
 *  that has already chosen the project. Ends `client`. Answers the exit
 *  status of `flywheel remote profile send`. */
export async function sendNamedProfile(client: RelayClient, selection: RemoteSelection, name: string, directories: StartupDirectories, deps: ProfileSendDependencies): Promise<number> {
  const profile = readProfile(directories, name)
  if (typeof profile === "string") {
    client.close()
    deps.error(profile)
    return 1
  }
  return await sendThrough(client, selection, profile, deps)
}

/** The profile that `projectRoot` uses when nothing selects another one, with
 *  this machine's other profiles. Reads without a write or a lock. */
export function effectiveProfile(directories: StartupDirectories, projectRoot: string): AuthProfileResolution {
  const { userDataRoot } = directories
  const project = projectRoot === directories.projectRoot ? directories : foldersAt(userDataRoot, projectRoot)
  const { config } = readConfigSnapshot(userDataRoot, project)
  return new AuthProfileManager({ userDataRoot, projectRoot, settingsDir: project.settingsDir, env: {}, config: () => config }).inspect()
}

/** Attaches to the project `selection` names, waking it when it is asleep,
 *  and sends `profile` there. Ends `client`. */
async function sendThrough(client: RelayClient, selection: RemoteSelection, profile: SentProfile, deps: ProfileSendDependencies): Promise<number> {
  let closeClient = true
  try {
    const choice = await openChosen(client, selection, { terminal: deps.release, print: deps.print })
    if (choice.kind === "install") {
      deps.error(`${choice.machine} runs Flywheel ${choice.version}, a later release than this terminal's. Run \`flywheel --remote\` once to update this terminal, then send the profile again.`)
      return 1
    }
    closeClient = false
    const runtime = choice.attach.connect(() => {})
    try {
      return await sendProfile(runtime, profile, { machine: choice.attach.machine, project: choice.attach.project }, deps) ? 0 : 1
    } finally {
      await runtime.close()
    }
  } catch (cause) {
    deps.error(errorMessage(cause))
    return 1
  } finally {
    if (closeClient) client.close()
  }
}

interface SendRequest {
  readonly profile: string
  readonly to?: string
  readonly project?: string
}

function parseArguments(args: readonly string[]): SendRequest | undefined {
  const [verb, profile, ...options] = args
  if (verb !== "send" || profile === undefined || profile.startsWith("--")) return undefined
  let to: string | undefined
  let project: string | undefined
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = [options[index], options[index + 1]]
    if (value === undefined) return undefined
    if (flag === "--to" && to === undefined) to = value
    else if (flag === "--project" && project === undefined) project = value
    else return undefined
  }
  return { profile, ...(to === undefined ? {} : { to }), ...(project === undefined ? {} : { project }) }
}

/** Reads the profile named `selector`, without a write or a lock: its stored credentials, through the providers this account's
 *  config publishes, and its model settings. Answers why when this machine
 *  has no such profile. */
export function readProfile(directories: StartupDirectories, selector: string): SentProfile | string {
  const { config } = readConfigSnapshot(directories.userDataRoot, directories)
  publishCustomProvidersFromConfig(config)
  const manager = new AuthProfileManager({ ...directories, env: { FLYWHEEL_AUTH_PROFILE: selector }, config: () => config })
  const profile = manager.inspect()
  if (!profile.availableProfiles.some(({ id }) => id === profile.id)) {
    const names = profile.availableProfiles.map(({ displayName }) => displayName)
    return `This machine has no auth profile named ${selector}. Profiles here: ${names.length === 0 ? "none" : names.join(", ")}.`
  }
  const load = loadAuthStoreWithDiagnostics(profile.directory, installedCredentialProviderIds(), installedCredentialSlotClassifier(), false)
  const statuses = getAuthStatusWithDiagnostics(profile.directory, load).providers
  const named = (providerId: string, displayName: string | undefined) => ({ providerId, displayName: displayName ?? credentialProviderDisplayName(providerId) })
  const keys: ProfileProvider[] = []
  const signIns: ProfileProvider[] = []
  const accounts: AccessProviderAccountIdentity[] = []
  for (const status of statuses) {
    if (status.source === "oauth") signIns.push({ ...named(status.providerId, status.displayName), credential: { kind: "sign-in" } })
    if (status.source !== "stored_key") continue
    const stored = load.store[status.providerId]
    const credentials: readonly Credential[] = isCredentialCollection(stored) ? stored.map(({ credential }) => credential) : stored === undefined ? [] : [stored]
    const storedKeys = credentials.flatMap((credential) => credential.type === "api_key" ? [credential.key] : [])
    keys.push({
      ...named(status.providerId, status.displayName),
      credential: sentKeys(storedKeys),
    })
  }
  for (const status of statuses) {
    if (status.source !== "stored_key" && status.source !== "oauth") continue
    if (status.accounts.length === 0) accounts.push({ kind: "singleton", providerId: status.providerId })
    for (const account of status.accounts) accounts.push({ kind: "subscription", providerId: status.providerId, instanceId: account.instanceId })
  }
  return { displayName: profile.displayName, providers: [...keys, ...signIns], models: readModelSettings(profile.directory, accounts) }
}

/** The stored keys of one provider as they travel. A reference has a meaning only on this machine, so a provider with
 *  one sends none of its keys. */
function sentKeys(storedKeys: readonly string[]): ProfileCredential {
  const reference = storedKeys.map(apiKeyReference).find((candidate) => candidate !== undefined)
  if (reference === undefined) return { kind: "keys", keys: storedKeys.map((key) => Redacted.make(key)) }
  return reference.kind === "command" ? { kind: "command" } : reference
}

/** Several saved accounts cannot name one account on the paired machine.
 *  Their shared provider default still travels. */
function readModelSettings(directory: string, accounts: readonly AccessProviderAccountIdentity[]): ProfileModelSettings {
  let profile: ReturnType<typeof openExistingContainedDirectory>
  try {
    profile = openExistingContainedDirectory(dirname(directory), [basename(directory)], { noFollowBase: true })
    // The default profile exists only in name until its first use.
    if (profile === undefined) return { kind: "read", manualProviders: new Set(), providers: new Map() }
    const preferences = readSavedProviderModelPreferences(profile, accounts)
    const byProvider = new Map<string, ProviderModelChoices[]>()
    for (const preference of preferences.accounts.values()) {
      const choices = { enabled: [...preference.enabled], disabled: [...preference.disabled], preferFreeRoutes: preference.preferFreeRoutes }
      byProvider.set(preference.account.providerId, [...byProvider.get(preference.account.providerId) ?? [], choices])
    }
    const providers = new Map([...byProvider].flatMap(([providerId, [only, ...others]]) => only !== undefined && others.length === 0 ? [[providerId, only] as const] : []))
    return { kind: "read", manualProviders: preferences.manualProviders, providers }
  } catch (cause) {
    return { kind: "unreadable", reason: errorMessage(cause) }
  } finally {
    profile?.close()
  }
}

/** The project of `runtime` that a profile goes through when none is named:
 *  the one that this terminal opened last there, else an open one, else the
 *  first one. */
export function projectToSendThrough(runtime: RemoteRuntimeSummary, selected: RemoteSelection | undefined): Placement | undefined {
  const projects = projectPlacements(runtime)
  return projects.find(({ id }) => selected?.runtimeId === runtime.runtimeId && selected.placementId === id) ?? projects.find(({ state }) => state === "live") ?? projects[0]
}

/** The paired machine and its project that the request names, or a sentence
 *  that says why there is none. */
async function chooseProject(client: RelayClient, request: SendRequest): Promise<{ readonly selection: RemoteSelection } | string> {
  if (client.snapshot().runtimes.length === 0) return "This terminal is not paired with a machine. To set one up, run `flywheel remote machines setup`."
  await presenceSettled(client)
  const snapshot = client.snapshot()
  const runtimes = snapshot.runtimes
  const runtime = request.to === undefined
    ? runtimes.length === 1 ? runtimes[0] : undefined
    : runtimes.find((candidate) => candidate.runtimeId === request.to || candidate.label.toLowerCase() === request.to?.toLowerCase())
  if (runtime === undefined) {
    const names = runtimes.map(({ label }) => label).join(", ")
    return request.to === undefined
      ? `This terminal is paired with several machines: ${names}. Name one with --to <machine>.`
      : `This terminal is not paired with a machine named ${request.to}. Paired machines: ${names}.`
  }
  if (runtime.placements.length === 0) return `${runtime.label} does not answer now. Start Flywheel on it, then send the profile again.`
  const projects = projectPlacements(runtime)
  if (projects.length === 0) return `${runtime.label} has no project. Open or create a project on it first with \`flywheel --remote\`, then send the profile again.`
  const named = request.project
  const placement = named === undefined
    ? projectToSendThrough(runtime, snapshot.selected)
    : /^\d+$/.test(named) ? projects[Number(named) - 1] : projects.find(({ projectLabel }) => projectLabel.toLowerCase() === named.toLowerCase())
  if (placement === undefined) return `${runtime.label} has no project ${named}. Its projects: ${projects.map(({ projectLabel }, index) => `${index + 1}. ${projectLabel}`).join(", ")}.`
  const selection = { runtimeId: runtime.runtimeId, placementId: placement.id }
  client.select(selection)
  return { selection }
}

/** The verb on this process's terminal, browser, and exit status. */
export async function runProfileSendCommand(args: readonly string[], context: Pick<CliCommandContext, "directories" | "launcher" | "prompt">): Promise<void> {
  const status = await runProfileSend(args, context.directories, profileSendDependencies(context))
  if (status !== 0) process.exitCode = status
}

/** A profile send on this process's terminal and browser. A person can
 *  answer only when standard input is a terminal, as the prompt reads it.
 *  The paired machine, and for setup SSH, write much of what these commands
 *  show, machine names included, so every line and question shown loses its
 *  terminal control characters but tab and line feed. */
export function profileSendDependencies(context: Pick<CliCommandContext, "launcher" | "prompt">): ProfileSendDependencies & { readonly prompt: CliCommandContext["prompt"] } {
  return {
    interactive: process.stdin.isTTY === true,
    print: (line) => { process.stdout.write(`${sanitizeExternalText(line)}\n`) },
    error: (line) => { process.stderr.write(`${sanitizeExternalText(line)}\n`) },
    prompt: (question, options) => context.prompt(sanitizeExternalText(question), options),
    openUrl: (url) => openExternalUrl(context.launcher.scope, url),
    release: { version: process.env.FLYWHEEL_APP_VERSION, protocolVersion: RUNTIME_PROTOCOL_VERSION },
  }
}
