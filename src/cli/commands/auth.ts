import { Redacted } from "effect"
import type { ProjectDirectories } from "../../infra/platform/files/directory-authorities.js"
import { authDir } from "../../infra/platform/files/paths.js"
import type { AuthProfileAccess } from "../../infra/providers/auth/store/auth-profile-store.js"
import type { KeyResolver } from "../../infra/providers/auth/resolve-key.js"
import type { ExternalUrlOpener } from "../../infra/substrate/output/notify/open-external-url.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { CredentialProviderId } from "../../infra/providers/auth/store/auth-store-types.js"
import type { CredentialProviderCli } from "../../infra/providers/auth/provider-account.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { usageError } from "../../infra/diagnostics/usage-error.js"
import { providerStatusReading } from "../../protocol/client/auth/auth-status-state.js"
import { authFileRepair, keptFreePlanMessage } from "../../protocol/client/auth-login.js"
import { moduleDisabledReason } from "../../protocol/runtime/module-ids.js"
import {
  type AuthCatalogSettlement,
  authFileAttention,
  credentialProviderDisplayName,
  getAuthStatusWithDiagnostics,
  loginWithApiKey,
  logoutProvider,
  providerLoginFlow,
} from "../../orchestration/auth/auth-actions.js"
import { AuthProfileManager, type AuthProfileResolution } from "../../orchestration/auth/auth-profile-manager.js"
import { accessProviderRegistry } from "../../orchestration/config/models/access-provider-registry.js"
import { webAuthProviderDefinitions } from "../../orchestration/module-contract/module-composition.js"
import type { FirstPartyModuleComposition } from "../../orchestration/module-contract/module-catalog.js"
import { createRuntimeConfigOwner } from "../../orchestration/config/runtime-config-owner.js"
import type { ServerSetup, ServerSetupDeps } from "../../orchestration/app-service/auth/login/server-setup.js"
import { SERVER_COPY } from "../../protocol/client/auth/server-copy.js"
import { publishCustomProvidersFromConfig } from "../../orchestration/config/custom-providers.js"
import { customProviderById } from "../../infra/providers/llm/custom-provider-registry.js"
import { PromptCancelled, promptCancelledExitCode, type ReadlinePrompt } from "../readline-prompt.js"

export interface AuthOperations {
  readonly credentialProviderDisplayName: typeof credentialProviderDisplayName
  readonly getAuthStatusWithDiagnostics: typeof getAuthStatusWithDiagnostics
  readonly loginWithApiKey: typeof loginWithApiKey
  readonly logoutProvider: typeof logoutProvider
  readonly providerLoginFlow: typeof providerLoginFlow
}

export interface AuthCommandDependencies {
  readonly actions: AuthOperations
  /** The module catalog this invocation composes, read after the config's
   *  [custom_providers] entries have joined it. */
  readonly composition: (moduleIds: readonly string[]) => FirstPartyModuleComposition
  readonly prompt: ReadlinePrompt
  readonly resolveKey: KeyResolver
  readonly openBrowser: ExternalUrlOpener
  /** Runs the program that owns an external login. */
  readonly launcher: LauncherScope
  readonly log: (...values: unknown[]) => void
  readonly error: (...values: unknown[]) => void
  readonly exit: (code: number) => never
  readonly settleCatalog: AuthCatalogSettlement
  /** The one add and remove of servers, writing through this invocation's config owner and auth profiles. */
  readonly serverSetup: (ports: Pick<ServerSetupDeps, "config" | "resolveKey" | "saveKey" | "profiles">) => ServerSetup
}

export const AUTH_OPERATIONS: AuthOperations = {
  credentialProviderDisplayName,
  getAuthStatusWithDiagnostics,
  loginWithApiKey,
  logoutProvider,
  providerLoginFlow,
}

interface CredentialProvider {
  readonly id: CredentialProviderId
  readonly cli: CredentialProviderCli
  /** The picker and usage text: the provider's name and how a person signs in. */
  readonly label: string
  /** Declared under [custom_providers] in flywheel.toml. */
  readonly custom: boolean
}

/** Every credential provider the composed catalog names: built-in model
 *  providers in status order, web providers after them, then the config's
 *  custom providers by name. The flag table, the picker, and the usage text
 *  are all this one list. A provider that takes no credential, such as a
 *  [local_providers] entry, has nothing to log in to and is not in it. */
function credentialProviders(composition: FirstPartyModuleComposition, customIds: ReadonlySet<string>): readonly CredentialProvider[] {
  const describe = (id: CredentialProviderId, cli: CredentialProviderCli, method: string): CredentialProvider =>
    ({ id, cli, label: `${cli.name} (${method})`, custom: customIds.has(id) })
  const access = accessProviderRegistry(composition).selection.definitions
    .toSorted((left, right) => left.auth.statusRank - right.auth.statusRank || left.displayName.localeCompare(right.displayName))
    .flatMap(({ id, cli, auth }) => auth.kind === "none" ? [] : [describe(id, cli, auth.kind === "api_key" ? "API key" : auth.kind === "external" ? "external login" : auth.flow === "browser" ? "browser OAuth" : "device code")])
  const web = webAuthProviderDefinitions(composition).map(({ id, cli }) => describe(id, cli, "API key"))
  return [...access.filter((provider) => !provider.custom), ...web, ...access.filter((provider) => provider.custom).toSorted((left, right) => left.cli.name.localeCompare(right.cli.name))]
}

/** The module that contributes a credential provider, also when that module is off, or undefined for a
 *  [custom_providers] entry. */
function providerModule(composition: FirstPartyModuleComposition, id: CredentialProviderId): string | undefined {
  return composition.installedContributions.find((contribution) => (contribution.domain === "providers" || contribution.domain === "webAuthProviders") && contribution.id === id)?.module
}

/** The flags of installed providers whose module is off, each with the reason a login or logout names: the command
 *  refuses them with how to turn the module on, and lists them nowhere (PI-CAP-001). */
function turnedOffFlags(composition: FirstPartyModuleComposition): ReadonlyMap<string, string> {
  const enabled = new Set(composition.contributions.map(({ module }) => module))
  return new Map(composition.installedContributions.flatMap((contribution) => {
    if (enabled.has(contribution.module) || (contribution.domain !== "providers" && contribution.domain !== "webAuthProviders")) return []
    const cli = contribution.domain === "providers" ? contribution.value.definition.cli : contribution.value.cli
    return cli.flag === undefined ? [] : [[cli.flag, `${cli.name} is unavailable: ${moduleDisabledReason([contribution.module])}.`] as const]
  }))
}

const COMMAND_COLUMN = 24
const CUSTOM_PROVIDERS_HEADING = "Custom providers (flywheel.toml):"

function usage(providers: readonly CredentialProvider[]): string {
  const line = (command: string, description: string) => `  ${command.padEnd(COMMAND_COLUMN)} ${description}`
  const flagged = providers.filter((provider): provider is CredentialProvider & { readonly cli: { readonly flag: string } } => provider.cli.flag !== undefined)
  return [
    "Usage: flywheel auth <command>",
    "",
    "Commands:",
    line("login", "Select a provider to authenticate"),
    ...flagged.map((provider) => line(`login --${provider.cli.flag}`, `Authenticate with ${provider.label}`)),
    line("login --provider <id>", "Authenticate with a [custom_providers] entry (API key)"),
    line("status", "Show authentication status for all providers"),
    line("logout", "Select a provider to remove credentials"),
    ...flagged.map((provider) => line(`logout --${provider.cli.flag}`, `Remove ${provider.label} credentials`)),
    line("logout --provider <id>", "Remove a [custom_providers] entry's credentials"),
    line("add-server <address>", "Add an OpenAI-compatible server, and its API key when it asks for one; --id <id> names it"),
    line("remove-server <id>", "Remove a server from flywheel.toml"),
  ].join("\n")
}

/** Reads the provider a login or logout names. An option the command does
 *  not know, a second provider, or a built-in provider passed to --provider
 *  is refused, so a mistyped command never runs as another one. */
function flaggedProvider(command: string, args: readonly string[], providers: readonly CredentialProvider[], turnedOff: ReadonlyMap<string, string>, deps: AuthCommandDependencies): CredentialProviderId | undefined {
  const refuse = (message: string): never => {
    deps.error(message)
    return deps.exit(1)
  }
  const named: CredentialProviderId[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--provider") {
      const id = args[index + 1]
      index += 1
      if (!id) refuse("--provider requires a provider id declared under [custom_providers] in flywheel.toml.")
      const provider = providers.find((candidate) => candidate.id === id) ?? providers.find((candidate) => !candidate.custom && candidate.cli.flag === id)
      if (provider === undefined) {
        refuse(id !== undefined && customProviderById(id)?.section === "local_providers"
          ? `[local_providers.${id}] needs no key, so flywheel auth ${command} does not apply to it.`
          : `Unknown custom provider "${id}". Declare [custom_providers.${id}] in flywheel.toml first.`)
      } else if (!provider.custom && provider.cli.flag !== undefined) refuse(`"${id}" is a built-in provider. Run flywheel auth ${command} --${provider.cli.flag}.`)
      else named.push(provider.id)
      continue
    }
    const provider = arg.startsWith("--") ? providers.find((candidate) => candidate.cli.flag !== undefined && arg === `--${candidate.cli.flag}`) : undefined
    const offReason = arg.startsWith("--") ? turnedOff.get(arg.slice(2)) : undefined
    if (provider === undefined) refuse(offReason ?? `Unknown option for flywheel auth ${command}: ${arg}\n\n${usage(providers)}`)
    else named.push(provider.id)
  }
  if (named.length > 1) refuse(`Name one provider for flywheel auth ${command}.`)
  return named[0]
}

export async function runAuth(args: string[], directories: ProjectDirectories, deps: AuthCommandDependencies): Promise<void> {
  const command = args[0]
  const runtimeConfig = await createRuntimeConfigOwner({ userDataRoot: directories.userDataRoot, project: directories, watch: false })
  try {
    const config = runtimeConfig.snapshot().config
    const custom = publishCustomProvidersFromConfig(config)
    const customIds = new Set(custom.slice.definitions.map(({ id }) => id))
    const composition = deps.composition(config.modules)
    const providers = credentialProviders(composition, customIds)
    const turnedOff = turnedOffFlags(composition)
    if (!command) { deps.log(usage(providers)); return }
    if (command === "help" || args.some((arg) => arg === "--help" || arg === "-h")) {
      deps.log(command === "add-server" || command === "add-local" ? ADD_SERVER_USAGE : command === "remove-server" || command === "remove-local" ? REMOVE_SERVER_USAGE : usage(providers))
      return
    }
    const manager = new AuthProfileManager({ ...directories, config: () => config })
    const profile = await manager.resolve()
    const missingProfile = profile.source === "environment" && !profile.availableProfiles.some(({ id }) => id === profile.id)
      ? `FLYWHEEL_AUTH_PROFILE names the profile "${profile.displayName}", which does not exist. Available profiles: ${profile.availableProfiles.map(({ displayName }) => displayName).join(", ") || "none"}.`
      : undefined
    // `add-local` and `remove-local` are the names of earlier releases.
    const adds = command === "add-server" || command === "add-local"
    if (adds || command === "remove-server" || command === "remove-local") {
      const setup = deps.serverSetup({
        config: runtimeConfig,
        resolveKey: deps.resolveKey,
        saveKey: async (providerId, { apiKey }) => {
          // The login knows the new entry only after its table joins the installed providers.
          publishCustomProvidersFromConfig(runtimeConfig.snapshot().config)
          const access = await manager.acquireAccess({ createDefault: true })
          try { await deps.actions.loginWithApiKey(providerId, Redacted.value(apiKey), profile.directory, deps.resolveKey, access, deps.settleCatalog) } finally { access.close() }
          return undefined
        },
        profiles: () => profile.availableProfiles.map(({ id, displayName }) => ({ displayName, directory: authDir(directories.userDataRoot, id) })),
      })
      if (adds) await addServer(args.slice(1), setup, missingProfile, deps)
      else await removeServer(args.slice(1), setup, deps)
      return
    }
    if (missingProfile !== undefined) {
      deps.error(missingProfile)
      deps.exit(1)
    }
    switch (command) {
      case "login": {
        const providerId = flaggedProvider(command, args.slice(1), providers, turnedOff, deps) ?? await selectProvider("log in with", providers, deps)
        // A picker can wait while another client turns the provider's module off, so the choice is checked against
        // the file as it is now, before the login creates a profile or contacts anyone.
        const current = deps.composition((await runtimeConfig.refresh()).config.modules)
        const enabled = credentialProviders(current, customIds)
        if (!enabled.some(({ id }) => id === providerId)) {
          const module = providerModule(current, providerId)
          deps.error(`${deps.actions.credentialProviderDisplayName(providerId)} is unavailable: ${moduleDisabledReason(module === undefined ? [providerId] : [module])}.`)
          deps.exit(1)
        }
        const access = await manager.acquireAccess({ createDefault: true })
        try { await login(providerId, enabled, profile, access, deps) } finally { access.close() }
        break
      }
      case "status":
        if (args.length > 1) { deps.error(`Unknown option for flywheel auth status: ${args[1]}`); deps.exit(1) }
        status(profile, deps)
        break
      case "logout": {
        const providerId = flaggedProvider(command, args.slice(1), providers, turnedOff, deps) ?? await selectProvider("log out of", providers, deps)
        let access: AuthProfileAccess
        try { access = await manager.acquireAccess() } catch (error) {
          if (profile.source !== "default" || profile.id !== "default") throw error
          reportNothingStored(providerId, deps.actions.getAuthStatusWithDiagnostics(profile.directory).conditions, deps)
          break
        }
        try { await logout(providerId, profile.directory, access, deps) } finally { access.close() }
        break
      }
      default: deps.error(usageError(`Unknown auth command: ${command}`, "flywheel auth")); deps.exit(1)
    }
  } catch (error) {
    if (!(error instanceof PromptCancelled)) throw error
    deps.error("Cancelled. Nothing was changed.")
    deps.exit(promptCancelledExitCode(error))
  } finally {
    await runtimeConfig.dispose()
  }
}

const ADD_SERVER_USAGE = "Usage: flywheel auth add-server <address> [--id <id>]"
const REMOVE_SERVER_USAGE = "Usage: flywheel auth remove-server <id>"

/** Removes a server's entry. A refusal prints its reason and exits 1. */
async function removeServer(args: readonly string[], setup: ServerSetup, deps: AuthCommandDependencies): Promise<void> {
  const [id, ...rest] = args
  const removed = id === undefined || id.startsWith("--") || rest.length > 0 ? { ok: false as const, error: REMOVE_SERVER_USAGE } : await setup.remove(id)
  if (removed.ok) { deps.log(`Removed ${id} from flywheel.toml.`); return }
  deps.error(removed.error)
  deps.exit(1)
}

/** Adds a server and prints its models. It asks for the API key only when the server wants one. A refusal, also of the
 *  key, saves nothing, prints its reason, and exits 1. */
async function addServer(args: readonly string[], setup: ServerSetup, missingProfile: string | undefined, deps: AuthCommandDependencies): Promise<void> {
  const refuse = (message: string): never => {
    deps.error(message)
    return deps.exit(1)
  }
  let address: string | undefined
  let id: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--id") {
      id = args[index + 1]
      index += 1
      if (id === undefined) return refuse("--id requires a provider id.")
    } else if (arg.startsWith("--") || address !== undefined) return refuse(ADD_SERVER_USAGE)
    else address = arg
  }
  if (address === undefined) return refuse(ADD_SERVER_USAGE)
  let added = await setup.add(address, id)
  if (!added.ok && added.needsKey === true) {
    if (missingProfile !== undefined) return refuse(missingProfile)
    deps.log(added.error)
    added = await setup.add(address, id, { apiKey: await enterSecret("Enter the API key of the server: ", "API key must not be empty.", deps) })
  }
  if (!added.ok) return refuse(added.error)
  deps.log(`${SERVER_COPY.added(added.id, added.models.length)} at ${added.baseUrl}.`)
  for (const model of added.models) deps.log(`  ${model}`)
}

/** Asks for one provider by number, asking again after an answer that names
 *  none. An empty answer or q rejects with `PromptCancelled`. */
async function selectProvider(verb: string, providers: readonly CredentialProvider[], deps: AuthCommandDependencies): Promise<CredentialProviderId> {
  deps.log(`Select a provider to ${verb}:\n`)
  for (const [index, provider] of providers.entries()) {
    if (provider.custom && !providers[index - 1]?.custom) deps.log(`\n${CUSTOM_PROVIDERS_HEADING}`)
    deps.log(`  ${index + 1}) ${provider.label}`)
  }
  deps.log("")
  let question = "Enter number (or q to cancel): "
  while (true) {
    const answer = await deps.prompt(question)
    if (answer === "q" || answer === "") throw new PromptCancelled("no-answer")
    const selected = /^\d+$/.test(answer) ? providers[Number(answer) - 1] : undefined
    if (selected !== undefined) return selected.id
    question = `${answer} is not a choice. Enter a number from 1 to ${providers.length} (or q to cancel): `
  }
}

async function login(selectedId: CredentialProviderId, providers: readonly CredentialProvider[], profile: Pick<AuthProfileResolution, "id" | "directory">, access: AuthProfileAccess, deps: AuthCommandDependencies): Promise<void> {
  const selected = providers.find(({ id }) => id === selectedId)
  if (selected === undefined) throw new Error(`Unknown credential provider: ${selectedId}`)

  try {
    const flow = deps.actions.providerLoginFlow(selected.id)
    if (flow === undefined) await loginApiKey(selected, profile.directory, access, deps)
    else await loginOAuth(selected.id, flow, profile, access, deps)
  } catch (error) {
    if (error instanceof PromptCancelled) throw error
    // The reason is the one the terminal and the web show: a busy callback
    // port or a dropped connection is the person's to fix, not a rejection.
    deps.error(`Login failed: ${errorMessage(error)}`)
    const unreadable = authFileAttention(deps.actions.getAuthStatusWithDiagnostics(profile.directory).conditions)
    if (unreadable !== undefined) deps.error(authFileRepair(unreadable))
    deps.exit(1)
  }
}

/** Asks for a secret that the terminal never shows, and exits 1 on an empty answer. */
async function enterSecret(question: string, emptyReason: string, deps: AuthCommandDependencies): Promise<Redacted.Redacted<string>> {
  const secret = await deps.prompt(question, { secret: true })
  if (!secret) {
    deps.error(emptyReason)
    deps.exit(1)
  }
  return Redacted.make(secret)
}

async function loginApiKey(provider: CredentialProvider, credentials: string, access: AuthProfileAccess, deps: AuthCommandDependencies): Promise<void> {
  const key = await enterSecret(`Enter the ${provider.cli.name} API key: `, "API key must not be empty.", deps)
  await deps.actions.loginWithApiKey(provider.id, Redacted.value(key), credentials, deps.resolveKey, access, deps.settleCatalog)
  deps.log(`${provider.cli.name} API key stored.`)
}

/** Drives the flow the provider declared: a device code the user enters at
 *  the URL, or a browser handoff whose URL is printed for a headless box. */
async function loginOAuth(providerId: CredentialProviderId, flow: NonNullable<ReturnType<typeof providerLoginFlow>>, profile: Pick<AuthProfileResolution, "id" | "directory">, access: AuthProfileAccess, deps: AuthCommandDependencies): Promise<void> {
  const name = deps.actions.credentialProviderDisplayName(providerId)
  // The paste prompt of a browser flow reads the same input as the replace question, so it closes before that
  // question opens; otherwise both prompts share one line and one answer.
  const pastePrompt = new AbortController()
  let kept = false
  const ports = {
    authDir: profile.directory, profileId: profile.id, writeAccess: access, resolveKey: deps.resolveKey, openBrowser: deps.openBrowser, launcher: deps.launcher, settle: deps.settleCatalog,
    confirmReplace: async (question: string) => {
      pastePrompt.abort()
      const replace = /^y(es)?$/iu.test((await deps.prompt(`${question} Replace it? [y/N] `)).trim())
      kept = !replace
      return replace
    },
  }
  try {
    await runFlow()
  } catch (error) {
    if (!kept) throw error
    deps.log(keptFreePlanMessage(name))
    return
  } finally {
    pastePrompt.abort()
  }
  deps.log(`\nLogged in via ${name}.`)

  async function runFlow(): Promise<void> {
    if (flow.flow === "browser") {
      deps.log(`Opening browser for ${name} authentication...`)
      // A browser on another machine cannot reach this machine's callback, so the
      // page's code can be pasted instead. The prompt closes when the browser
      // finishes first. Ctrl+C at the prompt cancels the login and exits as an
      // interrupt; the end of input only stops offering the prompt, so a login
      // that the browser finishes still completes.
      const browserLogin = new AbortController()
      let interrupted: PromptCancelled | undefined
      try {
        await flow.login({
          ...ports,
          signal: browserLogin.signal,
          onAuthorizeUrl: ({ url }) => {
            deps.log("")
            deps.log("If a browser did not open, copy this URL:")
            deps.log(`  ${url}`)
            deps.log("")
            if (flow.token !== undefined) deps.log(flow.token.hint)
            deps.log("Waiting for authorization...")
          },
          onManualCodeInput: async (refusal) => {
            if (refusal !== undefined) deps.error(refusal)
            const signal = AbortSignal.any([browserLogin.signal, pastePrompt.signal])
            try {
              return Redacted.make(await deps.prompt("Paste the code that the page shows, or finish in the browser: ", { signal, ...(flow.token === undefined ? {} : { tokenPrefix: flow.token.prefix }) }))
            } catch (error) {
              if (error instanceof PromptCancelled && error.reason === "interrupt") {
                interrupted = error
                browserLogin.abort()
              }
              throw error
            }
          },
        })
      } catch (error) {
        throw interrupted ?? error
      } finally {
        browserLogin.abort()
      }
    } else {
      deps.log(`Starting ${name} device code flow...\n`)
      await flow.login({
        ...ports,
        onUserCode: ({ userCode, url }) => {
          deps.log("Open this URL:")
          deps.log(`  ${url}`)
          deps.log("")
          if (userCode !== undefined) {
            deps.log("Enter this code:")
            deps.log(`  ${userCode}`)
            deps.log("")
          }
          deps.log("Waiting for authorization...")
        },
        onProgress: (message) => deps.log(message),
      })
    }
  }
}

function status(profile: AuthProfileResolution, deps: AuthCommandDependencies): void {
  deps.log(`Profile: ${profile.displayName} (${profile.source})`)
  const report = deps.actions.getAuthStatusWithDiagnostics(profile.directory)
  const unreadable = authFileAttention(report.conditions)
  if (unreadable !== undefined) deps.log(`Warning: ${authFileRepair(unreadable)}`)
  for (const diagnostic of report.diagnostics) deps.log(`Warning: ${diagnostic.message}`)
  for (const provider of report.providers) {
    const name = provider.displayName ?? deps.actions.credentialProviderDisplayName(provider.providerId)
    const label = providerStatusReading({ ...provider, expired: provider.expired ?? false }).text
    deps.log(`${name}: ${label}${(provider.detail ?? provider.keyHint) === undefined ? "" : ` (${provider.detail ?? provider.keyHint})`}`)
  }
  if (report.providers.every((entry) => entry.source === "unconfigured")) deps.log(`Available profiles: ${profile.availableProfiles.length > 0 ? profile.availableProfiles.map((available) => available.displayName).join(", ") : "none"}`)
}

/** Says that a logout found no credential, or exits 1 when the authentication file that would hold it cannot be read. */
function reportNothingStored(providerId: CredentialProviderId, conditions: Parameters<typeof authFileAttention>[0], deps: AuthCommandDependencies): void {
  const unreadable = authFileAttention(conditions)
  if (unreadable !== undefined) {
    deps.error(authFileRepair(unreadable))
    deps.exit(1)
  }
  deps.log(`No stored credentials for ${deps.actions.credentialProviderDisplayName(providerId)}.`)
}

/** Removes every credential of a provider and names the accounts among them. */
async function logout(providerId: CredentialProviderId, credentials: string, access: AuthProfileAccess, deps: AuthCommandDependencies): Promise<void> {
  const { providers, conditions } = deps.actions.getAuthStatusWithDiagnostics(credentials)
  const before = providers.find((entry) => entry.providerId === providerId)
  if (before?.source === "unconfigured" || !before) {
    reportNothingStored(providerId, conditions, deps)
    return
  }
  await deps.actions.logoutProvider(providerId, credentials, deps.resolveKey, { writeAccess: access, launcher: deps.launcher })
  const name = deps.actions.credentialProviderDisplayName(providerId)
  const accounts = before.accounts.map(({ label, identity }) => label === undefined ? identity : `${label} (${identity})`)
  deps.log(accounts.length === 0 ? `${name} credentials removed.` : `Removed ${accounts.length} ${name} ${accounts.length === 1 ? "account" : "accounts"}: ${accounts.join(", ")}.`)
}
