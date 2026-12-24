import { afterEach, expect, test } from "bun:test"
import { Redacted } from "effect"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { accountAuthDir, globalConfigFile } from "../../../../../../src/infra/platform/files/paths.js"
import type { MachineSetupHost } from "../../../../../../src/orchestration/module-contract/cli-contribution.js"
import { installedCliNouns } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { runMcp } from "../../../../../../src/orchestration/modules/mcp/cli/mcp.js"
import { createMcpManager } from "../../../../../../src/orchestration/modules/mcp/manager/manager.js"
import { McpNeedsAuthError } from "../../../../../../src/orchestration/modules/mcp/errors.js"
import { fakeConnection } from "../_manager-fixtures.js"
import { createMcpCredentialStore } from "../../../../../../src/orchestration/modules/mcp/oauth/credentials.js"
import { browserLoginPage } from "../../../../../helpers/browser-login-return.js"
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"

const directory = temporaryDirectories()
const previousExitCode = process.exitCode
afterEach(() => { process.exitCode = previousExitCode ?? 0 })

function account() {
  const userDataRoot = directory("machine-account-")
  return { ...testDirectories(userDataRoot), userDataRoot }
}

/** Run the receiving import against a separate account. Only the machine's
 *  OAuth flow is scripted. It waits for the second SSH run to reach it. */
function machine(authorizeUri: string, address: string) {
  const target = account()
  const commands: string[] = []
  const inputs: string[] = []
  const shown: string[] = []
  const opened: string[] = []
  const ended: string[] = []
  const signIn = Promise.withResolvers<number>()
  const host: MachineSetupHost = {
    print: (line) => { shown.push(line) },
    error: (line) => { shown.push(line) },
    shellQuoted: (word) => `'${word}'`,
    openUrl: async (page) => {
      opened.push(page)
      return (await fetch(address)).ok
    },
    start: async (command, terminal, stdin) => {
      commands.push(command)
      const body = !Redacted.isRedacted(stdin) ? "" : new TextDecoder().decode(Redacted.value(stdin))
      inputs.push(body)
      terminal.say("raw secret diagnostic")
      if (command.includes("mcp login")) {
        terminal.output("Open this URL to authenticate notes:")
        terminal.output(`  ${authorizeUri}`)
        return { exited: signIn.promise, end: async () => { ended.push(command); signIn.resolve(1) } }
      }
      if (command.includes("mcp import")) {
        const file = join(target.userDataRoot, "stdin.json")
        await writeFile(file, body)
        const log = console.log
        try {
          console.log = terminal.output
          process.exitCode = 0
          await runMcp(["import", file], target, {
            createManager: (options) => createMcpManager({ ...options, connect: async ({ server, authProvider }) => {
              if (server === "notes" && !authProvider) throw new McpNeedsAuthError(server)
              return fakeConnection()
            } }),
          })
          return { exited: Promise.resolve(process.exitCode), end: async () => {} }
        } finally {
          console.log = log
        }
      }
      signIn.resolve(body.includes(address) ? 0 : 1)
      return { exited: Promise.resolve(0), end: async () => {} }
    },
  }
  return { target, host, shown, opened, commands, inputs, ended }
}

test("machine setup sends global settings and literal headers through stdin, then relays only the new browser return", async () => {
  const local = account()
  const { authorizeUri, address } = await browserLoginPage()
  const remote = machine(authorizeUri, address)
  await writeFile(globalConfigFile(local.userDataRoot), `
[mcp.servers.notes]
url = "https://notes.example/mcp"
client = "flywheel"
oauth = { client_id = "public", scope = "read", callback_port = 3118 }
[mcp.servers.key]
url = "https://key.example/mcp"
headers = { Accept = "text/plain" }
[mcp.servers.local]
command = "tool"
args = ["start"]
env = { MODE = "test", OAUTH_TOKEN = "never-env", ACCESS_TOKEN = "\${LOCAL_TOKEN}" }
enabled = false
`)
  const credentials = createMcpCredentialStore(accountAuthDir(local.userDataRoot))
  await credentials.save("notes", "https://notes.example/mcp", {
    tokens: { accessToken: Redacted.make("never-access"), tokenType: "Bearer", refreshToken: Redacted.make("never-refresh") },
    clientInformation: { clientId: "never-registration", clientSecret: Redacted.make("never-dynamic") },
    codeVerifier: Redacted.make("never-verifier"), clientSecret: Redacted.make("never-secret"),
  })
  await credentials.save("key", "https://key.example/mcp", { headers: { "X-Api-Key": Redacted.make("static-value") } })
  await installedCliNouns().get("mcp")?.machineSetup?.(local, remote.host)
  expect(remote.opened).toEqual([authorizeUri])
  expect(remote.shown.some((line) => line.includes("notes") && line.includes("signed in"))).toBe(true)
  expect(remote.commands.filter((line) => line.includes("mcp login"))).toHaveLength(1)
  expect(remote.inputs.join(" ")).not.toContain("never-")
  const exposed = [...remote.shown, ...remote.commands].join(" ")
  for (const privateWord of ["static-value", "never-", "test%2Bcode", "raw secret", authorizeUri]) expect(exposed).not.toContain(privateWord)
  const text = await readFile(globalConfigFile(remote.target.userDataRoot), "utf8")
  expect(text).not.toContain("static-value")
  expect(Bun.TOML.parse(text)).toMatchObject({ mcp: { servers: {
    local: { enabled: false, command: "tool", args: ["start"], env: { ACCESS_TOKEN: `\${LOCAL_TOKEN}` } },
    key: { headers: { Accept: "text/plain" } },
    notes: { client: "flywheel", oauth: { client_id: "public", scope: "read", callback_port: 3118 } },
  } } })
  const stored = createMcpCredentialStore(accountAuthDir(remote.target.userDataRoot))
  expect(remote.shown.join(" ")).toContain("OAUTH_TOKEN")
  expect(Redacted.value(stored.get("key", "https://key.example/mcp")?.headers?.["X-Api-Key"] ?? Redacted.make(""))).toBe("static-value")
})

test("repeated setup repairs missing static headers, keeps existing keys, and checks sign-in on the machine", async () => {
  const local = account()
  const remote = machine("unused", "unused")
  const config = `[mcp.servers.notes]
url = "https://notes.example/mcp"
[mcp.servers.public]
url = "https://public.example/mcp"
[mcp.servers.key]
url = "https://key.example/mcp"
`
  await writeFile(globalConfigFile(local.userDataRoot), config)
  await writeFile(globalConfigFile(remote.target.userDataRoot), config)
  const store = createMcpCredentialStore(accountAuthDir(remote.target.userDataRoot))
  await store.save("notes", "https://notes.example/mcp", { tokens: { accessToken: Redacted.make("remote-grant"), tokenType: "Bearer" } })
  await store.save("key", "https://key.example/mcp", { headers: { Authorization: Redacted.make("existing") } })
  await createMcpCredentialStore(accountAuthDir(local.userDataRoot)).save("key", "https://key.example/mcp", {
    headers: { authorization: Redacted.make("replacement"), "X-Api-Key": Redacted.make("missing") },
  })
  await installedCliNouns().get("mcp")?.machineSetup?.(local, remote.host)
  expect(remote.commands.filter((line) => line.includes("mcp login"))).toEqual([])
  const headers = store.get("key", "https://key.example/mcp")?.headers ?? {}
  expect(Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, Redacted.value(value)]))).toEqual({ Authorization: "existing", "X-Api-Key": "missing" })
})

test("repeated setup finishes a sign-in when only the description differs, and sends no description", async () => {
  const local = account()
  const { authorizeUri, address } = await browserLoginPage()
  const remote = machine(authorizeUri, address)
  const server = '[mcp.servers.notes]\nurl = "https://notes.example/mcp"\n'
  await writeFile(globalConfigFile(local.userDataRoot), `${server}[mcp.descriptions]\nnotes = "Mine"\n`)
  await writeFile(globalConfigFile(remote.target.userDataRoot), `${server}[mcp.descriptions]\nnotes = "Theirs"\n`)
  await installedCliNouns().get("mcp")?.machineSetup?.(local, remote.host)
  expect(remote.shown.some((line) => line.includes("notes") && line.includes("signed in"))).toBe(true)
  expect(remote.inputs.join(" ")).not.toContain("Mine")
  expect(await readFile(globalConfigFile(remote.target.userDataRoot), "utf8")).toContain('notes = "Theirs"')
})

test("an inline key cannot follow a URL template to a different host", async () => {
  const local = account()
  const remote = machine("unused", "unused")
  await writeFile(globalConfigFile(local.userDataRoot), `[mcp.servers.key]\nurl = "https://\${MCP_SETUP_TEST_HOST}/mcp"\nheaders = { "X-Api-Key" = "inline" }\n`)
  const previous = process.env.MCP_SETUP_TEST_HOST
  try {
    process.env.MCP_SETUP_TEST_HOST = "local.example"
    const start = remote.host.start
    await installedCliNouns().get("mcp")?.machineSetup?.(local, {
      ...remote.host,
      start: (...args) => {
        process.env.MCP_SETUP_TEST_HOST = "remote.example"
        return start(...args)
      },
    })
    expect(remote.shown.join(" ")).toContain("could not import")
    expect(createMcpCredentialStore(accountAuthDir(remote.target.userDataRoot)).get("key", "https://remote.example/mcp")).toBeUndefined()
  } finally {
    if (previous === undefined) delete process.env.MCP_SETUP_TEST_HOST
    else process.env.MCP_SETUP_TEST_HOST = previous
  }
})

test.each(["Enter", "Ctrl+C"])("manual sign-in: Enter skips one server, Ctrl+C stops setup (%s)", async (key) => {
  const local = account()
  const { authorizeUri, address } = await browserLoginPage()
  const remote = machine(authorizeUri, address)
  await writeFile(globalConfigFile(local.userDataRoot), '[mcp.servers.notes]\nurl = "https://notes.example/mcp"\n[mcp.servers.next]\ncommand = "tool"\n')
  const send = installedCliNouns().get("mcp")?.machineSetup
  const host = { ...remote.host, openUrl: async () => false }
  if (key === "Enter") {
    const questions: string[] = []
    await send?.(local, { ...host, prompt: async (question) => { questions.push(question); return "" } })
    expect(questions).toEqual(["Sign in to notes in the browser (Enter: skip) "])
    expect(remote.shown.join(" ")).toContain("skipped")
    expect(remote.shown.join(" ")).toContain("next: copied")
  } else {
    const interrupted = new Error("Interrupted")
    await expect(send?.(local, { ...host, prompt: async () => { throw interrupted } })).rejects.toBe(interrupted)
    expect(remote.commands.filter((line) => line.includes("mcp import"))).toHaveLength(1)
  }
  expect(remote.shown.join(" ")).toContain(authorizeUri)
  expect(remote.ended).toHaveLength(1)
  const released = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(address).port), fetch: () => new Response() })
  await released.stop(true)
})

test("a busy return port gives a usable later login, ends the login and still imports the next server", async () => {
  const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  try {
    const local = account()
    const remote = machine(`https://identity.example/?redirect_uri=${busy.url}callback&state=test`, `${busy.url}callback?state=test`)
    await writeFile(globalConfigFile(local.userDataRoot), '[mcp.servers.notes]\nurl = "https://notes.example/mcp"\n[mcp.servers.next]\ncommand = "tool"\n')
    await installedCliNouns().get("mcp")?.machineSetup?.(local, remote.host)
    expect(remote.shown.join(" ")).toContain("address bar on the machine")
    expect(remote.ended).toHaveLength(1)
    expect(remote.shown.join(" ")).toContain("flywheel mcp login notes")
    expect(remote.opened).toEqual([])
    expect(Bun.TOML.parse(await readFile(globalConfigFile(remote.target.userDataRoot), "utf8"))).toMatchObject({ mcp: { servers: { next: { command: "tool" } } } })
  } finally {
    await busy.stop(true)
  }
})
