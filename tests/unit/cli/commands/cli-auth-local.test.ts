import { beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AUTH_OPERATIONS, runAuth, type AuthCommandDependencies } from "../../../../src/cli/commands/auth.js"
import type { CatalogDiscovery } from "../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js"
import { createLocalProviderSetup } from "../../../../src/orchestration/app-service/auth/login/local-provider-setup.js"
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

const dependencies: AuthCommandDependencies = {
  composition: (moduleIds) => composeRealmModuleSnapshot({ moduleIds }),
  actions: AUTH_OPERATIONS,
  prompt: () => Promise.reject(new Error("add-local and remove-local never prompt")),
  resolveKey: () => Promise.resolve(undefined),
  settleCatalog: () => Promise.resolve(),
  openBrowser: () => Promise.resolve(true),
  launcher: refusingLauncher,
  log: (...args) => lines.push(args.map(String).join(" ")),
  error: (...args) => errorLines.push(args.map(String).join(" ")),
  exit: (code) => {
    exitCodes.push(code)
    throw new Error("process.exit")
  },
  localProviderSetup: (config) => createLocalProviderSetup({ config, listModels: async (baseUrl) => answers.get(baseUrl) ?? { kind: "failed", reason: "transport" } }),
}

function account(source: string) {
  const userDataRoot = temporaryDirectory("cli-auth-local-")
  mkdirSync(userDataRoot, { recursive: true })
  const configPath = join(userDataRoot, "flywheel.toml")
  writeFileSync(configPath, source)
  const directories = { ...testDirectories("/scratch"), userDataRoot }
  return { auth: (args: string[]) => runAuth(args, directories, dependencies), file: () => readFileSync(configPath, "utf8") }
}

describe("flywheel auth add-local and remove-local", () => {
  beforeEach(() => {
    lines.length = 0
    errorLines.length = 0
    exitCodes.length = 0
    answers = new Map()
    installCustomProviders([])
  })

  it("adds a server, prints its id and models, and removes it again", async () => {
    answers = new Map([["http://localhost:11434/v1", { kind: "rows", rows: [{ id: "inkling-2-mini:latest" }, { id: "qwen3:8b" }] }]])
    const test = account(AUTHORED)
    await test.auth(["add-local", "localhost:11434"])
    expect(lines).toEqual(["Added ollama: 2 models at http://localhost:11434/v1.", "  inkling-2-mini:latest", "  qwen3:8b"])
    expect(test.file()).toBe(`${AUTHORED}\n[local_providers.ollama]\nbase_url = "http://localhost:11434/v1"\n`)
    lines.length = 0
    await test.auth(["remove-local", "ollama"])
    expect(lines).toEqual(["Removed [local_providers.ollama] from flywheel.toml."])
    expect(test.file()).toBe(AUTHORED)
    expect(exitCodes).toEqual([])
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
    [["add-local"], "Usage: flywheel auth add-local <address> [--id <id>]"],
    [["add-local", "a:1", "b:2"], "Usage: flywheel auth add-local <address> [--id <id>]"],
    [["add-local", "a:1", "--id"], "--id requires a provider id."],
    [["remove-local", "ollama"], "flywheel.toml has no [local_providers.ollama] entry."],
    [["remove-local"], "Usage: flywheel auth remove-local <id>"],
  ])("exits 1 with the reason and writes nothing: %p", async (args, error) => {
    const test = account(AUTHORED)
    await expect(test.auth(args)).rejects.toThrow("process.exit")
    expect(errorLines).toEqual([error])
    expect(exitCodes).toEqual([1])
    expect(test.file()).toBe(AUTHORED)
  })

  it("lists both commands in the auth usage", async () => {
    await account(AUTHORED).auth([])
    const usage = lines.join("\n")
    expect(usage).toContain("add-local <address>")
    expect(usage).toContain("remove-local <id>")
  })
})
