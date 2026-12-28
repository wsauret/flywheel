import type { ClaudeLoginEngines } from "../../../infra/providers/claude-engine.js"
import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { accountAuthDir } from "../../../infra/platform/files/paths.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import type { McpStatusRow } from "../../../protocol/modules/mcp.js"
import type { ModuleServiceInstance, PortableModuleServices } from "../../app-service/executor/execution/module-service-host.js"
import { configSection } from "../../config/schema/config-section.js"
import type { ConfigMutationResult, RuntimeConfigSnapshot } from "../../config/runtime-config-owner.js"
import { createMcpAuthenticationService, type McpAuthenticationService } from "./oauth/authentication.js"
import { liveMcpCredentials } from "./oauth/credentials.js"
import { accountEngineSession, processClaudeEngine } from "./claude-engine/claude-engine.js"
import { resolveMcpClient } from "./clients.js"
import { isMcpConnector, mcpConfigSection, mcpDescriptionScope, resolveMcpConfig, withMcpConnectors, type McpConfig, type McpConnectorServer, type McpRegistry } from "./config.js"
import { mcpExpectedToken, removeMcpServer, setMcpClaudeAiConnectors, setMcpClient, setMcpDescription, setMcpEnabled, type McpSelectedMutation } from "./config-mutation.js"
import { createMcpConnectors } from "./claude-engine/connectors.js"
import { createMcpManager } from "./manager/manager.js"
import { connectionFingerprint, serverBinding } from "./manager/registry-owner.js"
import { serverNamespace } from "./manager/server-namespace.js"
import type { McpServerText } from "./connection.js"
import type { McpManager, McpManagerOptions, McpPorts } from "./manager-types.js"

const log = Log.create({ service: "mcp" })

/** The module's one process-scoped service: the connection manager over the
 *  configured servers, the ports a runner's code projection reaches through
 *  the module's handle, and the interactive reauthentication the protocol
 *  mutation drives. The manager follows the `[mcp]` section and the live
 *  selection: a section edit replaces the connections, and turning the module
 *  off disconnects every server until it is turned on again (ARCH-STRUCTURE-026). The
 *  service is portable, so a headless run, the agents of its workflows, and its
 *  subagents reach the same servers as an interactive session. */
export interface McpService extends ModuleServiceInstance {
  readonly manager: McpManager
  readonly ports: McpPorts
  readonly authentication: McpAuthenticationService
  status(): readonly McpStatusRow[]
  /** Whether the person turned claude.ai connectors on, in the applied config. */
  claudeAiConnectors(): boolean
  /** Starts a fresh call engine for one claude.ai connector, reads the connectors again, applies the list, and
   *  starts a new connection attempt of the connector, also when the list did not change. */
  reconnectConnector(name: string): Promise<void>
  /** Settles every first connection attempt, each bounded by the startup
   *  deadline, and names each server that needs a sign-in or failed with the
   *  `flywheel mcp` verb that repairs it. It never starts a sign-in. */
  settleStartup(): Promise<readonly string[]>
  subscribe(listener: () => void): () => void
  setEnabled(request: Omit<McpSelectedMutation, "projectRoot"> & { readonly enabled: boolean }): Promise<ConfigMutationResult>
  setClient(request: Omit<McpSelectedMutation, "projectRoot"> & { readonly client: "flywheel" | "claude" }): Promise<ConfigMutationResult>
  /** Changes the text that the server's row shows, in the scope that holds it. */
  setDescription(request: Omit<McpSelectedMutation, "projectRoot" | "scope"> & { readonly description: string }): Promise<ConfigMutationResult>
  setClaudeAiConnectors(enabled: boolean): Promise<ConfigMutationResult>
  remove(request: Omit<McpSelectedMutation, "projectRoot">): Promise<ConfigMutationResult>
}

export const mcpService = moduleServiceHandle<McpService>("mcp")

/** The Claude provider module's service, as far as the MCP module reads it: the Claude logins of the resolved auth
 *  profile, which carry no token. Absent while that module was never on. */
export const CLAUDE_PROVIDER_MODULE_ID = "provider-claude-agent-sdk"
export const claudeLoginEngines = moduleServiceHandle<ClaudeLoginEngines>(CLAUDE_PROVIDER_MODULE_ID)

/** The configuration in force and the servers that it gives this project, none while the module is off. */
interface AppliedMcp {
  readonly config: McpConfig
  readonly registry: McpRegistry
}

export function createMcpService(services: PortableModuleServices, options: Pick<McpManagerOptions, "connect" | "claudeEngine" | "connectors"> = {}): McpService {
  const projectRoot = services.directories.projectRoot
  /** The connectors of the last applied read, by server name. Empty while the switch is off. */
  let connectorList: { readonly [name: string]: McpConnectorServer["connector"] } = {}
  /** The login keys of the last applied read, so a selection change sees that the Claude logins changed. */
  let readLogins = ""
  /** Whether the applied registry was built with the switch on, so a later edit knows that the switch turned on. */
  let connectorsApplied = false
  /** Counts the reads, so only the newest read applies, and none after the switch turned off. */
  let readGeneration = 0
  let latestRead: Promise<void> = Promise.resolve()
  let replacing = false
  const applications = createOrderedLane()
  const listeners = new Set<() => void>()
  const authDir = accountAuthDir(services.directories.userDataRoot)
  const claudeEngine = options.claudeEngine ?? processClaudeEngine(accountEngineSession(authDir, services.launcher))
  const claudeLogins = async () => await services.modules.get(claudeLoginEngines)?.logins() ?? []
  const connectors = options.connectors ?? createMcpConnectors(claudeLogins)
  const formApplied = (config: McpConfig, enabled: boolean): AppliedMcp => ({
    config,
    registry: enabled ? withMcpConnectors(resolveMcpConfig(config, projectRoot), config, projectRoot, config.claude_ai_connectors ? connectorList : {}) : { servers: {}, metadata: {} },
  })
  // It changes in the step in which the manager takes its servers, so every join of the two is of one moment.
  let applied = formApplied(configSection(services.config.snapshot().config, mcpConfigSection), services.enabled())
  const credentials = liveMcpCredentials(authDir, (name) => {
    void manager.credentialUpdated(name).catch(() => {
      // The manager publishes a failed connection, including another refusal.
    })
  })
  const manager = createMcpManager({
    servers: applied.registry.servers,
    executionCwd: services.directories.executionCwd,
    authDir,
    credentialStore: credentials.store,
    log: (message, fields) => log.info(message, fields),
    spawnOwned: services.launcher.spawnOwned,
    ...options,
    claudeEngine,
    connectors,
  })
  const observe = (): readonly McpStatusRow[] => {
    const { config, registry: { servers, metadata } } = applied
    return Object.freeze(manager.status().map((row) => {
      // SAFETY: The applied registry is the one that the manager holds, including retained rows after refusal.
      const server = servers[row.name]!
      // SAFETY: As above, every server of the applied registry has its metadata.
      const source = metadata[row.name]!
      if (isMcpConnector(server)) {
        return Object.freeze({ ...row, ...source, expected: mcpExpectedToken(config, projectRoot, row.name, "connectors"), source: { kind: "claude.ai" as const, login: server.connector.identity } })
      }
      const client = resolveMcpClient(server, process.env)?.choice
      return Object.freeze({
        ...row,
        ...source,
        expected: mcpExpectedToken(config, projectRoot, row.name),
        ...(client === undefined ? {} : { client }),
      })
    }))
  }
  const isConnectorServer = (name: string): boolean => {
    const server = applied.registry.servers[name]
    return server !== undefined && isMcpConnector(server)
  }
  let status = observe()
  /** What each server of the manager said of itself when it last connected, and the settings of that connection. A
   *  server that reconnects keeps its text; one whose settings changed can be another server, so it starts without. */
  let said: ReadonlyMap<string, { readonly settings: string; readonly text: McpServerText }> = new Map()
  const readTools = () => {
    const { servers, metadata } = applied.registry
    said = new Map(manager.entries().flatMap(({ name, state }) => {
      // SAFETY: The applied registry is the one that the manager holds.
      const settings = connectionFingerprint(servers[name]!)
      if (state.tag === "ready") {
        const { title, description, instructions } = state.connection
        return [[name, { settings, text: { title, description, instructions } }] as const]
      }
      const last = said.get(name)
      return last?.settings === settings ? [[name, last] as const] : []
    }))
    const namespaces = manager.servers().map((name) => serverNamespace(name, metadata[name]?.description, said.get(name)?.text))
    const hits = manager.tools()
    return { namespaces, hits, fingerprint: JSON.stringify([namespaces, hits]) }
  }
  // Scripts read the lists and their generation from this one value. A publication that leaves the namespaces, with
  // their text, and the tool lists equal keeps it.
  let tools = { ...readTools(), generation: 0 }
  const advanceTools = (): void => {
    const next = readTools()
    if (next.fingerprint !== tools.fingerprint) tools = { ...next, generation: tools.generation + 1 }
  }
  const publish = (): void => {
    status = observe()
    credentials.follow(status.flatMap((row) => row.status === "needs_auth" && !row.source ? [row.name] : []))
    advanceTools()
    for (const listener of listeners) listener()
  }
  // A held replacement defers the status publication, but the ports already serve the changed lists.
  const stopManager = manager.subscribe(() => { if (replacing) advanceTools(); else publish() })
  /** Applies `source` to the manager with the connectors of the last read. A switch that is off stops every
   *  connector engine and forgets the list. */
  const apply = async (source: McpConfig, enabled: boolean): Promise<void> => {
    const connectorsOn = enabled && source.claude_ai_connectors
    if (!connectorsOn) {
      readGeneration += 1
      connectorList = {}
      readLogins = ""
    }
    connectorsApplied = connectorsOn
    replacing = true
    try {
      const next = formApplied(source, enabled)
      await manager.replaceServers(next.registry.servers, () => { applied = next })
    } finally {
      replacing = false
      publish()
      // The connectors' connections closed with the replaced registry; this stops what a read still holds.
      if (!connectorsOn) await connectors.stop()
    }
  }
  /** Reads the connectors outside the application lane, so an edit of the section never waits for the engines, and
   *  applies the list when the read is still the newest and the switch is still on. The read's hold of the call
   *  engines ends once the manager's connections hold what they use, and after `afterApply`, whose connections
   *  then reuse the engines that the read started. */
  const readConnectors = (afterApply?: () => Promise<void>): Promise<void> => {
    const generation = ++readGeneration
    const run = (async () => {
      const read = await connectors.read()
      try {
        await applications.run(async () => {
          if (generation !== readGeneration || !connectorsApplied) return
          connectorList = read.connectors
          readLogins = read.logins.join("\0")
          await apply(applied.config, services.enabled())
        })
        await afterApply?.()
      } finally {
        await read.release()
      }
    })()
    latestRead = run.catch(() => {})
    return run
  }
  /** Applies one edit of the section or of the module selection. The list is read when the switch turns on, and
   *  while it stays on, again when the Claude logins changed, such as when the Claude provider module turned off. */
  const follow = (snapshot: RuntimeConfigSnapshot, enabled: boolean, selection: boolean): Promise<void> => applications.run(async () => {
    const wasOn = connectorsApplied
    await apply(configSection(snapshot.config, mcpConfigSection), enabled)
    if (!connectorsApplied) return
    if (!wasOn || (selection && (await claudeLogins()).map((login) => login.key).join("\0") !== readLogins)) void readConnectors()
  })
  const unsubscribe = [
    services.config.subscribe(mcpConfigSection, (snapshot) => follow(snapshot, services.enabled(), false)),
    services.onSelectionChanged(() => follow(services.config.snapshot(), services.enabled(), true)),
  ]
  return {
    manager,
    ports: { namespaces: () => tools.namespaces, tools: () => tools.hits, call: manager.call, toolsGeneration: () => tools.generation,
      binding: (name) => {
        const server = applied.registry.servers[name]
        return server && serverBinding(server)
      },
    },
    authentication: createMcpAuthenticationService({ manager, launcher: services.launcher }),
    status: () => status,
    claudeAiConnectors: () => applied.config.claude_ai_connectors,
    async reconnectConnector(name) {
      await connectors.restart(name)
      const reconnect = () => manager.credentialUpdated(name)
      await (connectorsApplied ? readConnectors(reconnect) : reconnect())
    },
    start() {
      // The list is read when the service starts with the switch on, once the Claude provider's service exists; the
      // configured servers connect meanwhile.
      connectorsApplied = services.enabled() && applied.config.claude_ai_connectors
      if (connectorsApplied) void readConnectors()
    },
    async settleStartup() {
      // An edit that is still applying can start a read.
      await applications.settled()
      await latestRead
      await Promise.allSettled(manager.entries().flatMap(({ name, state }) => state.tag === "pending" ? [manager.acquire(name)] : []))
      return status.flatMap((row) => {
        const local = row.definitionScope === "project" ? " --local" : ""
        if (row.source !== undefined && row.status === "needs_auth") return [`claude.ai connector '${row.name}' needs a sign-in. Sign in to it at claude.ai.`]
        if (row.status === "needs_auth") return [`MCP server '${row.name}' needs authentication. Run \`flywheel mcp login ${row.name}${local}\` to sign in.`]
        if (row.status === "failed") return [`MCP server '${row.name}' failed to connect. Run \`flywheel mcp status${local}\` to inspect it.`]
        return []
      })
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    setEnabled: (request) => setMcpEnabled(services.config, { ...request, projectRoot, connector: isConnectorServer(request.server) }),
    setClient: (request) => setMcpClient(services.config, { ...request, projectRoot }, process.env),
    setDescription: (request) => setMcpDescription(services.config, { ...request, projectRoot, scope: mcpDescriptionScope(applied.config, projectRoot, request.server) }),
    setClaudeAiConnectors: (enabled) => setMcpClaudeAiConnectors(services.config, enabled),
    remove: (request) => removeMcpServer(services.config, { ...request, projectRoot }, { userDataRoot: services.directories.userDataRoot }),
    async dispose() {
      await Promise.all(unsubscribe.map((stop) => stop()))
      readGeneration += 1
      await applications.settled()
      stopManager()
      credentials.follow([])
      listeners.clear()
      await manager.dispose()
      await Promise.all([claudeEngine.dispose(), connectors.stop()])
    },
  }
}
