import { describe, expect, test } from "bun:test"
import { Redacted, Schema } from "effect"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LauncherScope } from "../../../../../src/infra/process-supervisor.js"
import type { ModuleProcessServices } from "../../../../../src/orchestration/app-service/executor/execution/module-service-host.js"
import { installedConfigSchema, type FlywheelConfig } from "../../../../../src/orchestration/config/schema/schema.js"
import { createRuntimeConfigOwner, type RuntimeConfigSnapshot } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { createMcpService } from "../../../../../src/orchestration/modules/mcp/service.js"
import { setMcpDescription } from "../../../../../src/orchestration/modules/mcp/config-mutation.js"
import { accountAuthDir } from "../../../../../src/infra/platform/files/paths.js"
import { createMcpCredentialStore } from "../../../../../src/orchestration/modules/mcp/oauth/credentials.js"
import { testDirectories, temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { moduleProcessServices } from "../../../../helpers/module-kernel.js"
import { fakeConnection } from "./_manager-fixtures.js"
import type { McpConnection, McpToolHit } from "../../../../../src/orchestration/modules/mcp/connection.js"
import { McpNeedsAuthError } from "../../../../../src/orchestration/modules/mcp/errors.js"

const directories = { ...testDirectories(process.cwd()), executionCwd: process.cwd() }
const temporary = temporaryDirectories()

/** A configuration authority the test edits by hand: every subscriber sees the next snapshot. */
function configOver(initial: FlywheelConfig) {
  let config = initial
  let revision = 0
  const subscribers = new Set<(snapshot: RuntimeConfigSnapshot) => void | Promise<void>>()
  const snapshot = (): RuntimeConfigSnapshot => ({ revision, config, warnings: [], diagnostics: [], sourceIdentity: "test", status: { kind: "valid" } })
  const owner: ModuleProcessServices["config"] = {
    snapshot,
    subscribe: (_setting, subscriber) => { subscribers.add(subscriber); return async () => { subscribers.delete(subscriber) } },
    mutateSection: async () => { throw new Error("manual publication fixture does not mutate") },
  }
  return {
    owner,
    snapshot,
    subscriberCount: () => subscribers.size,
    async publish(next: FlywheelConfig): Promise<void> {
      config = next
      revision += 1
      await Promise.all([...subscribers].map((subscriber) => subscriber(snapshot())))
    },
  }
}

const launcher: LauncherScope = { ...refusingLauncher, spawnOwned: () => { throw new Error("no server starts in this test") } }

function decode(raw: unknown): FlywheelConfig {
  return Schema.decodeUnknownSync(installedConfigSchema())(raw)
}

function servicesFor(config: ModuleProcessServices["config"], projectRoot: string, selection: Pick<ModuleProcessServices, "enabled" | "onSelectionChanged"> = { enabled: () => true, onSelectionChanged: () => () => {} }): ModuleProcessServices {
  return moduleProcessServices({ directories: { ...directories, ...projectFolders(projectRoot), executionCwd: "/scratch/shared" }, config, launcher, ...selection })
}

describe("the MCP service", () => {
  test("an independent credential save connects only the waiting server whose key changed", async () => {
    const userDataRoot = temporary("mcp-account-")
    const url = "https://notes.example/mcp"
    const config = configOver(decode({ mcp: { servers: { notes: { url }, other: { url } } } }))
    const attempts: string[] = []
    const service = createMcpService({ ...servicesFor(config.owner, userDataRoot), directories: { ...directories, userDataRoot } }, {
      connect: async ({ server, authProvider }) => {
        attempts.push(server)
        if (!authProvider) throw new McpNeedsAuthError(server)
        return fakeConnection()
      },
    })
    try {
      service.start?.()
      await service.settleStartup()
      expect(service.status().map((row) => row.status)).toEqual(["needs_auth", "needs_auth"])
      const ready = Promise.withResolvers<void>()
      service.subscribe(() => {
        if (service.status().some((row) => row.name === "notes" && row.status === "ready")) ready.resolve()
      })
      await createMcpCredentialStore(accountAuthDir(userDataRoot)).save("notes", url, {
        tokens: { accessToken: Redacted.make("synthetic"), tokenType: "Bearer" },
      })
      await ready.promise
      expect(attempts.filter((name) => name === "other")).toHaveLength(1)
      expect(attempts.filter((name) => name === "notes")).toHaveLength(2)
    } finally {
      await service.dispose()
    }
  })

  test("selects private definitions by canonical project root, not execution directory", async () => {
    const config = configOver(decode({ mcp: {
      servers: { global: { command: "global", enabled: false } },
      projects: { "/scratch/a": { servers: { local: { command: "local", enabled: false }, global: { enabled: false } } } },
    } }))
    const open = (projectRoot: string) => createMcpService(servicesFor(config.owner, projectRoot))
    const a = open("/scratch/a")
    const b = open("/scratch/b")
    try {
      expect(a.manager.status().map((row) => row.name)).toEqual(["global", "local"])
      expect(b.manager.status()).toEqual([{ name: "global", status: "disabled", toolCount: 0 }])
      await config.publish(decode({ mcp: {
        servers: { global: { command: "global", enabled: false } },
        projects: { "/scratch/a": { servers: { local: { command: "local", enabled: false }, global: { enabled: false } } } },
      } }))
      expect(a.manager.status().every((row) => row.status === "disabled")).toBe(true)
      expect(b.manager.status()).toEqual([{ name: "global", status: "disabled", toolCount: 0 }])
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
    }
  })

  test("publishes metadata-only choices, isolates tools and preserves full project definitions", async () => {
    const configPath = join(temporary("mcp-service-"), "flywheel.toml")
    writeFileSync(configPath, '[mcp.servers.work]\ncommand = "server"\n[mcp.projects."/scratch/c".servers.work]\ncommand = "private"\n')
    const owner = await createRuntimeConfigOwner({ configPath, watch: false })
    const connect = async (): Promise<McpConnection> => ({
      ...fakeConnection(),
      tools: () => [{ server: "work", name: "search", description: "", inputSchema: {}, annotations: {} }],
    })
    const a = createMcpService(servicesFor(owner, "/scratch/a"), { connect })
    const b = createMcpService(servicesFor(owner, "/scratch/b"), { connect })
    const c = createMcpService(servicesFor(owner, "/scratch/c"), { connect })
    const observations: ReturnType<typeof a.status>[] = []
    a.subscribe(() => observations.push(a.status()))
    try {
      await Promise.all([a.manager.acquire("work"), b.manager.acquire("work"), c.manager.acquire("work")])
      const first = a.status()[0]!
      const beforeTools = b.ports.tools()
      expect((await a.setEnabled({ server: "work", scope: "project", enabled: true, expected: first.expected })).ok).toBe(true)
      expect(a.status()[0]).toMatchObject({ definitionScope: "global", enabledScope: "project", status: "ready" })
      expect(observations.at(-1)?.[0]?.enabledScope).toBe("project")
      expect(b.status()[0]?.enabledScope).toBe("global")
      expect((await a.setEnabled({ server: "work", scope: "project", enabled: false, expected: a.status()[0]!.expected })).ok).toBe(true)
      expect(a.ports.tools()).toEqual([])
      expect(a.status()[0]).toMatchObject({ status: "disabled", enabled: false })
      expect(b.ports.tools()).toEqual(beforeTools)
      expect(b.status()[0]?.status).toBe("ready")
      expect((await a.remove({ server: "work", scope: "global", expected: a.status()[0]!.expected })).ok).toBe(true)
      expect(a.status()).toEqual([])
      expect(b.status()).toEqual([])
      expect(c.status()[0]).toMatchObject({ definitionScope: "project", status: "ready", hasGlobalFallback: false })
      expect(c.ports.tools()).toHaveLength(1)
    } finally {
      await Promise.all([a.dispose(), b.dispose(), c.dispose()])
      await owner.dispose()
    }
  })

  test("tracks changed tool lists before and during registry replacement", async () => {
    const config = configOver(decode({ mcp: { servers: { work: { command: "server" } } } }))
    const hit = (name: string): McpToolHit => ({ server: "work", name, inputSchema: { type: "object" } })
    let listed = [hit("search")]
    const work = fakeConnection()
    const warming = Promise.withResolvers<void>()
    const warmed = Promise.withResolvers<void>()
    const closing = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    const first: McpConnection = { ...work, tools: () => listed, close: async () => { closing.resolve(); await closed.promise } }
    let opened = 0
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ config: server }) => {
        if (server.command === "other") { warming.resolve(); await warmed.promise; return fakeConnection() }
        opened += 1
        return opened === 1 ? first : fakeConnection()
      },
    })
    let publications = 0
    service.subscribe(() => { publications += 1 })
    try {
      await service.manager.acquire("work")
      const connected = service.ports.toolsGeneration()
      const publishedBefore = publications
      listed = [hit("search")]
      work.toolsChanged()
      expect(publications).toBe(publishedBefore + 1)
      expect(service.ports.toolsGeneration()).toBe(connected)

      listed = [hit("search"), hit("fetch")]
      work.toolsChanged()
      const beforeReplacement = service.ports.toolsGeneration()
      expect(beforeReplacement).toBeGreaterThan(connected)
      expect(service.ports.tools().map((tool) => tool.name)).toEqual(["search", "fetch"])

      const replacement = config.publish(decode({ mcp: { servers: { work: { command: "server" }, other: { command: "other" } } } }))
      await warming.promise

      listed = [hit("search"), hit("fetch"), hit("list")]
      work.toolsChanged()
      expect(service.ports.tools().map((tool) => tool.name)).toEqual(["search", "fetch", "list"])
      const warmup = service.ports.toolsGeneration()
      expect(warmup).toBeGreaterThan(beforeReplacement)

      warmed.resolve()
      await closing.promise
      expect(service.ports.tools()).toEqual([])
      expect(service.ports.toolsGeneration()).toBeGreaterThan(warmup)

      closed.resolve()
      await replacement
    } finally {
      warmed.resolve()
      closed.resolve()
      await service.dispose()
    }
  })

  test("keeps what a server said of itself while it reconnects, and forgets it when its settings change", async () => {
    const config = configOver(decode({ mcp: { servers: { work: { url: "https://a.example" } } } }))
    const first = fakeConnection()
    const attempts = [Promise.withResolvers<McpConnection>(), Promise.withResolvers<McpConnection>()]
    let started = 0
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ config: server }) => {
        if (server.url !== "https://a.example") throw new McpNeedsAuthError("work")
        return await attempts[started++]!.promise
      },
    })
    const generations = () => service.ports.toolsGeneration()
    try {
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "external tools" }])
      const connecting = generations()
      attempts[0]!.resolve({ ...first, title: "Work", description: "Tickets", instructions: "List first." })
      await service.manager.acquire("work")
      const said = [{ name: "work", description: "Tickets", instructions: "List first." }]
      expect(service.ports.namespaces()).toEqual(said)
      const connected = generations()
      expect(connected).toBeGreaterThan(connecting)

      first.disconnect()
      expect(service.manager.status()[0]?.status).toBe("pending")
      expect(service.ports.namespaces()).toEqual(said)
      expect(generations()).toBe(connected)
      attempts[1]!.resolve({ ...fakeConnection(), description: "Tickets", instructions: "List twice." })
      await service.manager.acquire("work")
      // The instructions alone changed, so a guest that holds the old ones prepares again.
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "Tickets", instructions: "List twice." }])
      expect(generations()).toBeGreaterThan(connected)

      await config.publish(decode({ mcp: { servers: { work: { url: "https://b.example" } } } }))
      expect(service.manager.status()[0]?.status).toBe("needs_auth")
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "external tools" }])
    } finally {
      await service.dispose()
    }
  })

  test("one generation names one set of lists through a replacement, and a described server never shows its own text first", async () => {
    const work = { command: "server" }
    const config = configOver(decode({ mcp: { servers: { work } } }))
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ server }) => ({ ...fakeConnection(), description: `Raw text of ${server}`, tools: () => [{ server, name: "search", inputSchema: { type: "object" } }] }),
    })
    const lists = new Map<number, string>()
    const changed: string[] = []
    const sample = () => {
      const generation = service.ports.toolsGeneration()
      const now = JSON.stringify([service.ports.namespaces(), service.ports.tools()])
      if ((lists.get(generation) ?? now) !== now) changed.push(`${generation}: ${lists.get(generation)} became ${now}`)
      lists.set(generation, now)
    }
    try {
      await service.manager.acquire("work")
      sample()
      service.manager.subscribe(sample)
      const replaced = new AbortController()
      const replacement = config.publish(decode({ mcp: { servers: { work, docs: { command: "docs" } }, descriptions: { docs: "My manuals" } } })).finally(() => replaced.abort())
      while (!replaced.signal.aborted) {
        for (let turn = 0; turn < 50; turn += 1) { sample(); await Promise.resolve() }
        await Bun.sleep(0)
      }
      await replacement
      sample()
      expect(changed).toEqual([])
      expect([...lists.values()].filter((text) => text.includes("Raw text of docs"))).toEqual([])
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "Raw text of work" }, { name: "docs", description: "My manuals" }])
      expect(service.ports.tools().map((tool) => tool.server)).toEqual(["work", "docs"])
      // The empty list while the old connections close, then the settled lists.
      expect(lists.size).toBe(3)
    } finally {
      await service.dispose()
    }
  })

  test("removing a connected server drops what it said", async () => {
    const servers = { work: { url: "https://a.example" } }
    const config = configOver(decode({ mcp: { servers } }))
    let signedIn = true
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ server }) => {
        if (!signedIn) throw new McpNeedsAuthError(server)
        return { ...fakeConnection(), description: "Tickets", instructions: "List first." }
      },
    })
    try {
      await service.manager.acquire("work")
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "Tickets", instructions: "List first." }])
      await config.publish(decode({ mcp: { servers: {} } }))
      signedIn = false
      await config.publish(decode({ mcp: { servers } }))
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "external tools" }])
    } finally {
      await service.dispose()
    }
  })

  test("the person's description replaces the server's text and reconnects nothing", async () => {
    const configPath = join(temporary("mcp-describe-"), "flywheel.toml")
    writeFileSync(configPath, '[mcp.servers.work]\ncommand = "server"\n')
    const owner = await createRuntimeConfigOwner({ configPath, watch: false })
    let connections = 0
    const service = createMcpService(servicesFor(owner, "/scratch/a"), { connect: async () => { connections += 1; return { ...fakeConnection(), description: "From the server" } } })
    const describeAs = (description: string) => service.setDescription({ server: "work", description, expected: service.status()[0]!.expected })
    try {
      await service.manager.acquire("work")
      const before = service.ports.toolsGeneration()
      expect((await describeAs(" My tickets ")).ok).toBe(true)
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "My tickets" }])
      expect(service.ports.toolsGeneration()).toBeGreaterThan(before)
      expect(service.status()[0]).toMatchObject({ status: "ready", description: "My tickets" })
      // The project's text is the one that the row shows, so an edit of the row changes that one.
      expect((await setMcpDescription(owner, { projectRoot: "/scratch/a", server: "work", scope: "project", description: "Here", expected: service.status()[0]!.expected })).ok).toBe(true)
      expect((await describeAs("Here too")).ok).toBe(true)
      expect(service.status()[0]).toMatchObject({ definitionScope: "global", description: "Here too" })
      expect((await describeAs("")).ok).toBe(true)
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "My tickets" }])
      expect((await describeAs("")).ok).toBe(true)
      expect(service.ports.namespaces()).toEqual([{ name: "work", description: "From the server" }])
      expect(service.status()[0]).not.toHaveProperty("description")
      expect(connections).toBe(1)
    } finally {
      await service.dispose()
      await owner.dispose()
    }
  })

  test("holds coherent applied source through queued warmup and selection changes", async () => {
    const config = configOver(decode({ mcp: { servers: { work: { command: "old" } } } }))
    let enabled = true
    let selectionChanged = (): void | Promise<void> => {}
    const selection: Pick<ModuleProcessServices, "enabled" | "onSelectionChanged"> = {
      enabled: () => enabled,
      onSelectionChanged: (listener) => { selectionChanged = listener; return () => {} },
    }
    const opened = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<McpConnection>()
    const service = createMcpService(servicesFor(config.owner, "/scratch/a", selection), {
      connect: async ({ config: server }) => {
        if (server.command === "next") { opened.resolve(); return gate.promise }
        return fakeConnection()
      },
    })
    const observations: ReturnType<typeof service.status>[] = []
    service.subscribe(() => observations.push(service.status()))
    try {
      await service.manager.acquire("work")
      const before = service.status()
      observations.length = 0
      const first = config.publish(decode({ mcp: {
        servers: { work: { command: "next" } },
        projects: { "/scratch/a": { servers: { work: { enabled: true } } } },
      } }))
      await opened.promise
      const second = config.publish(decode({ mcp: { servers: { work: { command: "later" } } } }))
      enabled = false
      const off = selectionChanged()
      expect(service.status()).toBe(before)
      expect(observations).toEqual([])
      gate.resolve(fakeConnection())
      await Promise.all([first, second, off])
      expect(observations.map((rows) => rows[0]?.enabledScope)).toEqual(["project", "global", undefined])
      expect(service.status()).toEqual([])
      expect(service.ports.tools()).toEqual([])
    } finally {
      gate.resolve(fakeConnection())
      await service.dispose()
    }
  })

  test("does not invent healthy rows or candidate scope after failed retirement", async () => {
    const config = configOver(decode({ mcp: { servers: { work: { command: "old" } } } }))
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ config: server }) => ({
        ...fakeConnection(),
        close: async () => { if (server.command === "old") throw new Error("retirement refused") },
      }),
    })
    try {
      await service.manager.acquire("work")
      await expect(config.publish(decode({ mcp: {
        servers: { work: { command: "next" } },
        projects: { "/scratch/a": { servers: { work: { enabled: true } } } },
      } }))).rejects.toThrow("disposal")
      expect(service.status().map(({ name, status, toolCount }) => ({ name, status, toolCount }))).toEqual([...service.manager.status()])
      expect(service.status().every((row) => row.enabledScope === "global")).toBe(true)
      expect(service.status().some((row) => row.status === "ready")).toBe(false)
    } finally {
      await expect(service.dispose()).rejects.toThrow("disposal")
    }
  })

  test("follows the [mcp] section and disconnects every server while the module is off", async () => {
    const config = configOver(decode({ mcp: { servers: { alpha: { url: "https://alpha.example", enabled: false } } } }))
    let enabled = true
    const selectionListeners = new Set<() => void | Promise<void>>()
    const onSelectionChanged: ModuleProcessServices["onSelectionChanged"] = (listener) => { selectionListeners.add(listener); return () => { selectionListeners.delete(listener) } }
    const service = createMcpService(moduleProcessServices({ directories, config: config.owner, enabled: () => enabled, onSelectionChanged, launcher }))
    try {
      expect(service.manager.status().map((row) => row.name)).toEqual(["alpha"])

      await config.publish(decode({ mcp: { servers: { alpha: { url: "https://alpha.example", enabled: false }, beta: { url: "https://beta.example", enabled: false } } } }))
      expect(service.manager.status().map((row) => row.name)).toEqual(["alpha", "beta"])

      enabled = false
      await Promise.all([...selectionListeners].map((listener) => listener()))
      expect(service.manager.status()).toEqual([])

      enabled = true
      await Promise.all([...selectionListeners].map((listener) => listener()))
      expect(service.manager.status().map((row) => row.name)).toEqual(["alpha", "beta"])
    } finally {
      await service.dispose()
      expect(selectionListeners.size).toBe(0)
      expect(config.subscriberCount()).toBe(0)
    }
  })

  test("settles startup once every first connection settles and names each server a person must repair", async () => {
    const config = configOver(decode({ mcp: {
      servers: { ok: { command: "ok" }, login: { url: "https://login.example" }, broken: { command: "broken" } },
      projects: { "/scratch/a": { servers: { private: { url: "https://private.example" } } } },
    } }))
    const service = createMcpService(servicesFor(config.owner, "/scratch/a"), {
      connect: async ({ server }) => {
        if (server === "ok") return fakeConnection()
        if (server === "broken") throw new Error("spawn refused")
        throw new McpNeedsAuthError(server)
      },
    })
    try {
      expect(await service.settleStartup()).toEqual([
        "MCP server 'login' needs authentication. Run `flywheel mcp login login` to sign in.",
        "MCP server 'broken' failed to connect. Run `flywheel mcp status` to inspect it.",
        "MCP server 'private' needs authentication. Run `flywheel mcp login private --local` to sign in.",
      ])
      expect(service.status().find((row) => row.name === "ok")?.status).toBe("ready")
    } finally {
      await service.dispose()
    }
  })
})
