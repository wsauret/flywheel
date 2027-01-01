import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseMcpArgs } from "../../../../../../src/orchestration/modules/mcp/cli/args.js"
import { loadConfig } from "../../../../../../src/orchestration/config/loader.js"
import { configSection } from "../../../../../../src/orchestration/config/schema/config-section.js"
import { mcpConfigSection, resolveMcpConfig } from "../../../../../../src/orchestration/modules/mcp/config.js"
import { runMcp } from "../../../../../../src/orchestration/modules/mcp/cli/mcp.js"
import { accountAuthDir } from "../../../../../../src/infra/platform/files/paths.js"
import { canonicalTestDirectory, temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"
import type { McpManager } from "../../../../../../src/orchestration/modules/mcp/manager-types.js"
import type { McpCredential, McpCredentialStore } from "../../../../../../src/orchestration/modules/mcp/oauth/credentials.js"
import { Redacted } from "effect"

const temporaryDirectory = temporaryDirectories()
const originalLog = console.log
const originalError = console.error
const originalExitCode = process.exitCode
let lines: string[] = []
let errorLines: string[] = []

beforeEach(() => {
  lines = []
  errorLines = []
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "))
  console.error = (...args: unknown[]) => errorLines.push(args.map(String).join(" "))
  process.exitCode = 0
})

afterEach(() => {
  console.log = originalLog
  console.error = originalError
  process.exitCode = originalExitCode ?? 0
})

describe("MCP CLI arguments", () => {
  test("parses interleaved headers and stops reading options at the child command", () => {
    expect(parseMcpArgs(["add", "work", "--header", "X-A: 1", "--url", "https://mcp.example", "--header", "X-B: 2"])).toEqual({
      kind: "add",
      spec: { name: "work", server: { url: "https://mcp.example", headers: { "X-A": "1", "X-B": "2" } }, askClientSecret: false },
    })
    expect(parseMcpArgs(["add", "local", "--local", "--", "cmd", "--local", "--url", "--help"])).toEqual({
      kind: "add",
      local: true,
      spec: { name: "local", server: { command: "cmd", args: ["--local", "--url", "--help"], env: {} }, askClientSecret: false },
    })
    expect(parseMcpArgs(["add", "local", "--"]).kind).toBe("error")
  })

  test("takes a description from describe, and refuses one that agents would read cut", () => {
    expect(parseMcpArgs(["describe", "work", "Orders and refunds", "--local"])).toEqual({ kind: "describe", name: "work", description: "Orders and refunds", local: true })
    expect(parseMcpArgs(["describe", "work", ""])).toEqual({ kind: "describe", name: "work", description: "" })
    for (const args of [["describe", "work"], ["describe", "work", "two", "words"], ["describe", "work", "x".repeat(171)]]) expect(parseMcpArgs(args).kind, args.join(" ")).toBe("error")
    expect(parseMcpArgs(["describe", "work", "x".repeat(171)])).toEqual({ kind: "error", message: "Use at most 160 characters; this text has 171." })
  })

  test("describes a server for all projects or for this project, and names a server that neither defines", async () => {
    const dir = temporaryDirectory("flywheel-mcp-describe-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, "# keep\n")
    const run = (...args: string[]) => runMcp(args, testDirectories(dir), { configPath: config })
    const described = (root = testDirectories(dir).projectRoot) => resolveMcpConfig(configSection(loadConfig(config).config, mcpConfigSection), root).metadata.work?.description
    await run("add", "work", "https://mcp.example")
    await run("describe", "work", "Orders and refunds")
    expect(described()).toBe("Orders and refunds")
    await run("describe", "work", "Orders of this project", "--local")
    expect([described(), described("/scratch/other")]).toEqual(["Orders of this project", "Orders and refunds"])
    lines.length = 0
    await run("describe", "work", "")
    expect([described(), described("/scratch/other")]).toEqual(["Orders of this project", undefined])
    expect(lines).toEqual(["Removed your description of MCP server 'work' in all projects.", "This project keeps its own description. Add --local to change it."])
    await run("describe", "work", "", "--local")
    expect(described()).toBeUndefined()
    expect(process.exitCode).toBe(0)
    await run("describe", "missing", "Orders", "--local")
    expect(errorLines.at(-1)).toContain("MCP server not found")
  })

  test("accepts the vendor-published add shapes", () => {
    expect(parseMcpArgs(["add", "--scope", "user", "--header", "X-Key: v", "--transport", "http", "context7", "https://mcp.context7.com/mcp"])).toEqual({
      kind: "add",
      spec: { name: "context7", server: { url: "https://mcp.context7.com/mcp", headers: { "X-Key": "v" } }, askClientSecret: false },
    })
    expect(parseMcpArgs(["add", "--scope", "user", "context7", "--", "npx", "-y", "@upstash/context7-mcp", "--api-key", "KEY"])).toEqual({
      kind: "add",
      spec: { name: "context7", server: { command: "npx", args: ["-y", "@upstash/context7-mcp", "--api-key", "KEY"], env: {} }, askClientSecret: false },
    })
    expect(parseMcpArgs(["add", "--transport", "sse", "old", "https://mcp.example"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "https://a.example", "--url", "https://b.example"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "https://a.example", "extra"]).kind).toBe("error")
  })

  test("rejects incompatible and invalid OAuth options", () => {
    expect(parseMcpArgs(["add", "slack", "https://a", "--client-secret"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "slack", "https://a", "--callback-port", "0"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "local", "--client-id", "x", "--", "cmd"]).kind).toBe("error")
    expect(parseMcpArgs(["login", "slack", "--bogus"]).kind).toBe("error")
  })

  test("parses the client of an HTTP server and refuses it where it does not apply", () => {
    expect(parseMcpArgs(["add", "notes", "https://notes.example/mcp", "--client", "claude", "--client-id", "abc"])).toEqual({
      kind: "add",
      spec: { name: "notes", server: { url: "https://notes.example/mcp", headers: {}, oauth: { client_id: "abc" }, client: "claude" }, askClientSecret: false },
    })
    expect(parseMcpArgs(["add", "slack", "https://mcp.slack.com/mcp", "--client", "flywheel"])).toMatchObject({ spec: { server: { client: "flywheel" } } })
    expect(parseMcpArgs(["add", "notes", "https://notes.example/mcp", "--client", "other"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "notes", "https://notes.example/mcp", "--client"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "local", "--client", "claude", "--", "cmd"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "notes", "https://notes.example/mcp", "--client", "claude", "--client-id", "abc", "--client-secret"]).kind).toBe("error")
  })

  test("rejects malformed add invocations", () => {
    expect(parseMcpArgs(["add", "--url", "https://mcp.example"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "--url", "https://a", "--", "cmd"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "--url", "https://a", "--env", "K=V"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "--header", "Bad-Header", "--", "cmd"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "--env", "NOEQUALS", "--", "cmd"]).kind).toBe("error")
    expect(parseMcpArgs(["add", "name", "--bogus", "x", "--url", "https://a"]).kind).toBe("error")
  })

  test("help comes before every other check, and an unknown option is named", () => {
    for (const args of [[], ["help"], ["remove", "x", "-h", "--bogus"], ["--local", "status", "--help"]]) expect(parseMcpArgs(args)).toEqual({ kind: "help" })
    expect(parseMcpArgs(["--bogus", "status"])).toEqual({ kind: "error", message: "Unknown mcp option: --bogus" })
  })

  test("refuses a --scope other than the vendor user scope with the --local hint", () => {
    for (const args of [["add", "--scope", "project", "work", "https://mcp.example"], ["status", "--scope"]]) {
      const parsed = parseMcpArgs(args)
      expect(parsed.kind === "error" ? parsed.message : "").toContain("Use --local")
    }
  })

  test("add refuses an empty name and a URL that is not http or https; remove keeps an empty name", () => {
    expect(parseMcpArgs(["add", "", "https://mcp.example"])).toEqual({ kind: "error", message: "The MCP server name must not be empty" })
    for (const url of ["ftp://mcp.example", "not-a-url", "file:///tmp/x"]) expect(parseMcpArgs(["add", "work", "--url", url]).kind).toBe("error")
    for (const url of ["http://127.0.0.1:3000/mcp", `https://\${HOST}/mcp`, `https://mcp.example/\${PATH:-mcp}`, `\${MCP_URL}`]) expect(parseMcpArgs(["add", "work", "--url", url]).kind).toBe("add")
    expect(parseMcpArgs(["remove", ""])).toEqual({ kind: "remove", name: "" })
  })

  test("rejects missing, invalid and extra command arguments", () => {
    expect(parseMcpArgs(["client", "work"]).kind).toBe("error")
    expect(parseMcpArgs(["client", "work", "other"]).kind).toBe("error")
    expect(parseMcpArgs(["enable"]).kind).toBe("error")
    expect(parseMcpArgs(["login"]).kind).toBe("error")
    expect(parseMcpArgs(["status", "extra"]).kind).toBe("error")
    expect(parseMcpArgs(["unknown"]).kind).toBe("error")
  })

  test("status identifies disabled servers and explains built-in and chosen clients", async () => {
    const dir = temporaryDirectory("flywheel-mcp-status-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, '[mcp.servers.alpha]\ncommand = "alpha"\nenabled = false\n\n[mcp.servers.beta]\nurl = "https://mcp.example"\nenabled = false\n\n[mcp.servers.slack]\nurl = "https://mcp.slack.com/mcp"\nenabled = false\n\n[mcp.servers.notes]\nurl = "https://notes.example/mcp"\nclient = "claude"\nenabled = false\n')

    await runMcp(["status"], testDirectories(dir), { configPath: config })

    expect(lines).toEqual([
      "alpha [global]: disabled",
      "beta [global, client: Flywheel]: disabled",
      "slack [global, client: Claude]: disabled",
      "  Slack only accepts approved apps, so Flywheel connects through Claude. Slack's sign-in page will name Claude, not Flywheel.",
      "notes [global, client: Claude]: disabled",
      "  You chose Claude as this server's client.",
    ])
    expect(process.exitCode).toBe(0)
  })

  test("status names an unset variable and the login command, and exits 1 when a server failed", async () => {
    const dir = temporaryDirectory("flywheel-mcp-status-reasons-")
    // ARCH-DIRECTORIES-007: the execution directory differs from both the project and the process.
    const executionCwd = canonicalTestDirectory(temporaryDirectory("flywheel-mcp-exec-"))
    const directories = testDirectories(dir, executionCwd)
    const config = join(dir, "flywheel.toml")
    await writeFile(config, `[mcp.servers.unset]\nurl = "https://\${FLYWHEEL_TEST_UNSET_HOST}/mcp"\n\n[mcp.projects.${JSON.stringify(directories.projectRoot)}.servers.signin]\nurl = "https://signin.example/mcp"\n`)
    const manager: McpManager = { ...emptyManager, status: () => [{ name: "signin", status: "needs_auth", toolCount: 0 }] }

    let credentials: string | undefined
    let observedExecutionCwd: string | undefined
    await runMcp(["status", "--local"], directories, { configPath: config, createManager: (options) => {
      credentials = options.authDir
      observedExecutionCwd = options.executionCwd
      return manager
    } })
    expect(observedExecutionCwd).toBe(executionCwd)
    expect(credentials).toBe(accountAuthDir(directories.userDataRoot))
    expect(lines).toEqual(["signin [project, client: Flywheel]: needs_auth - sign in with: flywheel mcp login signin --local"])
    expect(process.exitCode).toBe(0)

    lines = []
    await runMcp(["status"], directories, { configPath: config })
    expect(lines).toEqual(["unset [global, client: Flywheel]: failed - MCP environment variable is not set: FLYWHEEL_TEST_UNSET_HOST"])
    expect(process.exitCode).toBe(1)
  })

  test("a usage error names only the problem and the help command, and exits 2; help goes to stdout", async () => {
    const directories = testDirectories(temporaryDirectory("flywheel-mcp-usage-"))
    await runMcp(["status", "--bogus"], directories)
    expect(errorLines).toEqual(["Unknown mcp status option: --bogus\nRun 'flywheel mcp --help' for usage."])
    expect(process.exitCode).toBe(2)
    process.exitCode = 0
    await runMcp(["add", "--help"], directories)
    expect(lines[0]).toStartWith("Usage: flywheel mcp")
    expect(process.exitCode).toBe(0)
  })

  test("local listing and login select project definitions without changing global login", async () => {
    const dir = temporaryDirectory("flywheel-mcp-local-login-")
    const directories = testDirectories(dir)
    const config = join(dir, "flywheel.toml")
    await writeFile(config, `mcp = { servers.work = { url = "https://global.example", enabled = false }, projects.${JSON.stringify(directories.projectRoot)}.servers = { work = { url = "https://project.example", enabled = false }, extra = { command = "extra", enabled = false } } }\n`)
    await runMcp(["list", "--local"], directories, { configPath: config })
    expect(lines).toEqual(["work [project, client: Flywheel]: disabled", "extra [project]: disabled"])
    const observed: string[] = []
    const createManager: typeof import("../../../../../../src/orchestration/modules/mcp/manager/manager.js").createMcpManager = (options) => {
      const work = options.servers.work
      observed.push(work !== undefined && "url" in work ? work.url ?? "" : "")
      return { ...emptyManager, authorize: async () => ({ url: "https://identity.example", redirectUrl: "http://127.0.0.1/callback", complete: async () => {}, close: async () => {} }) }
    }
    const options = { configPath: config, createManager }
    await runMcp(["login", "work"], directories, options)
    await runMcp(["login", "--local", "work"], directories, options)
    expect(process.exitCode).toBe(0)
    expect(observed).toEqual(["https://global.example", "https://project.example"])
  })

  test("unknown login fails with the configured server names", async () => {
    const dir = temporaryDirectory("flywheel-mcp-unknown-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, '[mcp.servers.zeta]\nurl = "https://zeta.example"\nenabled = false\n\n[mcp.servers.alpha]\nurl = "https://alpha.example"\nenabled = false\n')

    await runMcp(["login", "missing"], testDirectories(dir), { configPath: config })

    expect(errorLines).toEqual(["MCP command failed: MCP server not found: missing. Configured servers: alpha, zeta"])
    expect(process.exitCode).toBe(1)
  })

  test("standalone login persists the grant before confirming authentication", async () => {
    const dir = temporaryDirectory("flywheel-mcp-login-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, '[mcp.servers.work]\nurl = "https://mcp.example"\nenabled = false\n')
    const order: string[] = []
    const manager: McpManager = {
      ...emptyManager,
      servers: () => ["work"],
      credentialUpdated: async (server) => { order.push(`persisted:${server}`) },
      authorize: async () => ({
        url: "https://identity.example/authorize",
        redirectUrl: "http://127.0.0.1/callback",
        complete: async () => { order.push("callback-complete") },
        close: async () => { order.push("closed") },
      }),
      status: () => [],
      subscribe: () => () => {},
      dispose: async () => { order.push("disposed") },
    }

    await runMcp(["login", "work"], testDirectories(dir), {
      configPath: config,
      createManager: () => manager,
      openBrowser: async (url) => { order.push(`opened:${url}`); return true },
    })

    expect(order).toEqual([
      "opened:https://identity.example/authorize",
      "callback-complete",
      "persisted:work",
      "closed",
      "disposed",
    ])
    expect(lines.at(-1)).toBe("work authenticated.")
    expect(process.exitCode).toBe(0)
  })

  test("login of a Claude server states why and opens no browser when the engine is already signed in", async () => {
    const dir = temporaryDirectory("flywheel-mcp-claude-login-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, '[mcp.servers.slack]\nurl = "https://mcp.slack.com/mcp"\nenabled = false\n')
    const opened: string[] = []

    await runMcp(["login", "slack"], testDirectories(dir), {
      configPath: config,
      openBrowser: async (url) => { opened.push(url); return true },
      createManager: () => ({ ...emptyManager, authorize: async () => ({ url: undefined, redirectUrl: "", complete: async () => {}, close: async () => {} }) }),
    })

    expect(opened).toEqual([])
    expect(lines.slice(0, 2)).toEqual([
      "Slack only accepts approved apps, so Flywheel connects through Claude. Slack's sign-in page will name Claude, not Flywheel.",
      "slack is already signed in.",
    ])
    expect(process.exitCode).toBe(0)
  })

  test("add writes the client to flywheel.toml and its secret only to the credential store", async () => {
    const dir = temporaryDirectory("flywheel-mcp-client-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, "# keep\n")
    const store = memoryCredentialStore()
    const questions: string[] = []

    await runMcp(["add", "--transport", "http", "--client-id", "123.456", "--client-secret", "--callback-port", "3118", "notes", "https://notes.example/mcp"], testDirectories(dir), {
      configPath: config,
      credentialStore: store,
      prompt: async (question) => { questions.push(question); return " client-secret \n" },
    })

    const text = await readFile(config, "utf8")
    expect(text).toStartWith("# keep\n")
    expect(lines).toContain("Next: flywheel mcp login notes")
    expect(Bun.TOML.parse(text)).toMatchObject({ mcp: { servers: { notes: { url: "https://notes.example/mcp", oauth: { client_id: "123.456", callback_port: 3118 } } } } })
    expect(text).not.toContain("client-secret")
    expect(questions).toHaveLength(1)
    expect(Redacted.value(store.get("notes", "https://notes.example/mcp")?.clientSecret ?? Redacted.make(""))).toBe("client-secret")
    expect(process.exitCode).toBe(0)

    // The built-in list makes Slack use Claude, so its client secret is refused as for an explicit --client claude.
    await runMcp(["add", "slack", "https://mcp.slack.com/mcp", "--client-id", "123.456", "--client-secret"], testDirectories(dir), { configPath: config, credentialStore: store, prompt: async (question) => { questions.push(question); return "secret" } })
    expect(errorLines).toEqual(["MCP command failed: --client-secret does not apply to a server that uses Claude as its client"])
    expect(questions).toHaveLength(1)
    expect(await readFile(config, "utf8")).toBe(text)
    expect(process.exitCode).toBe(1)
  })

  test("login stores a new client secret before it authorizes", async () => {
    const dir = temporaryDirectory("flywheel-mcp-client-login-")
    const config = join(dir, "flywheel.toml")
    await writeFile(config, '[mcp.servers.slack]\nurl = "https://mcp.slack.com/mcp"\noauth.client_id = "123.456"\n')
    const store = memoryCredentialStore()
    let secretAtAuthorize: string | undefined

    await runMcp(["login", "slack", "--client-secret"], testDirectories(dir), {
      configPath: config,
      credentialStore: store,
      prompt: async () => "client-secret",
      openBrowser: async () => true,
      createManager: () => ({
        ...emptyManager,
        authorize: async () => {
          const secret = store.get("slack", "https://mcp.slack.com/mcp")?.clientSecret
          secretAtAuthorize = secret === undefined ? undefined : Redacted.value(secret)
          return { url: "https://identity.example/authorize", redirectUrl: "http://127.0.0.1/callback", complete: async () => {}, close: async () => {} }
        },
      }),
    })

    expect(secretAtAuthorize).toBe("client-secret")
    expect(process.exitCode).toBe(0)
  })
})

function memoryCredentialStore(): McpCredentialStore {
  const credentials = new Map<string, McpCredential>()
  return {
    get: (server, url) => credentials.get(`${server} ${url}`),
    save: async (server, url, credential) => { credentials.set(`${server} ${url}`, credential) },
    delete: async (server, url) => { credentials.delete(`${server} ${url}`) },
  }
}

const emptyManager: McpManager = {
  servers: () => [],
  entries: () => [],
  acquire: async () => { throw new Error("not used") },
  tools: () => [],
  call: async () => { throw new Error("not used") },
  replaceServers: async () => {},
  credentialUpdated: async () => {},
  authorize: async () => { throw new Error("not used") },
  status: () => [],
  subscribe: () => () => {},
  dispose: async () => {},
}
