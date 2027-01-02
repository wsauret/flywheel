import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { accountAuthDir } from "../../../../../src/infra/platform/files/paths.js"
import type { ModuleProtocolServices } from "../../../../../src/orchestration/app-service/module-protocol-host.js"
import type { ModuleProcessServices } from "../../../../../src/orchestration/app-service/executor/execution/module-service-host.js"
import type { LauncherScope } from "../../../../../src/infra/process-supervisor.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { ConfigWriteError } from "../../../../../src/orchestration/config/writer.js"
import type { McpConnection } from "../../../../../src/orchestration/modules/mcp/connection.js"
import { McpNeedsAuthError, McpRegistrationRefusedError, McpSignInPortBusyError } from "../../../../../src/orchestration/modules/mcp/errors.js"
import { createMcpManager } from "../../../../../src/orchestration/modules/mcp/manager/manager.js"
import type { McpManager } from "../../../../../src/orchestration/modules/mcp/manager-types.js"
import { createMcpProtocol } from "../../../../../src/orchestration/modules/mcp/protocol.js"
import { createMcpService, type McpService } from "../../../../../src/orchestration/modules/mcp/service.js"
import { mcpClientAction, mcpClientDetail, mcpClientReason, mcpCursor, mcpDomain, mcpEnabledAction, mcpRepairAction, mcpProjectEnabledAction, mcpRemovable, mcpRemovalConfirmation, mcpProtocol, mcpScopeDetail, type McpStatusRow } from "../../../../../src/protocol/modules/mcp.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { testDirectories, temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { fakeManager, fakeSessionStore } from "../../app-service/app-service-doubles.js"
import type { DomainReader } from "../../../../../src/protocol/protocol-module.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { moduleProcessServices } from "../../../../helpers/module-kernel.js"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"

// The account credential directory the composition root publishes. It resolves
// under the isolated test account home, so no case reads real credentials.
const AUTH_DIR = accountAuthDir(testDirectories(process.cwd()).userDataRoot)
const temporary = temporaryDirectories()
const globalMetadata = { definitionScope: "global", enabledScope: "global", enabled: true, hasGlobalFallback: false, expected: "test-expectation" } as const

function readMcp(rows: readonly McpStatusRow[]): DomainReader {
  return moduleDomainReader((domain) => domain.domain === mcpDomain.domain ? { servers: rows, claudeAiConnectors: false } : undefined)
}

/** The protocol runtime over one manager, with the module on or off. */
function protocolOver(manager: McpManager, options: { readonly enabled?: boolean; readonly authenticate?: (server: string) => Promise<void>; readonly service?: McpService } = {}) {
  const patches: RuntimeUiPatchInput[] = []
  const service: McpService = options.service ?? {
    manager,
    ports: { namespaces: () => [], tools: manager.tools, call: manager.call, toolsGeneration: () => 0, binding: (server) => server },
    authentication: { authenticate: options.authenticate ?? (async () => {}) },
    status: () => manager.status().map((row) => ({ ...row, ...globalMetadata })),
    claudeAiConnectors: () => false,
    reconnectConnector: async () => {},
    settleStartup: async () => [],
    subscribe: manager.subscribe,
    setEnabled: async () => { throw new Error("status fixture does not mutate") },
    setClient: async () => { throw new Error("status fixture does not mutate") },
    setDescription: async () => { throw new Error("status fixture does not mutate") },
    setClaudeAiConnectors: async () => { throw new Error("status fixture does not mutate") },
    remove: async () => { throw new Error("status fixture does not mutate") },
    dispose: () => manager.dispose(),
  }
  const reader = asAsyncEventReadSurface(inMemoryEventReader([]))
  const services: ModuleProtocolServices = {
    eventStore: reader,
    eventWriter: refusingEventWriter({ pruneSupersededEvents: async () => 0 }),
    projectionReader: reader,
    manager: fakeManager(),
    sessionStore: fakeSessionStore(new Map()),
    definitions: repoDefinitions(),
    onStored: () => () => {}, onSelectionChanged: () => () => {},
    publish: (input) => { patches.push(input); return { ...input, position: patches.length, prevPosition: patches.length - 1 } },
    snapshotPosition: () => 37,
    hasLiveSession: () => false,
    backgroundQuery: async () => { throw new Error("Unexpected background query") },
    background: async () => { throw new Error("The MCP domain reads no background history") },
    modules: composeModuleServices([["mcp", service]]),
    enabled: () => options.enabled ?? true,
    interruptSession: async () => false,
  }
  return { runtime: createMcpProtocol(services), patches }
}

describe("MCP protocol runtime", () => {
  test("publishes the whole redacted server list on every transition and ignores stale callbacks", async () => {
    let closeCallback = (): void => {}
    const connection: McpConnection = {
      instructions: undefined,
      tools: () => [{ server: "work", name: "search", description: "", inputSchema: {}, annotations: {} }],
      callTool: async () => ({ content: [], isError: false }),
      onClose: (callback) => { closeCallback = callback },
      onToolsChanged: () => {},
      close: async () => {},
    }
    const manager = createMcpManager({
      executionCwd: "/scratch",
      authDir: AUTH_DIR,
      servers: { work: { command: "server", args: [], env: {}, enabled: true } },
      connect: async () => connection,
    })
    const { runtime, patches } = protocolOver(manager)
    await manager.acquire("work")
    expect(await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })).toEqual({ servers: [{ name: "work", status: "ready", toolCount: 1, ...globalMetadata }], claudeAiConnectors: false, snapshotPosition: 37 })
    expect(patches).toContainEqual({ cursor: mcpCursor(), payload: { kind: "mcp.changed", servers: [{ name: "work", status: "ready", toolCount: 1, ...globalMetadata }], claudeAiConnectors: false } })
    closeCallback()
    const count = patches.length
    closeCallback()
    expect(patches).toHaveLength(count)
    await manager.replaceServers({})
    // A bare manager notifies at the handoff start and at the empty registry; the service holds both as one.
    expect(patches).toHaveLength(count + 2)
    expect(patches.at(-1)).toEqual({ cursor: mcpCursor(), payload: { kind: "mcp.changed", servers: [], claudeAiConnectors: false } })
    expect(await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })).toEqual({ servers: [], claudeAiConnectors: false, snapshotPosition: 37 })
    runtime.dispose()
    await manager.dispose()
  })

  test("answers empty and refuses reauthentication while the module is off", async () => {
    const manager = createMcpManager({ executionCwd: "/scratch", authDir: AUTH_DIR, servers: { work: { url: "https://mcp.example", headers: {}, enabled: false } } })
    const { runtime, patches } = protocolOver(manager, { enabled: false })
    expect((await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })).servers).toEqual([])
    expect(await runtime.mutate["mcp.authenticate"]({ type: "mcp.authenticate", server: "work" })).toEqual({ ok: false, error: "MCP servers are off" })
    expect(await runtime.mutate["mcp.reconnect"]({ type: "mcp.reconnect", server: "work" })).toEqual({ ok: false, error: "MCP servers are off" })
    expect(await runtime.mutate["mcp.remove"]({ type: "mcp.remove", server: "work", scope: "global", expected: "test" })).toEqual({ ok: false, error: "MCP servers are off" })
    expect(await runtime.mutate["mcp.setEnabled"]({ type: "mcp.setEnabled", server: "work", scope: "project", enabled: false, expected: "test" })).toEqual({ ok: false, error: "MCP servers are off" })
    expect(patches).toEqual([])
    runtime.dispose()
    await manager.dispose()
  })

  test("runs the closed reauthentication and answers a failure without its cause", async () => {
    const manager = createMcpManager({ executionCwd: "/scratch", authDir: AUTH_DIR, servers: {} })
    let failure: Error | undefined
    const authenticated: string[] = []
    const { runtime } = protocolOver(manager, { authenticate: async (server) => { if (failure !== undefined) throw failure; authenticated.push(server) } })
    expect(await runtime.mutate["mcp.authenticate"]({ type: "mcp.authenticate", server: "work" })).toEqual({ ok: true })
    expect(authenticated).toEqual(["work"])
    failure = new Error("https://provider.example/?token=secret")
    expect(await runtime.mutate["mcp.authenticate"]({ type: "mcp.authenticate", server: "work" })).toEqual({ ok: false, error: "MCP authentication failed. Try again." })
    failure = new McpRegistrationRefusedError("work", { cause: new Error("https://provider.example/register") })
    expect(await runtime.mutate["mcp.authenticate"]({ type: "mcp.authenticate", server: "work" })).toEqual({ ok: false, error: "MCP authentication failed. This server may accept only approved apps. You can try Use Claude as client." })
    failure = new McpSignInPortBusyError(3118)
    expect(await runtime.mutate["mcp.authenticate"]({ type: "mcp.authenticate", server: "work" })).toEqual({ ok: false, error: "Another sign-in is using local port 3118. Finish or cancel it, then try again." })
    runtime.dispose()
    await manager.dispose()
  })

  test("reconnects only the named failed server and answers each failure without its cause", async () => {
    const rawFailure = "https://private.example/mcp?token=query-token Authorization: authorization-secret command-secret env-secret"
    const ready = (): McpConnection => ({ instructions: undefined, tools: () => [], callTool: async () => ({ content: [], isError: false }), onClose: () => {}, onToolsChanged: () => {}, close: async () => {} })
    let closeStuck = (): void => {}
    let steadyCloses = 0
    const outcomes = new Map<string, () => McpConnection>([
      ["work", () => { throw new Error(rawFailure) }],
      ["other", () => { throw new Error(rawFailure) }],
      ["steady", () => ({ ...ready(), close: async () => { steadyCloses++ } })],
      // A connection whose close rejects leaves its server failed without a safe retry.
      ["stuck", () => ({ ...ready(), onClose(callback) { closeStuck = callback }, close: async () => { throw new Error(rawFailure) } })],
    ])
    const connects = new Map<string, number>()
    const command = { command: "command-secret", args: [], env: { TOKEN: "env-secret" }, enabled: true }
    const manager = createMcpManager({
      executionCwd: "/scratch",
      authDir: AUTH_DIR,
      servers: { work: command, other: command, steady: command, stuck: command },
      connect: async ({ server }) => { connects.set(server, (connects.get(server) ?? 0) + 1); return outcomes.get(server)!() },
    })
    const { runtime, patches } = protocolOver(manager)
    const reconnect = (server: string) => runtime.mutate["mcp.reconnect"]({ type: "mcp.reconnect", server })
    const statuses = () => Object.fromEntries(manager.status().map((row) => [row.name, row.status]))
    await expect(manager.acquire("work")).rejects.toThrow("query-token")
    await expect(manager.acquire("other")).rejects.toThrow("query-token")
    await manager.acquire("steady")
    await manager.acquire("stuck")
    closeStuck()
    await expect(manager.acquire("stuck")).rejects.toThrow("MCP attempt retirement failed")
    const before = new Map(connects)
    const attemptsSince = (server: string) => (connects.get(server) ?? 0) - (before.get(server) ?? 0)
    try {
      const snapshot = await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })
      const failedWork = {
        name: "work",
        status: "failed",
        toolCount: 0,
        error: "Connection failed. Check the server settings and try again.",
        errorCode: "connection_failed",
        ...globalMetadata,
      } satisfies McpStatusRow
      expect(snapshot.servers.filter((row) => row.name === "work")).toEqual([failedWork])
      expect(patches).toContainEqual({
        cursor: mcpCursor(),
        payload: { kind: "mcp.changed", servers: expect.arrayContaining([failedWork]), claudeAiConnectors: false },
      })
      const published = JSON.stringify(patches)
      const serialized = JSON.stringify(snapshot)
      for (const sentinel of ["query-token", "authorization-secret", "command-secret", "env-secret"]) {
        expect(serialized).not.toContain(sentinel)
        expect(published).not.toContain(sentinel)
      }
      expect(await reconnect("work")).toEqual({ ok: false, error: "work could not connect. Check the server settings and try again." })
      outcomes.set("work", () => { throw new McpNeedsAuthError("work") })
      expect(await reconnect("work")).toEqual({ ok: false, error: "work needs authentication. Authenticate it to connect." })
      outcomes.set("other", ready)
      expect(await reconnect("other")).toEqual({ ok: true })
      expect(await reconnect("stuck")).toEqual({ ok: false, error: "stuck cannot reconnect because its last connection did not close. Restart Flywheel to reconnect it." })
      expect(["work", "other", "steady", "stuck"].map(attemptsSince)).toEqual([2, 1, 0, 0])
      expect(steadyCloses).toBe(0)
      expect(statuses()).toEqual({ work: "needs_auth", other: "ready", steady: "ready", stuck: "failed" })
    } finally {
      runtime.dispose()
      await expect(manager.dispose()).rejects.toThrow("MCP manager disposal failed")
    }
  })

  test("scoped mutations settle real persistence, patches and attention without exposing configuration", async () => {
    const configPath = join(temporary("mcp-protocol-"), "flywheel.toml")
    const projectRoot = "/scratch/selected-private-project"
    writeFileSync(configPath, `[mcp.servers.work]\ncommand = "command-secret"\nenv = { TOKEN = "env-secret" }\n[mcp.servers.other]\ncommand = "other"\n[mcp.servers.local]\ncommand = "inherited-secret"\n[mcp.projects."${projectRoot}".servers.local]\nurl = "https://private.example/endpoint"\nheaders = { KEY = "header-secret" }\nenabled = false\n[mcp.projects."/scratch/other-private-project".servers.hidden]\ncommand = "hidden-secret"\nenabled = false\n`)
    const owner = await createRuntimeConfigOwner({ configPath, watch: false })
    const config: ModuleProcessServices["config"] = owner
    const launcher: LauncherScope = { ...refusingLauncher, spawnOwned: () => { throw new Error("no process launches") } }
    const enabled: ModuleProcessServices["enabled"] = () => true
    const onSelectionChanged: ModuleProcessServices["onSelectionChanged"] = () => () => {}
    const services = moduleProcessServices({ config, directories: { ...testDirectories(process.cwd()), ...projectFolders(projectRoot) }, enabled, onSelectionChanged, launcher })
    const service = createMcpService(services, { connect: async () => { throw new Error("private-connection-failure") } })
    const { runtime, patches } = protocolOver(service.manager, { service })
    try {
      await expect(service.manager.acquire("work")).rejects.toThrow("private")
      await expect(service.manager.acquire("other")).rejects.toThrow("private")
      const before = await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })
      expect(mcpProtocol.rows.intro(readMcp(before.servers))?.[0]?.value).toBe("2 need attention")
      const row = before.servers.find((current) => current.name === "work")!
      const response = await runtime.mutate["mcp.setEnabled"]({ type: "mcp.setEnabled", server: row.name, scope: "project", enabled: false, expected: row.expected })
      expect(response).toEqual({ ok: true })
      const after = await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })
      expect(after.servers.find((current) => current.name === "work")).toMatchObject({ definitionScope: "global", enabledScope: "project", enabled: false, status: "disabled" })
      expect(mcpProtocol.rows.intro(readMcp(after.servers))?.[0]?.value).toBe("1 needs attention")
      expect(mcpProtocol.rows.status(readMcp(after.servers))?.[0]?.value).toBe("1 of 3 needs attention")
      const saved = readFileSync(configPath, "utf8")
      expect(await runtime.mutate["mcp.remove"]({ type: "mcp.remove", server: row.name, scope: "global", expected: row.expected })).toEqual({ ok: false, error: "MCP settings changed. Review the current server and try again." })
      expect(readFileSync(configPath, "utf8")).toBe(saved)
      const disabled = after.servers.find((current) => current.name === "work")!
      expect(await runtime.mutate["mcp.remove"]({ type: "mcp.remove", server: disabled.name, scope: disabled.definitionScope, expected: disabled.expected })).toEqual({ ok: true })
      const removed = await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })
      expect(removed.servers.map((current) => current.name)).toEqual(["other", "local"])
      const local = removed.servers.find((current) => current.name === "local")!
      expect(local).toMatchObject({ definitionScope: "project", hasGlobalFallback: true, status: "disabled", client: { kind: "flywheel" } })
      const other = removed.servers.find((current) => current.name === "other")!
      expect(other.client).toBeUndefined()
      expect(await runtime.mutate["mcp.setClient"]({ type: "mcp.setClient", server: other.name, scope: other.definitionScope, client: "claude", expected: other.expected })).toMatchObject({ ok: false })
      expect(await runtime.mutate["mcp.setClient"]({ type: "mcp.setClient", server: local.name, scope: local.definitionScope, client: "claude", expected: local.expected })).toEqual({ ok: true })
      const switched = (await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })).servers.find((current) => current.name === "local")!
      expect(switched.client).toEqual({ kind: "claude", source: "chosen" })
      expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toMatchObject({ mcp: { servers: { local: { command: "inherited-secret" } }, projects: { [projectRoot]: { servers: { local: { client: "claude", enabled: false } } } } } })
      expect(await runtime.mutate["mcp.setDescription"]({ type: "mcp.setDescription", server: switched.name, description: "Private notes", expected: switched.expected })).toEqual({ ok: true })
      const described = (await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })).servers.find((current) => current.name === "local")!
      expect(Schema.decodeUnknownSync(mcpDomain.patch)({ kind: "mcp.changed", servers: [described], claudeAiConnectors: false }).servers[0]?.description).toBe("Private notes")
      expect(await runtime.mutate["mcp.remove"]({ type: "mcp.remove", server: described.name, scope: described.definitionScope, expected: described.expected })).toEqual({ ok: true })
      const fallback = await runtime.serve.mcpStatusSnapshot({ type: "mcpStatusSnapshot" })
      expect(fallback.servers.find((current) => current.name === "local")).toMatchObject({ definitionScope: "global", status: "failed", enabled: true })
      expect(mcpProtocol.rows.intro(readMcp(fallback.servers))[0]?.value).toBe("2 need attention")
      for (const snapshot of [before, after, removed, fallback]) {
        expect(Schema.decodeUnknownSync(mcpDomain.snapshot.result)(Schema.encodeSync(mcpDomain.snapshot.result)(snapshot))).toEqual(snapshot)
      }
      const patch = patches.at(-1)!
      if (patch.payload.kind !== "mcp.changed") throw new Error("Expected MCP patch")
      expect(Schema.decodeUnknownSync(mcpDomain.patch)(Schema.encodeSync(mcpDomain.patch)(patch.payload))).toEqual(patch.payload)
      for (const privateValue of ["command-secret", "env-secret", "header-secret", "https://private", "selected-private-project", "other-private-project", "hidden-secret", "private-connection-failure", "inherited-secret"]) {
        expect(JSON.stringify([before, after, removed, fallback, patches])).not.toContain(privateValue)
      }
    } finally {
      runtime.dispose()
      await service.dispose()
      await owner.dispose()
    }
  })

  test("shared actions remove definitions, not overrides, and describe retained credentials and fallback", () => {
    const global: McpStatusRow = { ...globalMetadata, name: "work", status: "needs_auth", toolCount: 0 }
    expect(mcpEnabledAction(global, "app")).toEqual({ scope: "global", enabled: false, label: "Turn off in all projects" })
    expect(mcpProjectEnabledAction(global, "app")).toEqual({ scope: "project", enabled: false, label: "Turn off in app" })
    const overridden: McpStatusRow = { ...global, enabledScope: "project", enabled: false, status: "disabled" }
    expect(mcpEnabledAction(overridden, "app")).toEqual({ scope: "project", enabled: true, label: "Turn on in app" })
    expect(mcpScopeDetail(overridden, "app")).toBe("Turned off in app only")
    // The server can also be on elsewhere, so an enabled choice never claims "only".
    expect(mcpScopeDetail({ ...overridden, enabled: true }, "app")).toBe("Turned on in app")
    expect(mcpProjectEnabledAction(overridden, "app")).toBeUndefined()
    expect(mcpRemovalConfirmation(overridden, "app")).toEqual(mcpRemovalConfirmation(global, "app"))
    expect(mcpRemovalConfirmation(global, "app").message).toContain("all projects")
    expect(mcpRemovalConfirmation(global, "app").message).toContain('A project with its own "work" server keeps it')
    const local: McpStatusRow = { ...overridden, definitionScope: "project", hasGlobalFallback: true }
    expect(mcpProjectEnabledAction(local, "app")).toBeUndefined()
    expect(mcpRemovalConfirmation(local, "app").title).toBe("Remove server")
    expect(mcpRemovalConfirmation(local, "app").message).toContain("server for all projects")
    expect(mcpRemovalConfirmation(local, "app").message).toContain("Your sign-in is kept")
    expect(mcpRemovalConfirmation({ ...local, hasGlobalFallback: false }, "app").message).toBe('Remove "work" from app? Your sign-in is kept.')
  })

  test("client copy names Claude only for a server that connects through it, with the reason a person reads", () => {
    const stdio: McpStatusRow = { ...globalMetadata, name: "local", status: "ready", toolCount: 1 }
    const flywheel: McpStatusRow = { ...stdio, name: "linear", client: { kind: "flywheel" } }
    const listed: McpStatusRow = { ...stdio, name: "slack", status: "needs_auth", client: { kind: "claude", source: "built-in", service: "Slack", reason: "Slack only accepts approved apps" } }
    const chosen: McpStatusRow = { ...listed, name: "notes", client: { kind: "claude", source: "chosen" } }
    expect([stdio, flywheel, listed, chosen].map(mcpClientDetail)).toEqual([undefined, undefined, "Connects through Claude", "Connects through Claude"])
    expect([{ ...stdio, status: "needs_auth" as const }, { ...flywheel, status: "needs_auth" as const }, listed, chosen].map((row) => mcpRepairAction(row)?.label)).toEqual(["Authenticate", "Authenticate", "Sign in with Claude", "Sign in with Claude"])
    expect([stdio, flywheel, listed, chosen].map(mcpClientReason)).toEqual([
      undefined,
      undefined,
      "Slack only accepts approved apps, so Flywheel connects through Claude. Slack's sign-in page will name Claude, not Flywheel.",
      "You chose Claude as this server's client.",
    ])
    expect([stdio, flywheel, listed].map(mcpClientAction)).toEqual([undefined, { client: "claude", label: "Use Claude as client" }, { client: "flywheel", label: "Use Flywheel as client" }])
    for (const row of [flywheel, listed]) expect(Schema.decodeUnknownSync(mcpDomain.patch)({ kind: "mcp.changed", servers: [row], claudeAiConnectors: false })).toEqual({ kind: "mcp.changed", servers: [row], claudeAiConnectors: false })
  })

  test("a claude.ai connector row names its source and login, points to claude.ai, and offers only the enabled choices", () => {
    const connector: McpStatusRow = { ...globalMetadata, name: "claude_ai_Docs", status: "ready", toolCount: 8, source: { kind: "claude.ai", login: "work@example.com" } }
    const signedOut: McpStatusRow = { ...connector, status: "needs_auth", toolCount: 0 }
    expect([mcpClientDetail(connector), mcpScopeDetail(connector), mcpClientReason(connector), mcpClientReason(signedOut)]).toEqual(["From claude.ai", "work@example.com", "Manage it at claude.ai.", "Sign in to this connector at claude.ai."])
    // A connector signs in at claude.ai; its row reconnects afterwards, on a fresh engine that sees the sign-in.
    expect([mcpRepairAction(connector), mcpRepairAction(signedOut), mcpClientAction(connector), mcpRemovable(connector), mcpRemovable({ ...connector, source: undefined })]).toEqual([undefined, { kind: "reconnect", label: "Reconnect" }, undefined, false, true])
    expect([mcpEnabledAction(connector, "app").label, mcpProjectEnabledAction(connector, "app")?.label]).toEqual(["Turn off in all projects", "Turn off in app"])
    expect(Schema.decodeUnknownSync(mcpDomain.patch)({ kind: "mcp.changed", servers: [connector], claudeAiConnectors: true })).toEqual({ kind: "mcp.changed", servers: [connector], claudeAiConnectors: true })
  })

  test("reports saved degradation and unknown outcome without exposing raw failures", async () => {
    const manager = createMcpManager({ executionCwd: "/scratch", authDir: AUTH_DIR, servers: {} })
    const snapshot = await createRuntimeConfigOwner({ configPath: join(temporary("mcp-reply-"), "flywheel.toml"), watch: false })
    const service: McpService = {
      manager,
      ports: { namespaces: () => [], tools: manager.tools, call: manager.call, toolsGeneration: () => 0, binding: (server) => server },
      authentication: { authenticate: async () => {} },
      status: () => [],
      claudeAiConnectors: () => false,
      reconnectConnector: async () => {},
      settleStartup: async () => [],
      subscribe: manager.subscribe,
      setClaudeAiConnectors: async () => ({ ok: false, kind: "write-outcome-unknown", error: new ConfigWriteError("raw-secret") }),
      setEnabled: async () => ({ ok: true, snapshot: snapshot.snapshot(), subscriberOutcome: { kind: "committed-but-degraded", errors: ["raw-secret"] } }),
      setClient: async () => ({ ok: true, snapshot: snapshot.snapshot(), subscriberOutcome: { kind: "committed-but-degraded", errors: ["raw-secret"] } }),
      setDescription: async () => ({ ok: true, snapshot: snapshot.snapshot(), subscriberOutcome: { kind: "committed-but-degraded", errors: ["raw-secret"] } }),
      remove: async () => ({ ok: false, kind: "write-outcome-unknown", error: new ConfigWriteError("raw-secret") }),
      dispose: () => manager.dispose(),
    }
    const { runtime } = protocolOver(manager, { service })
    try {
      expect(await runtime.mutate["mcp.setEnabled"]({ type: "mcp.setEnabled", server: "work", scope: "project", enabled: false, expected: "test" })).toEqual({ ok: true, warning: "MCP settings were saved, but connections could not fully update. Check their status." })
      expect(await runtime.mutate["mcp.remove"]({ type: "mcp.remove", server: "work", scope: "global", expected: "test" })).toEqual({ ok: false, error: "Saving could not be verified. Check MCP settings before trying again." })
      expect(await runtime.mutate["mcp.setClaudeAiConnectors"]({ type: "mcp.setClaudeAiConnectors", enabled: true })).toEqual({ ok: false, error: "Saving could not be verified. Check MCP settings before trying again." })
    } finally {
      runtime.dispose()
      await manager.dispose()
      await snapshot.dispose()
    }
  })
})
