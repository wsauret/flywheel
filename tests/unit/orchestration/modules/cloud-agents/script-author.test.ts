import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createProjectTasks } from "../../../../../src/orchestration/app-service/executor/project-tasks.js"
import { ProjectExecutionStopping } from "../../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { decodeScriptAnswer, type ScriptRequest, WRITE_SCRIPT_TASK } from "../../../../../src/orchestration/modules/cloud-agents/setup/script-request.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { asModelClient } from "../../agent-runtime/_model-client.js"
import { makeMockOwnedProcess, ownedSpawnProbe, streamOf } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

const temporary = temporaryDirectories()
const MODEL = "gpt-6-luna"
const SCRIPT = "#!/usr/bin/env bash\nset -euo pipefail\necho ready\n"
const OWN = "#!/usr/bin/env bash\nset -euo pipefail\nmissing-tool\n"
/** The name that Git gives to a file with this text. */
const blob = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex")
/** The failed build of the script `text`, which held the private files `held`. */
const failedOn = (text: string, log = "missing-tool: not found", held: { readonly [path: string]: string } = {}): ScriptRequest =>
  ({ failedBuild: { setupScript: `100755 ${blob(text)}`, privateFiles: Object.fromEntries(Object.entries(held).map(([path, content]) => [path, blob(content)])), reason: "The setup script failed.", log } })
const FAILED = failedOn(OWN)

const SECRET_SCRIPT = `${OWN}export TOKEN=ghp_${"a1B2".repeat(9)}\n`

/** Lines that hold a credential in a form that no key format tells. */
const CREDENTIAL_LINES = [
  "export DB_PASSWORD=synthetic-script-8372",
  "DB_PASSWORD='abc' ./migrate",
  "# DB_PASSWORD=synthetic-script-8372",
  `export DB_PASSWORD="\${DB_PASSWORD:-synthetic-script-8372}"`,
  `: "\${DB_PASSWORD:=synthetic-script-8372}"`,
  'export DB_PASSWORD="synthetic-script-8372$SUFFIX"',
  'echo "//registry.example/:_authToken=synthetic-script-8372" > ~/.npmrc',
  "  password: synthetic-script-8372",
  `echo '{"user":"me","password":"synthetic-script-8372"}' > login.json`,
  "npm config set //registry.example/:_authToken synthetic-script-8372",
  "tool login --token \\\n  synthetic-script-8372",
  'ROWS="$(tool list --password synthetic-script-8372)"',
  "psql postgres://me:synthetic-script-8372@db.example/app",
  "curl -u me:synthetic-script-8372 https://registry.example",
  'curl -H "Authorization: Basic synthetic-script-8372" https://registry.example',
  "mysql -u root -psynthetic-script-8372",
  "echo synthetic-script-8372 | docker login -u me --password-stdin",
]
/** What names a credential without holding one. */
const REFERENCES = `${SCRIPT}${[
  'export DB_PASSWORD="$(openssl rand -hex 16)"',
  `export NPM_TOKEN="\${NPM_TOKEN:-}" CI_TOKEN="\${CI_TOKEN:-$NPM_TOKEN}" EMPTY_TOKEN=""`,
  `if [ -n "\${NPM_TOKEN:+x}" ]; then echo "//registry.example/:_authToken=\${NPM_TOKEN}" > ~/.npmrc; fi`,
  `echo '//registry.example/:_authToken=\${NPM_TOKEN}' >> ~/.npmrc`,
  'echo "DB_PASSWORD=" >> settings.txt',
  `curl -H "Authorization: Bearer $NPM_TOKEN" -u "me:$NPM_TOKEN" "https://me:\${NPM_TOKEN}@registry.example"`,
  `printf '%s' "$NPM_TOKEN" | docker login -u me --password-stdin`,
  "export TOKEN_FILE=/run/token GOOGLE_APPLICATION_CREDENTIALS=/home/agent/login.json POSTGRES_HOST_AUTH_METHOD=trust",
  "git config --global credential.helper store",
  "pip install detect-secrets==1.5.0",
  'echo "No token: private packages are left out."',
].join("\n")}\n`

interface Call { readonly name: string; readonly input: { readonly [key: string]: string | number } }
const submit = (script: string): Call => ({ name: "submit", input: { script } })
const read = (path: string): Call => ({ name: "read_file", input: { path } })

interface Given {
  /** The project's files by path, which Git lists. */
  readonly files?: { readonly [path: string]: string }
  /** What the model calls at each of its requests. It ends without a call after the last one. */
  readonly calls?: readonly (Call | (() => Call | Promise<Call>))[]
  readonly gitIgnoresScript?: boolean
  readonly bashRefuses?: string
}

/** A project whose executor runs the real task over the real agent runner, with a model that plays `calls`. */
function project({ files = {}, calls = [], gitIgnoresScript = false, bashRefuses }: Given = {}) {
  const projectRoot = temporary("setup-script-")
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(projectRoot, path)), { recursive: true })
    writeFileSync(join(projectRoot, path), content)
  }
  const requests: StreamOptions[] = []
  const runs: AgentOptions[] = []
  const commands: (readonly string[])[] = []
  const exits = (code: number, stdout = "", stderr = "") => makeMockOwnedProcess({ stdout: streamOf(stdout), stderr: streamOf(stderr), exited: Promise.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" }) })
  const capture = async () => ({ ...roleCapture([MODEL], { chat: { model: MODEL } }), admit: () => ({ createLLMClient: client, createAgent: () => { throw new Error("This capture constructs clients only") } }) })
  const client = async (model: string) => asModelClient({
    accessProvider: "openai_api", modelFamily: "openai", model, contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(options) {
      requests.push(options)
      const played = calls[requests.length - 1]
      const call = typeof played === "function" ? await played() : played
      if (call === undefined) yield { kind: "text_delta", text: "I am done.", blockKey: "b0" }
      else yield { kind: "tool_use", toolCall: { id: `call-${requests.length}`, ...call } }
      yield { kind: "done", stopReason: call === undefined ? "end_turn" : "tool_use" }
    },
  })
  const tasks = createProjectTasks(composeFirstPartyModules, {
    directories: testDirectories(projectRoot),
    launcher: {
      async spawnOwned(command) {
        commands.push(command)
        if (command.includes("ls-files")) return exits(0, Object.keys(files).map((path) => `${path}\0`).join(""))
        if (command.includes("check-ignore")) return exits(gitIgnoresScript ? 0 : 1)
        if (command[0] === "bash") return bashRefuses === undefined ? exits(0) : exits(2, "", bashRefuses)
        return await ownedSpawnProbe(() => { throw new Error(`Unexpected command: ${command.join(" ")}`) }).spawnOwned(command)
      },
    },
    models: async () => ({ createAgent: (options) => { runs.push(options); return newTestRunner(options, client, undefined, capture) }, captureProviderConnection: capture, moduleSelection: composeFirstPartyModules }),
  })
  const path = join(projectRoot, ".agents/setup")
  return {
    projectRoot, path, requests, runs, commands, tasks,
    script: () => existsSync(path) ? readFileSync(path, "utf8") : undefined,
    write: async (request: ScriptRequest = {}, signal = new AbortController().signal) => decodeScriptAnswer(await tasks.run({ module: "cloud-agents", task: WRITE_SCRIPT_TASK, input: request }, signal)),
    /** What each tool call of the model answered, in order. */
    answers: () => JSON.stringify(requests.at(-1)?.messages),
  }
}

describe("the model that writes the setup script", () => {
  test("reads the project and leaves one uncommitted executable script, with only its own tools and on this computer", async () => {
    const { write, script, path, requests, runs, commands } = project({
      files: { "package.json": '{"packageManager":"bun@1.4.4"}' },
      calls: [{ name: "list_files", input: {} }, read("package.json"), submit(SCRIPT)],
    })
    expect(await write()).toEqual({ kind: "written" })
    expect(script()).toBe(SCRIPT)
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o755)
    expect(requests).toHaveLength(3)
    for (const { tools } of requests) expect(tools.map(({ name }) => name).toSorted()).toEqual(["list_files", "read_file", "submit"])
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("bun@1.4.4")
    expect(renderSystemPrompt(requests[0]!.systemPrompt)).toContain("Debian 13")
    // No session shows the run, and no machine holds it.
    expect(runs[0]).toMatchObject({ runtimeSurfaces: {}, conversation: { kind: "stateless" }, lifecycle: { kind: "one-shot" }, agentsMd: "" })
    // It stages and commits nothing.
    expect(commands.filter(([program]) => program === "git").map((command) => command[4])).toEqual(["check-ignore", "ls-files"])
  })

  test("corrects the script that made a build fail, from its log", async () => {
    const { write, script, requests } = project({ files: { ".agents/setup": OWN }, calls: [submit(OWN), submit(SCRIPT)] })
    expect(await write(FAILED)).toEqual({ kind: "written" })
    expect(script()).toBe(SCRIPT)
    const [first, second] = requests.map(({ messages }) => JSON.stringify(messages))
    expect(first).toContain("missing-tool: not found")
    expect(first).toContain("set -euo pipefail")
    // The script that failed is no correction.
    expect(second).toContain("Change what made the build fail.")
  })

  test("never overwrites a script that the person saves meanwhile", async () => {
    const edited: Given = { files: { ".agents/setup": OWN } }
    const editing = project({ ...edited, calls: [() => { writeFileSync(editing.path, "mine\n"); return submit(SCRIPT) }] })
    expect(await editing.write(FAILED)).toEqual({ kind: "kept" })
    expect(editing.script()).toBe("mine\n")
    const creating = project({ calls: [() => { mkdirSync(dirname(creating.path)); writeFileSync(creating.path, "mine\n"); return submit(SCRIPT) }] })
    expect(await creating.write()).toEqual({ kind: "kept" })
    expect(creating.script()).toBe("mine\n")
    // The person corrected the script after the build failed and before the executor read it.
    const corrected = project({ files: { ".agents/setup": "mine\n" }, calls: [submit(SCRIPT)] })
    expect(await corrected.write(FAILED)).toEqual({ kind: "kept" })
    expect([corrected.script(), corrected.requests.length]).toEqual(["mine\n", 0])
    // One that is there before the model starts needs no model.
    const there = project(edited)
    expect(await there.write()).toEqual({ kind: "kept" })
    expect(there.requests).toEqual([])
  })

  test("gives the model no environment file, no secret, and no file behind a link or outside the project", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`
    const outside = temporary("outside-")
    writeFileSync(join(outside, "private.txt"), "outside text")
    const made = project({
      files: { ".env": "TOKEN=environment", "api/.env.local": "TOKEN=environment", "notes.md": `the key is ${secret}`, "linked.txt": "" , "real.txt": "" },
      calls: [{ name: "list_files", input: {} }, read(".env"), read("notes.md"), read("linked/private.txt"), read("../outside"), { name: "submit", input: { blocked: "It needs a person." } }],
    })
    symlinkSync(outside, join(made.projectRoot, "linked"), "junction")
    expect(await made.write()).toEqual({ kind: "blocked", reason: "It needs a person." })
    const seen = made.answers()
    expect(seen).toContain("notes.md\\nlinked.txt")
    expect(seen).toContain("the key is ")
    expect(seen).toContain("is an environment file")
    for (const absent of ["TOKEN=environment", "api/.env.local", secret, "outside text"]) expect(seen).not.toContain(absent)
    expect(made.script()).toBeUndefined()
  })

  test("gives the model no file that holds a login, and no value of a withheld file from the log", async () => {
    const privateFiles = { ".pgpass": "host:5432:db:name:synthetic-pg\\:value", ".docker/config.json": '{"auths":{"registry":{"auth":"synthetic-docker"}}}' }
    const npmrc = "//registry.example/:_password=c3ludGhldGlj\nregistry=https://registry.example/\n"
    const log = [
      "ic-tail-of-a-cut-value", "DB_PASSWORD=synthetic-env-8372", "connecting with synthetic-env-8372", "auth c3ludGhldGlj was refused", "using synthetic-pg:value and synthetic-docker",
      "registry password: synthetic-reg-3182", "fetch https://user:synthetic-url-1@registry.example/pkg", "missing-tool: not found",
    ].join("\n")
    const env = "DB_PASSWORD=synthetic-env-8372\nCUT=synthetic-tail-of-a-cut-value\n"
    const made = project({
      files: { ...privateFiles, ".agents/setup": OWN, ".npmrc": npmrc, ".env": env, "conf.yml": "db:\n  password: synthetic-conf-5\n  port: 5432\n" },
      calls: [{ name: "list_files", input: {} }, read(".npmrc"), read("conf.yml"), submit(SCRIPT)],
    })
    // Git ignores this one since the build, so it lists the file no more.
    writeFileSync(join(made.projectRoot, ".env.build"), "GREETING=synthetic-words\n")
    expect(await made.write(failedOn(OWN, `${log}\nhello synthetic-words`, { ...privateFiles, ".npmrc": npmrc, ".env": env, ".env.build": "GREETING=synthetic-words\n" }))).toEqual({ kind: "written" })
    const seen = made.answers()
    for (const shown of ["missing-tool: not found", "connecting with ", "a file that can hold a login", "port: 5432"]) expect(seen).toContain(shown)
    for (const absent of ["synthetic-", "c3ludGhldGlj", "tail-of-a-cut-value"]) expect(seen).not.toContain(absent)
  })

  test("gives the model no value from the log as a loader of environment files reads it, also a short one", async () => {
    const env = [
      "DB_PASSWORD=synthetic-env-8372#comment", "OLD=synthetic-first-1#comment", "OLD=synthetic-second-2#comment",
      'NOTE="synthetic line one', 'synthetic line two"', "API_TOKEN=q7z", "export PIN_SECRET=red # short", "PORT=80",
    ].join("\n")
    const log = [
      "connecting with synthetic-env-8372", "first synthetic-first-1", "second synthetic-second-2", "note synthetic line two",
      "signing in with q7z", "tool -pq7z", "color red", "listening on 80", "missing-tool: not found",
    ].join("\n")
    const made = project({ files: { ".agents/setup": OWN, ".env": env }, calls: [submit(SCRIPT)] })
    expect(await made.write(failedOn(OWN, log, { ".env": env }))).toEqual({ kind: "written" })
    const seen = JSON.stringify(made.requests[0]?.messages)
    for (const shown of ["connecting with [redacted secret]", "signing in with [redacted secret]", "color [redacted secret]", "listening on 80", "missing-tool: not found"]) expect(seen).toContain(shown)
    for (const absent of ["synthetic", "q7z", "color red"]) expect(seen).not.toContain(absent)
  })

  test.each<[string, (path: string) => void]>([
    ["changed", (path) => { writeFileSync(path, "DB_PASSWORD=synthetic-new-1\n") }],
    ["removed", (path) => { rmSync(path) }],
    ["replaced by a folder", (path) => { rmSync(path); mkdirSync(path) }],
  ])("gives no model the log of a build whose environment file was %s since then", async (_case, change) => {
    const env = "DB_PASSWORD=synthetic-env-8372\n"
    const made = project({ files: { ".agents/setup": OWN, ".env": env }, calls: [submit(SCRIPT)] })
    const request = failedOn(OWN, "connecting with synthetic-env-8372\nmissing-tool: not found", { ".env": env })
    change(join(made.projectRoot, ".env"))
    expect(await made.write(request)).toEqual({ kind: "outdated" })
    expect([made.requests, made.script()]).toEqual([[], OWN])
  })

  test("gives no model the log of a build that does not name its private files", async () => {
    const made = project({ files: { ".agents/setup": OWN }, calls: [submit(SCRIPT)] })
    const { failedBuild } = FAILED
    if (failedBuild === undefined) throw new Error("The request names no build")
    const { privateFiles: _, ...unnamed } = failedBuild
    expect(await made.write({ failedBuild: unnamed })).toEqual({ kind: "outdated" })
    expect(made.requests).toEqual([])
  })

  test("sends back a script that cannot work or holds a secret, and writes only one that passes", async () => {
    const made = project({ calls: [submit("echo no header"), submit(`${SCRIPT}export TOKEN=ghp_${"a1B2".repeat(9)}\n`), submit(SCRIPT.trimEnd())] })
    expect(await made.write()).toEqual({ kind: "written" })
    expect(made.answers()).toContain("The first line must be exactly #!/usr/bin/env bash.")
    expect(made.answers()).toContain("looks like a secret")
    expect(made.script()).toBe(SCRIPT)
    if (process.platform === "win32") return
    const refused = project({ calls: [submit(SCRIPT)], bashRefuses: "line 3: syntax error" })
    await expect(refused.write()).rejects.toThrow("The model ended without a setup script.")
    expect(refused.answers()).toContain("line 3: syntax error")
    expect(refused.script()).toBeUndefined()
  })

  test.each(CREDENTIAL_LINES)("neither sends nor saves a script with the line %s", async (line) => {
    const held = `${OWN}${line}\n`
    const existing = project({ files: { ".agents/setup": held }, calls: [submit(SCRIPT)] })
    expect(await existing.write(failedOn(held))).toEqual({ kind: "blocked", reason: expect.stringContaining("looks like a secret") })
    expect([existing.requests, existing.script()]).toEqual([[], held])
    const submitted = project({ calls: [submit(`${SCRIPT}${line}\n`), submit(SCRIPT)] })
    expect(await submitted.write()).toEqual({ kind: "written" })
    expect(submitted.answers()).toContain("looks like a secret")
    expect(submitted.script()).toBe(SCRIPT)
  })

  test("sends and saves a script that only refers to credentials", async () => {
    const made = project({ files: { ".agents/setup": REFERENCES }, calls: [submit(`${REFERENCES}echo corrected\n`)] })
    expect(await made.write(failedOn(REFERENCES))).toEqual({ kind: "written" })
    expect(JSON.stringify(made.requests[0]?.messages)).toContain("detect-secrets")
    expect(made.script()).toBe(`${REFERENCES}echo corrected\n`)
  })

  test.each([
    ["Git ignores the script", { gitIgnoresScript: true }, {}, "Git ignores .agents/setup"],
    ["the script holds a secret", { files: { ".agents/setup": SECRET_SCRIPT } }, failedOn(SECRET_SCRIPT), "looks like a secret"],
    ["the log says nothing but values", { files: { ".agents/setup": OWN, ".env": "GREETING=synthetic words" } }, failedOn(OWN, "synthetic words\nGREETING=synthetic words"), "Read the log"],
  ] as const)("asks the person instead of a model when %s", async (_case, given, request, reason) => {
    const made = project(given)
    expect(await made.write(request)).toEqual({ kind: "blocked", reason: expect.stringContaining(reason) })
    expect(made.requests).toEqual([])
  })

  test("asks the person when the script or its folder is a link", async () => {
    const outside = temporary("outside-")
    writeFileSync(join(outside, "setup"), OWN)
    const folder = project()
    symlinkSync(outside, join(folder.projectRoot, ".agents"), "junction")
    expect(await folder.write(FAILED)).toMatchObject({ kind: "blocked", reason: expect.stringContaining("is a link") })
    expect(folder.requests).toEqual([])
    expect(readFileSync(join(outside, "setup"), "utf8")).toBe(OWN)
  })

  test("stops at its limit of requests, and at once when it is withdrawn or the executor stops", async () => {
    const endless = project({ files: { a: "a" }, calls: Array.from({ length: 100 }, () => read("a")) })
    await expect(endless.write()).rejects.toThrow("The model")
    // The runner adds a few requests that ask a run at its limit to wind down.
    expect(endless.requests.length).toBeLessThan(50)

    const withdrawal = new AbortController()
    const withdrawn = project({ calls: [() => { withdrawal.abort(new Error("Cloud agents are being removed.")); return submit(SCRIPT) }] })
    await expect(withdrawn.write({}, withdrawal.signal)).rejects.toThrow("Cloud agents are being removed.")
    expect(withdrawn.script()).toBeUndefined()

    const stopped = project({ calls: [() => { expect(stopped.tasks.running()).toBe(true); stopped.tasks.stop(); return submit(SCRIPT) }] })
    await expect(stopped.write()).rejects.toBeInstanceOf(ProjectExecutionStopping)
    await stopped.tasks.settled()
    expect(stopped.tasks.running()).toBe(false)
    expect(stopped.script()).toBeUndefined()
    await expect(stopped.write()).rejects.toBeInstanceOf(ProjectExecutionStopping)
  })
})
