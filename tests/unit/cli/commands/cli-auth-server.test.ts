import { beforeEach, describe, expect, it } from "bun:test"
import { Redacted } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AUTH_OPERATIONS, runAuth, type AuthCommandDependencies } from "../../../../src/cli/commands/auth.js"
import { authDir } from "../../../../src/infra/platform/files/paths.js"
import type { CatalogDiscovery } from "../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js"
import { AuthProfileManager } from "../../../../src/orchestration/auth/auth-profile-manager.js"
import { createServerSetup } from "../../../../src/orchestration/app-service/auth/login/server-setup.js"
import { composeRealmModuleSnapshot } from "../../../../src/orchestration/module-contract/module-composition.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { refusingLauncher } from "../../../helpers/launcher-fake.js"
import { installCustomProviders } from "../../../helpers/custom-providers.js"

const temporaryDirectory = temporaryDirectories()
const AUTHORED = '# settings\ntheme = "dark"\n'
const lines: string[] = []
const errorLines: string[] = []
const exitCodes: number[] = []
/** What each base URL's model list answers; any other base URL refuses the connection. */
let answers = new Map<string, CatalogDiscovery>()
const KEY = "sk-gateway-right-1234"
/** The keys that the person types, in order, and what each prompt asked. */
let keys: string[] = []
const prompts: { readonly question: string; readonly secret: boolean }[] = []

const dependencies: AuthCommandDependencies = {
  composition: (moduleIds) => composeRealmModuleSnapshot({ moduleIds }),
  actions: AUTH_OPERATIONS,
  prompt: async (question, options) => {
    prompts.push({ question, secret: options?.secret === true })
    return keys.shift() ?? ""
  },
  resolveKey: async (key) => Redacted.make(key),
  settleCatalog: () => Promise.resolve(),
  openBrowser: () => Promise.resolve(true),
  launcher: refusingLauncher,
  log: (...args) => lines.push(args.map(String).join(" ")),
  error: (...args) => errorLines.push(args.map(String).join(" ")),
  exit: (code) => {
    exitCodes.push(code)
    throw new Error("process.exit")
  },
  serverSetup: (ports) => createServerSetup({
    ...ports,
    listModels: async (baseUrl, _signal, headers) => baseUrl.startsWith("https://") && headers?.Authorization !== `Bearer ${KEY}`
      ? { kind: "auth-invalid", status: 401 }
      : answers.get(baseUrl) ?? { kind: "failed", reason: "transport" },
    probeRoute: async () => "present",
  }),
}

function account(source: string) {
  const userDataRoot = temporaryDirectory("cli-auth-local-")
  mkdirSync(userDataRoot, { recursive: true })
  const configPath = join(userDataRoot, "flywheel.toml")
  writeFileSync(configPath, source)
  const directories = { ...testDirectories("/scratch"), userDataRoot }
  const profiles = new AuthProfileManager({ ...directories, env: {} })
  const authFile = join(authDir(userDataRoot, "default"), "auth.json")
  return {
    auth: (args: string[]) => runAuth(args, directories, dependencies),
    /** Runs a command as `FLYWHEEL_AUTH_PROFILE=<selector> flywheel auth ...`. */
    authAs: async (selector: string, args: string[]) => {
      const previous = process.env.FLYWHEEL_AUTH_PROFILE
      process.env.FLYWHEEL_AUTH_PROFILE = selector
      try { await runAuth(args, directories, dependencies) } finally {
        if (previous === undefined) delete process.env.FLYWHEEL_AUTH_PROFILE
        else process.env.FLYWHEEL_AUTH_PROFILE = previous
      }
    },
    createProfile: (displayName: string) => profiles.create(displayName),
    file: () => readFileSync(configPath, "utf8"),
    credentials: () => existsSync(authFile) ? readFileSync(authFile, "utf8") : undefined,
  }
}

describe("flywheel auth add-server and remove-server", () => {
  beforeEach(() => {
    lines.length = 0
    errorLines.length = 0
    exitCodes.length = 0
    answers = new Map()
    keys = []
    prompts.length = 0
    installCustomProviders([])
  })

  it.each([["add-server", "remove-server"], ["add-local", "remove-local"]])("%s adds a server and prints its models without a prompt, and %s removes it again", async (add, remove) => {
    answers = new Map([["http://localhost:11434/v1", { kind: "rows", rows: [{ id: "inkling-2-mini:latest" }, { id: "qwen3:8b" }] }]])
    const test = account(AUTHORED)
    await test.auth([add, "localhost:11434"])
    expect(lines).toEqual(["Added ollama: 2 models at http://localhost:11434/v1.", "  inkling-2-mini:latest", "  qwen3:8b"])
    expect(test.file()).toBe(`${AUTHORED}\n[local_providers.ollama]\nbase_url = "http://localhost:11434/v1"\n`)
    lines.length = 0
    await test.auth([remove, "ollama"])
    expect(lines).toEqual(["Removed ollama from flywheel.toml."])
    expect(test.file()).toBe(AUTHORED)
    expect(exitCodes).toEqual([])
    expect(prompts).toEqual([])
  })

  it("asks for the key of a server that wants one, stores it, and removes the entry only after the logout", async () => {
    answers = new Map([["https://llm.corp.example/v1", { kind: "rows", rows: [{ id: "corp-alias" }] }]])
    const test = account(AUTHORED)
    keys = [KEY]
    await test.auth(["add-server", "https://llm.corp.example"])
    expect(prompts).toEqual([{ question: "Enter the API key of the server: ", secret: true }])
    expect(lines).toEqual(["https://llm.corp.example/v1 needs an API key (HTTP 401).", "Added corp: 1 model at https://llm.corp.example/v1.", "  corp-alias"])
    expect(test.file()).toBe(`${AUTHORED}\n[custom_providers.corp]\nbase_url = "https://llm.corp.example/v1"\n`)
    expect(JSON.parse(test.credentials() ?? "{}")).toMatchObject({ corp: { type: "api_key", key: KEY } })

    await expect(test.auth(["remove-server", "corp"])).rejects.toThrow("process.exit")
    expect(errorLines).toEqual(['"corp" still has its API key in the Default profile. Disconnect it there in Authentication, or run flywheel auth logout --provider corp with FLYWHEEL_AUTH_PROFILE set to "Default", then remove it.'])
    await test.auth(["logout", "--provider", "corp"])
    await test.auth(["remove-server", "corp"])
    expect(test.file()).toBe(AUTHORED)
    expect([...lines, ...errorLines].join("\n")).not.toContain(KEY)
  })

  it.each(["Personal", "Persnal"])("keeps an entry whose key another profile holds when FLYWHEEL_AUTH_PROFILE is %s, and names that profile", async (selector) => {
    answers = new Map([["https://llm.corp.example/v1", { kind: "rows", rows: [{ id: "corp-alias" }] }]])
    const test = account(AUTHORED)
    await test.createProfile("Personal")
    await test.createProfile("Work")
    keys = [KEY]
    await test.authAs("Work", ["add-server", "https://llm.corp.example"])
    const added = test.file()
    expect(added).toContain("[custom_providers.corp]")

    await expect(test.authAs(selector, ["remove-server", "corp"])).rejects.toThrow("process.exit")
    expect(errorLines).toEqual([expect.stringContaining('"corp" still has its API key in the Work profile.')])
    expect(test.file()).toBe(added)

    await test.authAs("Work", ["logout", "--provider", "corp"])
    await test.authAs(selector, ["remove-server", "corp"])
    expect(test.file()).toBe(AUTHORED)
  })

  it.each([
    ["sk-wrong", "https://llm.corp.example/v1 refused this API key (HTTP 401)."],
    ["", "API key must not be empty."],
  ])("saves nothing and exits 1 for the key %p", async (key, error) => {
    const test = account(AUTHORED)
    keys = [key]
    await expect(test.auth(["add-server", "https://llm.corp.example"])).rejects.toThrow("process.exit")
    expect(errorLines).toEqual([error])
    expect(exitCodes).toEqual([1])
    expect(test.file()).toBe(AUTHORED)
    expect(test.credentials()).toBeUndefined()
  })

  it("names the entry with --id", async () => {
    answers = new Map([["http://gpu:8000/v1", { kind: "rows", rows: [{ id: "m" }] }]])
    const test = account(AUTHORED)
    await test.auth(["add-local", "--id", "gpu", "gpu:8000"])
    expect(lines[0]).toBe("Added gpu: 1 model at http://gpu:8000/v1.")
  })

  it.each([
    [["add-local", "localhost:11434"], "Could not connect to http://localhost:11434/v1/models. Check that the server is running and the address is right."],
    [["add-local", "localhost:11434", "--id", "Bad"], "\"Bad\" cannot be used: provider ids must be lowercase, start with a letter, and use only a-z, 0-9, _ or - (max 32 chars)."],
    [["add-server"], "Usage: flywheel auth add-server <address> [--id <id>]"],
    [["add-server", "a:1", "b:2"], "Usage: flywheel auth add-server <address> [--id <id>]"],
    [["add-local", "a:1", "--id"], "--id requires a provider id."],
    [["remove-local", "ollama"], "flywheel.toml has no server \"ollama\"."],
    [["remove-server"], "Usage: flywheel auth remove-server <id>"],
  ])("exits 1 with the reason and writes nothing: %p", async (args, error) => {
    const test = account(AUTHORED)
    await expect(test.auth(args)).rejects.toThrow("process.exit")
    expect(errorLines).toEqual([error])
    expect(exitCodes).toEqual([1])
    expect(test.file()).toBe(AUTHORED)
  })
})
