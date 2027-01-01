/** The `cli` contribution domain, proven with a synthetic module whose noun
 *  the command line has never heard of: it declares one noun, the root guard
 *  recognizes the noun from the catalog alone, dispatch hands its verb the
 *  command context, and a project whose configuration turns the module off
 *  gets one refusal line and exit code 2, with no table edit anywhere in
 *  `src/cli/`. The module borrows a shipped module id, because the account
 *  config names modules only in the shipped vocabulary. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { canonicalDirectory, type StartupDirectories } from "../../../src/infra/platform/files/directory-authorities.js"
import { accountEventStoreDbFile, resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import { createRuntimeEventStore } from "../../../src/infra/substrate/store/sqlite-event-store.js"
import { createPersistentProcessManager } from "../../../src/infra/supervision/persistent/persistent-process-manager.js"
import type { LauncherContext } from "../../../src/infra/process-supervisor.js"
import { isSubcommand, subcommandDispatch, SUBCOMMANDS, type SubcommandDispatch } from "../../../src/cli/subcommands.js"
import * as runtimeAttach from "../../../src/cli/account-service/runtime-attach.js"
import { createAccountProjectRegistry } from "../../../src/orchestration/app-service/account/account-project-registry.js"
import type { FirstPartyModule } from "../../../src/orchestration/module-contract/module-catalog.js"
import type { CliCommandContext, CommandProcessResources } from "../../../src/orchestration/module-contract/cli-contribution.js"
import { temporaryDirectories, testDirectories } from "../../helpers/directories.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const invocations: { readonly args: readonly string[]; readonly context: CliCommandContext }[] = []

/** The account config selects modules by the shipped vocabulary, so the
 *  synthetic module takes one of its ids. Its noun is one that no shipped
 *  module declares. */
const PROBE_ID = "papercuts"

const probeModule = {
  id: PROBE_ID,
  dependencies: [],
  contributions: [
    { domain: "cli", id: "probe", value: {
      usage: "Usage: flywheel probe ping [args]",
      verbs: {
        ping: { syntax: "ping", description: "Answer with the arguments it was given.", run: (args, context) => { invocations.push({ args, context }) } },
        setup: { syntax: "setup", description: "Prepare an account for the module.", runsWhileOff: true, run: (args, context) => { invocations.push({ args, context }) } },
      },
    } },
  ],
} as const satisfies FirstPartyModule

const accountHomes = temporaryDirectories()

/** A project whose account config is `config`. */
function projectWith(config: string): StartupDirectories {
  const accountHome = canonicalDirectory(accountHomes("flywheel-module-noun-"), "account home")
  const userDataRoot = join(accountHome, ".flywheel")
  mkdirSync(userDataRoot, { recursive: true })
  writeFileSync(join(userDataRoot, "flywheel.toml"), config)
  return { ...testDirectories("/scratch/probe-project"), accountHome, userDataRoot }
}

/** A project whose account config turns off the modules `disabled` names. */
function projectDisabling(...disabled: string[]): StartupDirectories {
  return projectWith(`disabled_modules = [${disabled.map((id) => `"${id}"`).join(", ")}]\n`)
}

/** The dispatcher of `flywheel probe` over the synthetic catalog. */
async function probeDispatch(): Promise<SubcommandDispatch> {
  return await subcommandDispatch("probe", [probeModule]) ?? expect.unreachable("the catalog declares the probe noun")
}

/** No verb under test starts a process, so every launch authority refuses. */
const noLaunch = (): Promise<never> => Promise.reject(new Error("no verb under test starts a process"))
const launcher: LauncherContext = {
  scope: { spawnOwned: noLaunch, adoptOwned: noLaunch, open: () => launcher.scope, close: noLaunch },
  guardian: { openGeneration: noLaunch, pid: noLaunch },
  startGuardian: noLaunch,
}
const resources: CommandProcessResources = { persistentProcessManager: createPersistentProcessManager({ launch: noLaunch }), allowPersistentProcesses: false }

let errors: string[] = []
const originalError = console.error
const originalExitCode = process.exitCode ?? 0

beforeEach(() => {
  process.exitCode = originalExitCode
  invocations.length = 0
  errors = []
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
})

afterEach(() => {
  console.error = originalError
  process.exitCode = originalExitCode
})

describe("a synthetic module noun", () => {
  it("is recognized by the root guard from the catalog alone, and by nothing in the kernel table", async () => {
    expect(await isSubcommand("probe", [probeModule])).toBe(true)
    expect(await isSubcommand("probe")).toBe(false)
    expect(Object.hasOwn(SUBCOMMANDS, "probe")).toBe(false)
  })

  it("dispatches the enabled verb with its command context and the noun's declared leading option", async () => {
    const directories = projectDisabling()
    const local = { ...probeModule, contributions: [{ domain: "cli", id: "probe", value: { ...probeModule.contributions[0].value, leadingOptions: ["--local"] } }] } as const satisfies FirstPartyModule
    const dispatch = await subcommandDispatch("probe", [local]) ?? expect.unreachable("the catalog declares the probe noun")
    await dispatch(["--local", "ping", "--json", "x"], directories, launcher, resources)

    expect(errors).toEqual([])
    expect(process.exitCode).toBe(originalExitCode)
    expect(invocations).toHaveLength(1)
    expect(invocations[0]?.args).toEqual(["--local", "--json", "x"])
    expect(invocations[0]?.context).toEqual({ directories, launcher, resources, accountRequest: expect.any(Function), prompt: expect.any(Function), cancelledPromptStatus: expect.any(Function), enabledModuleIds: expect.any(Array), machineSetups: expect.any(Array), machineEstimates: expect.any(Array), machineEnrollments: expect.any(Array) })
  })

  it("answers a missing verb with the usage, and an unknown one with only the reason and the help command, on stderr with exit code 2", async () => {
    const dispatch = await probeDispatch()

    const directories = projectDisabling()
    await dispatch([], directories, launcher, resources)
    await dispatch(["pong"], directories, launcher, resources)
    await dispatch(["--json", "ping"], directories, launcher, resources)

    expect(errors).toEqual([
      "Usage: flywheel probe ping [args]",
      "Unknown flywheel probe command: pong\nRun 'flywheel probe --help' for usage.",
      "Unknown flywheel probe option: --json\nRun 'flywheel probe --help' for usage.",
    ])
    expect(process.exitCode).toBe(2)
    expect(invocations).toEqual([])
  })

  it("prints the noun's usage to stdout with exit code 0 for help, also when the project turns the module off", async () => {
    const dispatch = await probeDispatch()
    const printed: string[] = []
    const originalLog = console.log
    console.log = (...args: unknown[]) => { printed.push(args.map(String).join(" ")) }
    try {
      const directories = projectDisabling(PROBE_ID)
      for (const help of ["help", "--help", "-h"]) await dispatch([help], directories, launcher, resources)
    } finally {
      console.log = originalLog
    }

    expect(printed).toEqual(["Usage: flywheel probe ping [args]", "Usage: flywheel probe ping [args]", "Usage: flywheel probe ping [args]"])
    expect(errors).toEqual([])
    expect(process.exitCode).toBe(originalExitCode)
    expect(invocations).toEqual([])
  })

  it("answers a help flag after the verb with the noun's usage, unless the flag follows -- or the verb answers help itself while it can run", async () => {
    const explain = { syntax: "explain", description: "Print help of its own.", answersHelp: true, run: (args: readonly string[], context: CliCommandContext) => { invocations.push({ args, context }) } } as const
    const helpModule = { ...probeModule, contributions: [{ domain: "cli", id: "probe", value: { ...probeModule.contributions[0].value, verbs: { ...probeModule.contributions[0].value.verbs, explain } } }] } as const satisfies FirstPartyModule
    const dispatch = await subcommandDispatch("probe", [helpModule]) ?? expect.unreachable("the catalog declares the probe noun")
    const printed: string[] = []
    const originalLog = console.log
    console.log = (...args: unknown[]) => { printed.push(args.map(String).join(" ")) }
    try {
      const directories = projectDisabling()
      await dispatch(["ping", "x", "--help"], directories, launcher, resources)
      await dispatch(["ping", "-h"], directories, launcher, resources)
      await dispatch(["explain", "--help"], projectDisabling(PROBE_ID), launcher, resources)
      await dispatch(["ping", "--", "tool", "--help"], directories, launcher, resources)
      await dispatch(["explain", "-h"], directories, launcher, resources)
    } finally {
      console.log = originalLog
    }

    expect(printed).toEqual(["Usage: flywheel probe ping [args]", "Usage: flywheel probe ping [args]", "Usage: flywheel probe ping [args]"])
    expect(errors).toEqual([])
    expect(process.exitCode).toBe(originalExitCode)
    expect(invocations.map(({ args }) => args)).toEqual([["--", "tool", "--help"], ["-h"]])
  })

  it("refuses with one line and exit code 2 when the project turns the module off", async () => {
    await (await probeDispatch())(["ping"], projectDisabling(PROBE_ID), launcher, resources)

    expect(errors).toEqual([`flywheel probe is unavailable: ${PROBE_ID} is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml.`])
    expect(process.exitCode).toBe(2)
    expect(invocations).toEqual([])
  })

  it("runs a verb that prepares an account for the module while the project turns the module off", async () => {
    await (await probeDispatch())(["setup", "--home", "x"], projectDisabling(PROBE_ID), launcher, resources)

    expect(errors).toEqual([])
    expect(process.exitCode).toBe(originalExitCode)
    expect(invocations.map(({ args }) => args)).toEqual([["--home", "x"]])
  })
})

describe("a shipped module noun", () => {
  it.each([
    { off: "learning", noun: "skills", verb: "list" },
    { off: "remote", noun: "remote", verb: "status" },
    // Workflows builds on Skills, so the module to turn on is Skills (PI-CAP-018).
    { off: "skills", noun: "workflow", verb: "verify" },
  ])("refuses $noun when the account config disables $off, and says how to turn it on", async ({ off, noun, verb }) => {
    const directories = projectDisabling(off)

    expect(Object.hasOwn(SUBCOMMANDS, noun)).toBe(false)
    const dispatch = await subcommandDispatch(noun)
    expect(dispatch).toBeDefined()
    await dispatch?.([verb], directories, launcher, resources)

    expect(errors).toEqual([`flywheel ${noun} is unavailable: ${off} is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml.`])
    expect(process.exitCode).toBe(2)
  })

  it("reads the selection that a file with an earlier spelling states, and leaves the file as it is", async () => {
    const config = 'disabled_modules = ["benchmark", "learning"]\n'
    const directories = projectWith(config)
    const dispatch = await subcommandDispatch("memory") ?? expect.unreachable("the learning module declares the memory noun")
    await dispatch(["show"], directories, launcher, resources)

    expect(errors).toEqual(["flywheel memory is unavailable: learning is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml."])
    expect(readFileSync(join(directories.userDataRoot, "flywheel.toml"), "utf8")).toBe(config)
  })

  it("names a selection that it cannot use before it runs a verb on the default modules", async () => {
    await (await probeDispatch())(["ping"], projectWith('disabled_modules = ["telepathy"]\n'), launcher, resources)

    expect(errors).toEqual(['flywheel.toml disabled_modules contains unknown id "telepathy". Flywheel uses the default modules until you fix it.'])
    expect(invocations).toHaveLength(1)
  })

  it("only the idle check reaches the account while Cloud agents are off", async () => {
    const dispatch = await subcommandDispatch("cloud-agents") ?? expect.unreachable("the catalog declares cloud-agents")
    const directories = projectDisabling("cloud-agents")
    using attach = spyOn(runtimeAttach, "createAccountRuntimeAttach").mockImplementation(() => { throw new Error("account contacted") })
    await dispatch(["status"], directories, launcher, resources)
    expect(process.exitCode).toBe(2)
    expect(attach).not.toHaveBeenCalled()
    await expect(dispatch(["status", "--check-idle"], directories, launcher, resources)).rejects.toThrow("account contacted")
  })

  it("uses the selected AWS profile for both remote setup and machine management", async () => {
    const dispatch = await subcommandDispatch("remote") ?? expect.unreachable("the remote module declares the remote noun")
    const directories = projectWith("")
    using spawn = spyOn(launcher.scope, "spawnOwned")
    using _stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    for (const args of [["setup", "--fresh", "--repository", "org/app"], ["status"]]) {
      await dispatch(["machines", ...args, "--aws", "--aws-profile", "mine", "--region", "us-east-2"], directories, launcher, resources)
      expect(spawn.mock.calls.at(-1)?.[0]).toEqual(["aws", "sts", "get-caller-identity", "--no-cli-pager", "--output", "json", "--profile", "mine", "--region", "us-east-2"])
      expect(process.exitCode).toBe(1)
      spawn.mockClear()
    }
  })

  // An older release can serve this computer from the same files while setup
  // runs, so setup leaves every shape that this release would convert.
  it.each([
    ["an earlier theme and module id", 'theme = "cursor"\ndisabled_modules = ["benchmark"]\n'],
    ["an account setting that each profile now has", "[subscription_usage]\nalert_thresholds = [50, 90]\n"],
    ["a profile name with a capital letter", '[profiles.Work.roles.chat]\nmodel = "claude-opus-5"\n'],
  ])("sets up another machine without a change to this account's config with %s, its profiles or its stores", async (_state, config) => {
    const directories = projectWith(config)
    const projectRoot = join(directories.accountHome, "app")
    const profile = join(directories.userDataRoot, "auth", "profiles", "Work")
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    writeFileSync(join(profile, "profile.json"), '{"displayName":"Work"}')
    const projectStore = resolveEventStoreDbFile(projectStateDir(projectRoot))
    mkdirSync(dirname(projectStore), { recursive: true })
    await createRuntimeEventStore(projectStore).close()
    const registry = createAccountProjectRegistry({ ...directories, lane: "dev" })
    await registry.record({ projectRoot, label: "app", lastAttachedAt: 1 })
    await registry.dispose()
    const files = [
      join(directories.userDataRoot, "flywheel.toml"),
      ...[join(directories.userDataRoot, "auth"), dirname(accountEventStoreDbFile(directories.userDataRoot)), dirname(projectStore)]
        .flatMap((folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))),
    ]
    const contents = () => files.map((file) => [file, readFileSync(file).toString("base64")])
    const before = contents()
    const dispatch = await subcommandDispatch("remote") ?? expect.unreachable("the remote module declares the remote noun")

    const shown: string[] = []
    const show = (text: string | Uint8Array): boolean => shown.push(String(text)) > 0
    const outputs = [spyOn(process.stdout, "write").mockImplementation(show), spyOn(process.stderr, "write").mockImplementation(show), spyOn(console, "log").mockImplementation(show)]
    try {
      await dispatch(["machines", "setup", "--help"], directories, launcher, resources)
      expect(process.exitCode).toBe(originalExitCode)
      await dispatch(["machines", "setup", "--clone", "app", "--profile", "work", "ssh", "box.invalid"], directories, launcher, resources)
    } finally {
      for (const output of outputs) output.mockRestore()
    }

    // The clone read the project and the profile here, and ended where it would start SSH.
    expect(shown.join("")).toContain("Setup could not pair with the machine over SSH.")
    expect(contents()).toEqual(before)
  })
})
