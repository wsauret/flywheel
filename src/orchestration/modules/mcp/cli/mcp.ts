import { createInterface } from "node:readline"
import { isDeepStrictEqual } from "node:util"
import { Redacted, Schema } from "effect"
import { MCP_REGISTRATION_HINT, mcpClientReason, mcpRemovalConfirmation, type McpConnectionStatusRow } from "../../../../protocol/modules/mcp.js"
import { projectNameOf } from "../../../../protocol/client/format.js"
import type { AccountDirectories, StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { openExternalUrl, type ExternalUrlOpener } from "../../../../infra/substrate/output/notify/open-external-url.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { accountAuthDir, globalConfigFile, projectSettingsFile } from "../../../../infra/platform/files/paths.js"
import { canonicalPathWithMissingTail } from "../../../../infra/platform/files/canonical-path.js"
import { foldersAt } from "../../../../infra/projects/project-place.js"
import { createRuntimeConfigOwner, type RuntimeConfigOwner, type RuntimeConfigSnapshot } from "../../../config/runtime-config-owner.js"
import { configSection } from "../../../config/schema/config-section.js"
import type { ClaudeLoginHost } from "../../../../infra/providers/claude-engine.js"
import { mcpConfigSection, mcpDescriptionScope, McpServerConfigSchema, resolveMcpConfig, resolveMcpTemplate, isMcpConnector, isMcpEnabledOverride, withMcpConnectors, type McpServerConfig, type McpConfig, type McpConfiguredServers, type McpProjectServer, type McpRegistryServer, type McpScope, type McpServerRegistry, type McpServerSource } from "../config.js"
import { createMcpConnectors } from "../claude-engine/connectors.js"
import { addMcpServers, removeMcpServer, mcpExpectedToken, mcpMutationMessage, setMcpClient, setMcpDescription, setMcpEnabled } from "../config-mutation.js"
import { addMissingMcpHeaders, createMcpCredentialStore, credentialKey, type McpCredential, type McpCredentialStore } from "../oauth/credentials.js"
import { createMcpManager } from "../manager/manager.js"
import { accountEngineSession, processClaudeEngine } from "../claude-engine/claude-engine.js"
import { resolveMcpClient } from "../clients.js"
import { McpRegistrationRefusedError } from "../errors.js"
import { MCP_USAGE, parseMcpArgs } from "./args.js"

const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|.*(?:token|api[-_]?key|secret).*)$/i
// A config-safe sensitive header value is a single ${VAR} template, optionally framed by one
// auth-scheme word (e.g. "Bearer ${TOKEN}"). Fully literal sensitive values are diverted to the
// credential store; a literal fragment mixed with a template is rejected because it cannot be
// split into a safe config part and a secret part. The default of a ${VAR:-default} template is literal text in
// flywheel.toml, so a sensitive header refuses it as mixed.
const TEMPLATE_VALUE = /^(?:[A-Za-z][A-Za-z0-9._-]*[ ])?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/
const CONTAINS_TEMPLATE = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/

interface StringDictionary {
  [key: string]: string
}

interface UnknownDictionary {
  [key: string]: unknown
}

interface NormalizedClaudeServers {
  [name: string]: NormalizedClaudeServer
}

export interface RunMcpOptions {
  readonly configPath?: string
  readonly createManager?: typeof createMcpManager
  readonly openBrowser?: ExternalUrlOpener
  readonly credentialStore?: McpCredentialStore
  /** Asks the user one question on the terminal; tests replace it. */
  readonly prompt?: (question: string) => Promise<string>
  /** Launch authority of this command: the stdio servers it connects to and
   *  the browser handoff its login performs both run inside it. */
  readonly launcher?: LauncherScope
  /** Reads the Claude logins whose claude.ai connectors `status` lists while the switch is on. */
  readonly claudeLogins?: (config: RuntimeConfigOwner) => Promise<CommandClaudeLogins>
}

/** The Claude logins of one command, and the release of what reading them built. */
export interface CommandClaudeLogins {
  readonly logins: readonly ClaudeLoginHost[]
  dispose(): Promise<void>
}

/** `directories` carries the account authorities the credential store and
 *  configuration hang off. Project choices use the startup-canonical project
 *  root; stdio servers use the separate execution directory (ARCH-DIRECTORIES-001). */
export async function runMcp(
  args: readonly string[],
  directories: AccountDirectories & Pick<StartupDirectories, "executionCwd" | "projectRoot" | "settingsDir">,
  options: RunMcpOptions = {},
): Promise<void> {
  const launcher = options.launcher
  // A command with no launch authority has nothing to hand a browser to; the
  // authorization URL is printed either way, which is the instruction the user
  // follows when no browser opens.
  const openAuthorizationUrl: ExternalUrlOpener = options.openBrowser
    ?? (launcher ? (url) => openExternalUrl(launcher, url) : async () => false)
  const action = parseMcpArgs(args)
  if (action.kind === "help") { console.log(MCP_USAGE); return }
  if (action.kind === "error") { console.error(`${action.message}\n\n${MCP_USAGE}`); process.exitCode = 2; return }
  const configPath = options.configPath ?? globalConfigFile(directories.userDataRoot)
  const runtimeConfig = await createRuntimeConfigOwner({ configPath, userDataRoot: directories.userDataRoot, project: directories, watch: false })
  const scope = action.local ? "project" : "global"
  const projectRoot = directories.projectRoot
  const local = action.local ? " --local" : ""
  try {
    requireReadableConfig(runtimeConfig.snapshot(), action.local === true ? directories.settingsDir : undefined)
    const config = configSection(runtimeConfig.snapshot().config, mcpConfigSection)
    if (action.kind === "import") {
      await importServers(runtimeConfig, action.path, action.local === true, directories, { ...options, configPath }, accountAuthDir(directories.userDataRoot))
      return
    }
    if (action.kind === "add") {
      const { name, server } = action.spec
      if (ownServer(scopeServers(config, scope, projectRoot), name) !== undefined) {
        throw new Error(`MCP server '${name}' already exists in ${scopeLabel(scope, projectRoot, projectRoot)}. To replace it, remove it first: flywheel mcp remove ${name}${local}`)
      }
      let secretHeaders: StringDictionary = {}
      let configServer: McpServerConfig = { ...server, enabled: true }
      if ("url" in server) {
        const split = splitSecretHeaders(name, server.headers)
        secretHeaders = split.secret
        configServer = { url: server.url, headers: split.safe, ...(server.oauth === undefined ? {} : { oauth: server.oauth }), ...(server.client === undefined ? {} : { client: server.client }), enabled: true }
      }
      if (action.spec.askClientSecret && clientOf(configServer)?.kind === "claude") throw new Error("--client-secret does not apply to a server that uses Claude as its client")
      // Ask before the config write, so a cancelled prompt adds nothing.
      const clientSecret = action.spec.askClientSecret ? await readClientSecret(options) : undefined
      const result = await addMcpServers(runtimeConfig, [{ projectRoot, scope, servers: { [name]: configServer } }])
      if (!result.ok) throw new Error(mcpMutationMessage(result))
      console.log(`Added MCP server '${name}' to ${scopeLabel(scope, projectRoot, projectRoot)}.`)
      const reason = mcpClientReason({ client: clientOf(configServer) })
      if (reason !== undefined) console.log(reason)
      const warning = mcpMutationMessage(result)
      if (warning) console.warn(warning)
      if ("url" in server) {
        if (Object.keys(secretHeaders).length > 0) await storeSecretHeaders(name, server.url, secretHeaders, options, accountAuthDir(directories.userDataRoot))
        if (clientSecret !== undefined) await storeClientSecret(name, server.url, clientSecret, options, accountAuthDir(directories.userDataRoot))
        if (Object.keys(server.headers).length === 0) console.log(`Next: flywheel mcp login ${name}${local}`)
      }
      return
    }
    if (action.kind === "remove") {
      await removeConfiguredServer(runtimeConfig, config, projectRoot, scope, action.name, options, { configPath, userDataRoot: directories.userDataRoot })
      return
    }
    if (action.kind === "enabled") {
      await setServerEnabled(runtimeConfig, config, projectRoot, scope, action.name, action.enabled)
      return
    }
    if (action.kind === "client") {
      await setServerClient(runtimeConfig, config, projectRoot, scope, action.name, action.client)
      return
    }
    if (action.kind === "describe") {
      await setServerDescription(runtimeConfig, config, projectRoot, scope, action.name, action.description)
      return
    }
    const effective = resolveMcpConfig(config, projectRoot)
    const servers = action.local ? effective.servers : config.servers
    if (action.kind === "login" && ownServer(servers, action.name) === undefined) {
      const names = Object.keys(servers).sort()
      throw new Error(`MCP server not found: ${action.name}. Configured servers: ${names.length > 0 ? names.join(", ") : "none"}`)
    }
    if (action.kind === "login" && action.askClientSecret) {
      const server = servers[action.name]
      if (server?.oauth?.client_id === undefined || server.url === undefined) throw new Error(`--client-secret requires oauth.client_id in the config of MCP server '${action.name}'`)
      await storeClientSecret(action.name, server.url, await readClientSecret(options), options, accountAuthDir(directories.userDataRoot))
    }
    const claudeEngine = launcher ? processClaudeEngine(accountEngineSession(accountAuthDir(directories.userDataRoot), launcher)) : undefined
    // Status lists the claude.ai connectors of the profile's Claude logins while the switch is on.
    const command = await commandRegistry(servers, config, action.kind === "status" && config.claude_ai_connectors ? options.claudeLogins : undefined, runtimeConfig, action.local ? projectRoot : "")
    const registry = command.registry
    const manager = (options.createManager ?? createMcpManager)({
      servers: registry,
      executionCwd: directories.executionCwd,
      authDir: accountAuthDir(directories.userDataRoot),
      ...(launcher ? { spawnOwned: launcher.spawnOwned } : {}),
      ...(claudeEngine ? { claudeEngine } : {}),
      ...command.managerOptions,
    })
    try {
      if (action.kind === "status") {
        await Promise.allSettled(manager.entries()
          .filter((entry) => entry.state.tag !== "disabled")
          .map((entry) => manager.acquire(entry.name)))
        const rows = manager.status()
        for (const row of rows) printStatusRow(row, registry[row.name], action.local ? effective.metadata[row.name] : undefined)
        if (rows.length === 0) console.log("No MCP servers configured.")
        if (rows.some((row) => row.status === "failed")) process.exitCode = 1
        return
      }
      const named = servers[action.name]
      const reason = mcpClientReason({ client: clientOf(named) })
      if (reason !== undefined) console.log(reason)
      const authorization = await manager.authorize(action.name)
      try {
        if (authorization.url === undefined) console.log(`${action.name} is already signed in.`)
        else {
          console.log(`Open this URL to authenticate ${action.name}:\n  ${authorization.url}\n\nWaiting for authorization...`)
          await openAuthorizationUrl(authorization.url)
        }
        await authorization.complete()
        await manager.credentialUpdated(action.name)
        console.log(`${action.name} authenticated.`)
      } finally {
        await authorization.close()
      }
    } finally {
      await manager.dispose()
      await claudeEngine?.dispose()
      await command.release()
    }
  } catch (error) {
    const hint = error instanceof McpRegistrationRefusedError ? `. ${MCP_REGISTRATION_HINT}` : ""
    console.error(`MCP command failed: ${error instanceof Error ? error.message : String(error)}${hint}`)
    process.exitCode = 1
  } finally {
    await runtimeConfig.dispose()
  }
}

/** Throws for a faulty configuration. A fault of the project's own settings file, which `settingsDir` holds, stops here
 *  only a command that uses the project's servers. A global removal, which edits every such file, refuses it itself. */
function requireReadableConfig({ status, projectStatus }: RuntimeConfigSnapshot, settingsDir: StartupDirectories["settingsDir"]): void {
  if (status.kind === "malformed") throw new Error("Invalid Flywheel configuration. Check the configuration and try again.")
  if (projectStatus?.kind === "malformed" && settingsDir !== undefined) throw new Error(`Invalid settings of this project. Check ${projectSettingsFile(settingsDir)} and try again.`)
}

/** The command's servers, with the connectors of the Claude logins that `claudeLogins` reads when it is given. The
 *  connectors keep the person's choices for `projectRoot`. `release` stops what reading them started. */
async function commandRegistry(servers: McpConfiguredServers, config: McpConfig, claudeLogins: RunMcpOptions["claudeLogins"], owner: RuntimeConfigOwner, projectRoot: string) {
  if (claudeLogins === undefined) return { registry: servers, managerOptions: {}, release: async () => {} }
  const logins = await claudeLogins(owner)
  const connectors = createMcpConnectors(async () => logins.logins)
  const registry: McpServerRegistry = withMcpConnectors({ servers, metadata: {} }, config, projectRoot, (await connectors.read()).connectors).servers
  return { registry, managerOptions: { connectors }, release: async () => { await connectors.stop(); await logins.dispose() } }
}

/** The client of one configured server, or nothing for a stdio server. */
function clientOf(server: McpServerConfig | undefined) {
  return server === undefined ? undefined : resolveMcpClient(server, process.env)?.choice
}

/** One status line, and for a server that connects through Claude or comes from claude.ai the reason on the next
 *  line. */
function printStatusRow(row: McpConnectionStatusRow, server: McpRegistryServer | undefined, source: McpServerSource | undefined): void {
  if (server !== undefined && isMcpConnector(server)) {
    console.log(`${row.name} [claude.ai, ${server.connector.identity}]: ${row.status}${row.status === "ready" ? ` (${row.toolCount} tools)` : ""}${row.error ? ` - ${row.error}` : ""}`)
    console.log(`  ${mcpClientReason({ source: { kind: "claude.ai", login: server.connector.identity }, status: row.status })}`)
    return
  }
  const label = source?.definitionScope ?? "global"
  const override = source?.definitionScope === "global" && source.enabledScope === "project" ? ", project enabled override" : ""
  const client = clientOf(server)
  const clientLabel = client === undefined ? "" : `, client: ${client.kind === "claude" ? "Claude" : "Flywheel"}`
  const signIn = row.status === "needs_auth" ? ` - sign in with: flywheel mcp login ${row.name}${label === "project" ? " --local" : ""}` : ""
  console.log(`${row.name} [${label}${override}${clientLabel}]: ${row.status}${row.status === "ready" ? ` (${row.toolCount} tools)` : ""}${row.error ? ` - ${row.error}` : ""}${signIn}`)
  const reason = mcpClientReason({ client })
  if (reason !== undefined) console.log(`  ${reason}`)
}

/** The servers that `scope` defines: the global ones, or the private choices of `projectRoot`. */
function scopeServers(config: McpConfig, scope: McpScope, projectRoot: string): { readonly [name: string]: McpProjectServer } {
  if (scope === "global") return config.servers
  return (Object.hasOwn(config.projects, projectRoot) ? config.projects[projectRoot]?.servers : undefined) ?? {}
}

/** The entry named `name`, never an inherited object member. */
function ownServer<T>(servers: { readonly [name: string]: T }, name: string): T | undefined {
  return Object.hasOwn(servers, name) ? servers[name] : undefined
}

/** The configuration that `scope` names, as a person reads it. */
function scopeLabel(scope: McpScope, projectRoot: string, currentRoot: string): string {
  if (scope === "global") return "global configuration"
  return projectRoot === currentRoot ? "project configuration" : `project configuration of ${projectRoot}`
}

/** The error for a name that the selected scope does not define, with the option that selects the scope that does. */
function notFoundInScope(config: McpConfig, scope: McpScope, projectRoot: string, name: string): Error {
  const other = scope === "global" ? ownServer(scopeServers(config, "project", projectRoot), name) : ownServer(config.servers, name)
  const hint = other === undefined ? "" : scope === "global" ? ". It is a server of this project: add --local" : ". It is a global server: remove --local to change it in all projects"
  return new Error(`MCP server not found in ${scopeLabel(scope, projectRoot, projectRoot)}: ${name}${hint}`)
}

/** `mcp enable` and `mcp disable`: the same change as the enabled actions of /mcp. In the project scope a global server
 *  gets an enabled-only override for this project. */
async function setServerEnabled(owner: RuntimeConfigOwner, config: McpConfig, projectRoot: string, scope: McpScope, name: string, enabled: boolean): Promise<void> {
  const selected = scope === "global" ? ownServer(config.servers, name) : ownServer(scopeServers(config, "project", projectRoot), name) ?? ownServer(config.servers, name)
  if (selected === undefined) throw notFoundInScope(config, scope, projectRoot, name)
  const result = await setMcpEnabled(owner, { projectRoot, server: name, scope, enabled, expected: mcpExpectedToken(config, projectRoot, name) })
  if (!result.ok) throw new Error(mcpMutationMessage(result))
  console.log(`${enabled ? "Enabled" : "Disabled"} MCP server '${name}' in ${scope === "global" ? "all projects" : "this project"}.`)
  const override = scope === "global" ? ownServer(scopeServers(config, "project", projectRoot), name) : undefined
  if (override !== undefined && override.enabled !== enabled) console.log(`This project keeps its own choice (${override.enabled ? "enabled" : "disabled"}). Add --local to change it.`)
  const warning = mcpMutationMessage(result)
  if (warning) console.warn(warning)
}

/** `mcp client`: the same change as "Use Claude as client" and "Use Flywheel as client" in /mcp, in the scope that
 *  defines the server. */
async function setServerClient(owner: RuntimeConfigOwner, config: McpConfig, projectRoot: string, scope: McpScope, name: string, client: "claude" | "flywheel"): Promise<void> {
  const selected = ownServer(scopeServers(config, scope, projectRoot), name)
  if (selected === undefined) throw notFoundInScope(config, scope, projectRoot, name)
  if (isMcpEnabledOverride(selected)) throw new Error(`In this project, '${name}' only turns the global server on or off. Remove --local to set the client of the global server.`)
  if (selected.url === undefined) throw new Error(`MCP server '${name}' is a stdio server. Only an HTTP server has a client.`)
  const result = await setMcpClient(owner, { projectRoot, server: name, scope, client, expected: mcpExpectedToken(config, projectRoot, name) }, process.env)
  if (!result.ok) throw new Error(mcpMutationMessage(result))
  console.log(`MCP server '${name}' uses ${client === "claude" ? "Claude" : "Flywheel"} as its client.`)
  const reason = mcpClientReason({ client: clientOf({ ...selected, client }) })
  if (reason !== undefined) console.log(reason)
  const warning = mcpMutationMessage(result)
  if (warning) console.warn(warning)
}

/** `mcp describe`: the text of a server in all projects, or in this project, which can also describe a global server. */
async function setServerDescription(owner: RuntimeConfigOwner, config: McpConfig, projectRoot: string, scope: McpScope, name: string, description: string): Promise<void> {
  const project = scopeServers(config, "project", projectRoot)
  if (ownServer(config.servers, name) === undefined && (scope === "global" || ownServer(project, name) === undefined)) throw notFoundInScope(config, scope, projectRoot, name)
  const result = await setMcpDescription(owner, { projectRoot, server: name, scope, description, expected: mcpExpectedToken(config, projectRoot, name) })
  if (!result.ok) throw new Error(mcpMutationMessage(result))
  console.log(`${description.trim() === "" ? "Removed your description of" : "Described"} MCP server '${name}' in ${scope === "global" ? "all projects" : "this project"}.`)
  if (scope === "global" && mcpDescriptionScope(config, projectRoot, name) === "project") console.log("This project keeps its own description. Add --local to change it.")
  const warning = mcpMutationMessage(result)
  if (warning) console.warn(warning)
}

/** One group of imported servers and the scope that receives them. */
interface ImportGroup {
  readonly scope: McpScope
  readonly projectRoot: string
  readonly servers: Readonly<NormalizedClaudeServers>
}

/** The groups of one import file, and the number of other projects whose servers a local import leaves out. */
interface ImportGroups {
  readonly groups: readonly ImportGroup[]
  readonly ignoredProjects: number
}

// The vendor import format loses enabled, client and scope. Machine setup
// sends the native definition and only the static headers from the store.
const MachineServerSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  server: McpServerConfigSchema,
  stored: Schema.optionalKey(Schema.Struct({ key: Schema.String, headers: Schema.Record(Schema.String, Schema.String) })),
})
export type MachineServer = typeof MachineServerSchema.Type

/** Never sign in to another server with the same name. A repeated setup
 *  can finish a sign-in it missed, but keeps the machine's settings. */
async function importMachineServer(owner: RuntimeConfigOwner, config: McpConfig, entry: MachineServer, projectRoot: string, options: RunMcpOptions, credentials: string): Promise<void> {
  const { name, server, stored } = entry
  if (Object.keys(splitSecretHeaders(name, server.headers ?? {}).secret).length) throw new Error("The MCP key has no address binding.")
  const existing = ownServer(config.servers, name)
  if (existing !== undefined && !isDeepStrictEqual(existing, server)) {
    console.log("flywheel-mcp kept")
    return
  }
  // A URL template can expand to a different destination on this machine.
  const url = stored && server.url && Redacted.value(resolveMcpTemplate(server.url, process.env))
  if (stored && (!url || credentialKey(name, url) !== stored.key)) throw new Error("The MCP key belongs to a different address.")
  if (existing === undefined) {
    const result = await addMcpServers(owner, [{ projectRoot, scope: "global", servers: { [name]: server } }])
    if (!result.ok) throw new Error(mcpMutationMessage(result))
  }
  let result = existing === undefined ? "copied" : "matched"
  if (stored && url && await addMissingMcpHeaders(credentials, name, url, stored.headers)) result = "copied"
  if (server.enabled && server.url !== undefined) {
    const engine = options.launcher && processClaudeEngine(accountEngineSession(credentials, options.launcher))
    const manager = (options.createManager ?? createMcpManager)({
      servers: { [name]: server }, authDir: credentials, executionCwd: projectRoot, ...(engine ? { claudeEngine: engine } : {}),
    })
    try {
      await manager.acquire(name).catch(() => {})
      const state = manager.status()[0]?.status
      if (state === "needs_auth") result = "login"
      else if (state !== "ready") result = "failed"
    } finally {
      await manager.dispose()
      await engine?.dispose()
    }
  }
  console.log(`flywheel-mcp ${result}`)
}

/** `mcp import`: adds the new names of every group, skips the names that exist in their scope, and states where each
 *  server went. The groups of one settings file are one publication. A settings file with a fault refuses the import
 *  before any file changes. */
async function importServers(owner: RuntimeConfigOwner, path: string, local: boolean, { userDataRoot, projectRoot: currentRoot }: Pick<StartupDirectories, "userDataRoot" | "projectRoot">, options: RunMcpOptions, credentials: string): Promise<void> {
  const file = path === "/dev/stdin" ? Bun.stdin : Bun.file(path)
  if (path !== "/dev/stdin" && !(await file.exists())) throw new Error(`MCP import file not found: ${path}`)
  let source: unknown
  try {
    source = await file.json()
  } catch {
    throw new Error("Invalid MCP import file: malformed JSON")
  }
  if (!local && isRecord(source) && source.flywheelServer !== undefined && source.mcpServers === undefined && source.projects === undefined) {
    const entry = Schema.decodeUnknownOption(MachineServerSchema, { onExcessProperty: "error" })(source.flywheelServer)
    if (entry._tag === "None") throw new Error("Invalid Flywheel server settings.")
    await importMachineServer(owner, configSection(owner.snapshot().config, mcpConfigSection), entry.value, currentRoot, options, credentials)
    return
  }
  const { groups, ignoredProjects } = importGroups(source, local, currentRoot)
  // Another project can have a settings file of its own, and only an owner of that project's settings knows it.
  const targets = groups.map((group) => {
    const folders = group.scope === "project" && group.projectRoot !== currentRoot ? foldersAt(userDataRoot, group.projectRoot) : undefined
    return { group, own: folders?.settingsDir === undefined ? undefined : folders }
  })
  // Every file is read before the first write. A fault found between two writes would end the import before it stores
  // the secret headers, and the next import skips the servers that are already there.
  await using owners = new AsyncDisposableStack()
  const destinations: { readonly owner: RuntimeConfigOwner; readonly groups: readonly ImportGroup[] }[] = []
  for (const members of Map.groupBy(targets, ({ own }) => own?.projectRoot).values()) {
    const own = members[0]?.own
    const destination = own === undefined ? owner : owners.adopt(
      await createRuntimeConfigOwner({ configPath: options.configPath, userDataRoot, project: own, watch: false }),
      (other) => other.dispose(),
    )
    requireReadableConfig(destination.snapshot(), own?.settingsDir)
    destinations.push({ owner: destination, groups: members.map(({ group }) => group) })
  }
  const added: Awaited<ReturnType<typeof addGroups>> = []
  for (const destination of destinations) added.push(...await addGroups(destination.owner, destination.groups))
  for (const group of added) {
    const label = scopeLabel(group.scope, group.projectRoot, currentRoot)
    if (group.added.length > 0) console.log(`Imported ${group.added.length} MCP server(s) into ${label}: ${group.added.map(([name]) => name).join(", ")}`)
    if (group.skipped.length > 0) console.log(`Skipped ${group.skipped.length} MCP server(s) that exist in ${label}: ${group.skipped.join(", ")}. To replace one, remove it first.`)
  }
  if (added.every((group) => group.added.length === 0 && group.skipped.length === 0)) console.log("The file has no MCP servers to import.")
  if (ignoredProjects > 0) console.log(`Did not import the servers of ${ignoredProjects} other project(s). Run the import without --local to import them into their projects.`)
  for (const warning of new Set(added.flatMap((group) => group.warning ?? []))) console.warn(warning)
  for (const group of added) {
    const flag = group.scope === "project" ? " --local" : ""
    const where = group.scope === "project" && group.projectRoot !== currentRoot ? ` in ${group.projectRoot}` : ""
    for (const [name, entry] of group.added) {
      if (entry.config.oauth?.client_id !== undefined) console.log(`'${name}' uses a pre-registered OAuth client. If the client has a secret, store it${where} with: flywheel mcp login ${name}${flag} --client-secret`)
      if (entry.config.url !== undefined && Object.keys(entry.secretHeaders).length > 0) await storeSecretHeaders(name, entry.config.url, entry.secretHeaders, options, credentials)
    }
  }
}

/** Adds the new names of the groups to what `owner` holds, and answers for each group which names were new. */
async function addGroups(owner: RuntimeConfigOwner, groups: readonly ImportGroup[]) {
  const config = configSection(owner.snapshot().config, mcpConfigSection)
  const added = groups.map((group) => {
    const existing = scopeServers(config, group.scope, group.projectRoot)
    const entries = Object.entries(group.servers)
    return { ...group, added: entries.filter(([name]) => ownServer(existing, name) === undefined), skipped: entries.flatMap(([name]) => ownServer(existing, name) === undefined ? [] : [name]) }
  })
  const result = await addMcpServers(owner, added.map((group) => ({
    scope: group.scope,
    projectRoot: group.projectRoot,
    servers: Object.fromEntries(group.added.map(([name, entry]) => [name, entry.config])),
  })))
  if (!result.ok) throw new Error(mcpMutationMessage(result))
  const warning = mcpMutationMessage(result)
  return added.map((group) => ({ ...group, warning }))
}

/** The groups of an import file. A `.mcp.json` file has `mcpServers`; a `~/.claude.json` file also has
 *  `projects.<root>.mcpServers`. Without `local`, the top-level servers are global and each project's servers belong to
 *  that project. With `local`, the top-level servers and the current project's servers belong to the current project,
 *  the project's server winning a shared name, and the servers of other projects are counted as ignored. */
function importGroups(source: unknown, local: boolean, currentRoot: string): ImportGroups {
  if (!isRecord(source)) throw new Error("Invalid MCP import file: expected an mcpServers object")
  const projects = isRecord(source.projects)
    ? Object.entries(source.projects).flatMap(([root, value]) => isRecord(value) && value.mcpServers !== undefined ? [{ root: importedProjectRoot(root), servers: normalizeClaudeMcp(value.mcpServers) }] : [])
    : []
  if (source.mcpServers === undefined && projects.length === 0) throw new Error("Invalid MCP import file: expected an mcpServers object")
  const top = source.mcpServers === undefined ? {} : normalizeClaudeMcp(source.mcpServers)
  if (!local) {
    const groups: ImportGroup[] = [{ scope: "global", projectRoot: currentRoot, servers: top }, ...projects.map(({ root, servers }): ImportGroup => ({ scope: "project", projectRoot: root, servers }))]
    return { groups, ignoredProjects: 0 }
  }
  const servers: NormalizedClaudeServers = { ...top }
  for (const project of projects) if (project.root === currentRoot) Object.assign(servers, project.servers)
  const groups: ImportGroup[] = [{ scope: "project", projectRoot: currentRoot, servers }]
  return { groups, ignoredProjects: projects.filter(({ root, servers: projectServers }) => root !== currentRoot && Object.keys(projectServers).length > 0).length }
}

/** A project key of `~/.claude.json` as Flywheel keys its project choices: the physical path, as the startup boundary
 *  selects a project root. A path that cannot be resolved keeps its spelling. */
function importedProjectRoot(root: string): string {
  try {
    return canonicalPathWithMissingTail(root)
  } catch {
    return root
  }
}

async function removeConfiguredServer(owner: RuntimeConfigOwner, config: McpConfig, projectRoot: string, scope: McpScope, name: string, options: RunMcpOptions, account: { readonly configPath: string; readonly userDataRoot: string }): Promise<void> {
  const selected = scope === "project" ? config.projects[projectRoot]?.servers[name] : config.servers[name]
  if (selected === undefined) throw new Error(`MCP server not found in ${scope} configuration: ${name}`)
  const expected = mcpExpectedToken(config, projectRoot, name)
  const override = isMcpEnabledOverride(selected)
  const confirmation = scope === "project" && override
    ? "Remove this project's enabled override? This restores the inherited global enabled state. Saved credentials are kept."
    : mcpRemovalConfirmation({ name, definitionScope: scope, hasGlobalFallback: config.servers[name] !== undefined }, projectNameOf(projectRoot)).message
  const answer = await (options.prompt ?? promptFromTerminal)(`${confirmation} [y/N] `)
  if (!/^(?:y|yes)$/i.test(answer.trim())) { console.log("MCP removal canceled."); return }
  const result = await removeMcpServer(owner, { projectRoot, server: name, scope, expected }, account)
  if (!result.ok) throw new Error(mcpMutationMessage(result))
  console.log(`Removed ${scope} MCP server '${name}'.${scope === "project" && override ? " Restored inherited enabled state." : ""} Saved credentials are kept.`)
  const warning = mcpMutationMessage(result)
  if (warning) console.warn(warning)
}

// Literal secret header values never reach flywheel.toml: they go to the 0600 credential store
// keyed by server name + URL, and the manager merges them back in at connect time.
export function splitSecretHeaders(
  name: string,
  headers: Readonly<StringDictionary>,
) {
  const safe: StringDictionary = {}
  const secret: StringDictionary = {}
  for (const [header, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER.test(header) || TEMPLATE_VALUE.test(value)) {
      safe[header] = value
      continue
    }
    if (CONTAINS_TEMPLATE.test(value)) throw new Error(`Sensitive MCP header '${header}' for '${name}' mixes literal text, or a :- default, with a \${VAR} template; use a single \${VAR} template (optionally after a scheme word like Bearer)`)
    secret[header] = value
  }
  return { safe, secret }
}

async function storeSecretHeaders(name: string, urlTemplate: string, secretHeaders: Readonly<StringDictionary>, options: RunMcpOptions, credentials: string): Promise<void> {
  await updateStoredCredential(name, urlTemplate, options, credentials, (existing) => ({
    ...existing,
    headers: {
      ...existing?.headers,
      ...Object.fromEntries(Object.entries(secretHeaders).map(([header, value]) => [header, Redacted.make(value)])),
    },
  }))
  const count = Object.keys(secretHeaders).length
  console.log(`Stored ${count} secret header${count === 1 ? "" : "s"} for '${name}' in the Flywheel credential store (kept out of flywheel.toml).`)
}

async function storeClientSecret(name: string, urlTemplate: string, clientSecret: Redacted.Redacted<string>, options: RunMcpOptions, credentials: string): Promise<void> {
  await updateStoredCredential(name, urlTemplate, options, credentials, (existing) => ({ ...existing, clientSecret }))
  console.log(`Stored the OAuth client secret for '${name}' in the Flywheel credential store (kept out of flywheel.toml).`)
}

async function updateStoredCredential(
  name: string,
  urlTemplate: string,
  options: RunMcpOptions,
  credentials: string,
  update: (existing: McpCredential | undefined) => McpCredential,
): Promise<void> {
  const url = Redacted.value(resolveMcpTemplate(urlTemplate, process.env))
  const store = options.credentialStore ?? createMcpCredentialStore(credentials)
  await store.save(name, url, update(store.get(name, url)))
}

// MCP_CLIENT_SECRET supplies the secret, so a scripted add needs no terminal.
// Other MCP clients read the same variable name.
async function readClientSecret(options: RunMcpOptions): Promise<Redacted.Redacted<string>> {
  const secret = process.env.MCP_CLIENT_SECRET ?? await (options.prompt ?? promptFromTerminal)("Enter the OAuth client secret: ")
  if (secret.trim().length === 0) throw new Error("The OAuth client secret is empty")
  return Redacted.make(secret.trim())
}

function promptFromTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => {
    rl.once("close", () => resolve(""))
    rl.question(question, (answer) => {
      resolve(answer)
      rl.close()
    })
  })
}

interface NormalizedClaudeServer {
  readonly config: McpServerConfig
  readonly secretHeaders: StringDictionary
}

function normalizeClaudeMcp(mcpServers: unknown): Readonly<NormalizedClaudeServers> {
  if (!isRecord(mcpServers)) throw new Error("Invalid MCP import file: expected an mcpServers object")
  const servers: NormalizedClaudeServers = {}
  for (const [name, value] of Object.entries(mcpServers)) {
    if (!name) throw new Error("Invalid MCP import file: a server name is empty")
    if (!isRecord(value)) throw new Error(`Invalid .mcp.json server: ${name}`)
    const command = typeof value.command === "string" && value.command.length > 0 ? value.command : undefined
    const url = typeof value.url === "string" && value.url.length > 0 ? value.url : undefined
    if ((command === undefined) === (url === undefined)) throw new Error(`Invalid .mcp.json server '${name}': specify exactly one of command or url`)
    if (command !== undefined && (value.headers !== undefined || value.url !== undefined)) throw new Error(`Invalid stdio fields for MCP server '${name}'`)
    if (url !== undefined && (value.command !== undefined || value.args !== undefined || value.env !== undefined)) throw new Error(`Invalid HTTP fields for MCP server '${name}'`)
    if (command !== undefined) {
      const args = value.args === undefined ? [] : value.args
      const env = value.env === undefined ? {} : value.env
      if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) throw new Error(`Invalid args for MCP server '${name}'`)
      if (!stringRecord(env)) throw new Error(`Invalid env for MCP server '${name}'`)
      servers[name] = { config: { command, args, env, enabled: true }, secretHeaders: {} }
      continue
    }
    const headers = value.headers === undefined ? {} : value.headers
    if (!stringRecord(headers)) throw new Error(`Invalid headers for MCP server '${name}'`)
    if (url === undefined) throw new Error(`Invalid MCP server URL: ${name}`)
    const split = splitSecretHeaders(name, headers)
    const oauth = claudeOAuthClient(name, value.oauth)
    servers[name] = { config: { url, headers: split.safe, ...(oauth === undefined ? {} : { oauth }), enabled: true }, secretHeaders: split.secret }
  }
  return servers
}

// A `.mcp.json` file keeps a pre-registered client as `oauth: { clientId, callbackPort }`
// and its secret elsewhere, such as the system keychain, which an import cannot read.
function claudeOAuthClient(name: string, value: unknown): McpServerConfig["oauth"] {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(`Invalid oauth for MCP server '${name}'`)
  const { clientId, callbackPort } = value
  if (clientId !== undefined && (typeof clientId !== "string" || clientId.length === 0)) throw new Error(`Invalid oauth.clientId for MCP server '${name}'`)
  if (callbackPort !== undefined && (typeof callbackPort !== "number" || !Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535)) throw new Error(`Invalid oauth.callbackPort for MCP server '${name}'`)
  if (clientId === undefined && callbackPort === undefined) return undefined
  return { ...(clientId === undefined ? {} : { client_id: clientId }), ...(callbackPort === undefined ? {} : { callback_port: callbackPort }) }
}

function stringRecord(value: unknown): value is StringDictionary {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string")
}

function isRecord(value: unknown): value is UnknownDictionary {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
