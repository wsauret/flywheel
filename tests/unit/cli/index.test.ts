import { describe, expect, spyOn, test } from "bun:test"
import { join, resolve as resolvePath } from "node:path"
import { fileURLToPath } from "node:url"
import { runsThroughBun } from "../../../src/infra/platform/cli-subprocess.js"

import * as runtimeLaunch from "../../../src/cli/account-service/runtime-launch.js"
import { importComposing } from "../../../src/cli/composition/module-registries.js"
import { runCliCommand } from "../../../src/cli/main.js"
import { subcommandDispatch, type SubcommandDispatch } from "../../../src/cli/subcommands.js"
import { DebugLog, listDebugLogFiles, scanDebugLogFiles } from "../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../src/infra/diagnostics/log.js"
import { guardianCommand } from "../../../src/infra/process-supervisor.js"
import { EXECUTABLE_ROLES, internalExecutableRole } from "../../../src/infra/platform/executable-roles.js"
import type { OwnedProcess } from "../../../src/infra/supervision/launch/owned-subprocess.js"
import { temporaryDirectories, testDirectories } from "../../helpers/directories.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const { createCliLauncher } = runtimeLaunch
const temporaryDirectory = temporaryDirectories()

// The serve command loads this code at its first use. A cold disk can take
// longer to read it than a test may run, so it loads with this file.
await importComposing(() => import("../../../src/cli/account-service/serve.js"))

/** A container that records how it ended, so a scope's close is observable
 *  without a real process. */
function fakeOwned(pid: number, ended: string[]): OwnedProcess {
  let settle: () => void = () => {}
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; statusOf: "payload"; ownership: "surrendered" }>((resolve) => {
    settle = () => resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
  })
  return {
    pid,
    token: `owned:${pid}`,
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    exited,
    terminate() {
      ended.push(`terminate:${pid}`)
      settle()
      return exited
    },
  }
}

function fakeSupervisor() {
  const ended: string[] = []
  let pid = 100
  let disposeCount = 0
  let startCount = 0
  return {
    ended,
    disposed: () => disposeCount,
    started: () => startCount,
    supervisor: {
      guardian: {
        openGeneration: async () => { throw new Error("not used") },
        pid: async () => 1,
      },
      start: async () => { startCount += 1 },
      spawnOwned: async () => fakeOwned(pid++, ended),
      adoptOwned: async () => { throw new Error("not used") },
      dispose: async () => {
        disposeCount += 1
      },
    },
  }
}

describe("internal roles", () => {
  test("the guardian role is selected from argv, not from a command", () => {
    expect(internalExecutableRole(["bun", resolvePath("src/cli/index.ts"), EXECUTABLE_ROLES.guardian])).toBe(EXECUTABLE_ROLES.guardian)
    expect(internalExecutableRole(["flywheel", "--internal-role=worker"])).toBeUndefined()
    expect(internalExecutableRole(["flywheel", "auth", "login"])).toBeUndefined()
  })

  test("source and compiled distributions reach the guardian through this same entry", () => {
    const command = guardianCommand()

    expect(command[0]).toBe(process.execPath)
    expect(command.at(-1)).toBe(EXECUTABLE_ROLES.guardian)
    // Running from source needs the module path Bun should execute; a compiled
    // binary is its own entry and takes the role argument alone. Which case this
    // is comes from the same authority the command builder uses, so the
    // expectation holds wherever the executable is named `bun` or `bun.exe`.
    expect(command).toHaveLength(runsThroughBun(process.execPath) ? 3 : 2)
  })

  // Every Flywheel process starts one guardian, and every open project one
  // command supervisor. `effect/Schema` reaches most of Effect, which cost
  // each of them about 14 MB of resident memory before it ran any code.
  // The Antigravity gate hook client starts once per engine model step.
  test("the guardian, command supervisor, and gate hook roles load no Effect Schema when they start", async () => {
    for (const role of ["supervision/guardian/process-guardian.ts", "supervision/launch/owned-command-supervisor.ts", "providers/antigravity-gate-hook.ts"]) {
      const entry = fileURLToPath(new URL(`../../../src/infra/${role}`, import.meta.url))
      const bundle = await Bun.build({ entrypoints: [entry], target: "bun", metafile: true })
      const inputs = bundle.metafile?.inputs ?? {}
      // A role's own lazy imports load only when it reaches them, so only
      // static edges count toward what the role loads when it starts.
      const loaded = new Set<string>()
      const pending = Object.keys(inputs).filter((path) => path.endsWith(`src/infra/${role}`))
      for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
        if (loaded.has(path)) continue
        loaded.add(path)
        pending.push(...(inputs[path]?.imports ?? []).filter((edge) => edge.kind === "import-statement").map((edge) => edge.path))
      }

      expect(loaded.size).toBeGreaterThan(1)
      expect([...loaded].filter((path) => path.endsWith("effect/dist/Schema.js"))).toEqual([])
    }
  })
})

describe("the CLI launcher context", () => {
  test("the guardian stays idle until explicitly started before the first spawn", async () => {
    const { supervisor, disposed, started } = fakeSupervisor()

    const launcher = await createCliLauncher(supervisor)
    expect(started()).toBe(0)
    await launcher.startGuardian()
    expect(started()).toBe(1)
    await launcher.dispose()

    expect(disposed()).toBe(1)
  })

  test("closing the context terminates only containers still held in the root and nested scopes", async () => {
    const { supervisor, ended } = fakeSupervisor()
    const launcher = await createCliLauncher(supervisor)
    const generation = launcher.scope.open()

    const direct = await launcher.scope.spawnOwned(["sleep", "60"])
    const nested = await generation.spawnOwned(["sleep", "60"])
    const finished = await launcher.scope.spawnOwned(["true"])
    await finished.terminate()
    expect(ended).toEqual([`terminate:${finished.pid}`])
    ended.length = 0
    await launcher.dispose()

    expect(ended.toSorted()).toEqual([`terminate:${direct.pid}`, `terminate:${nested.pid}`].toSorted())
  })

  test("a closed scope admits nothing and hands out no live replacement", async () => {
    const { supervisor, ended } = fakeSupervisor()
    const launcher = await createCliLauncher(supervisor)
    const generation = launcher.scope.open()

    await generation.close()

    await expect(generation.spawnOwned(["sleep", "60"])).rejects.toThrow("launcher scope is closed")
    const replacement = generation.open()
    await expect(replacement.spawnOwned(["sleep", "60"])).rejects.toThrow("launcher scope is closed")
    expect(ended).toEqual([])
    await launcher.dispose()
  })

  test("a container that starts while its scope is closing is not left behind", async () => {
    const { supervisor, ended } = fakeSupervisor()
    const launcher = await createCliLauncher(supervisor)
    const generation = launcher.scope.open()

    const starting = generation.spawnOwned(["sleep", "60"])
    const closed = generation.close()

    await expect(starting).rejects.toThrow("launcher scope is closed")
    await closed
    expect(ended).toEqual(["terminate:100"])
    await launcher.dispose()
  })
})

describe("the log of a command that owns no exit code", () => {
  /** Runs `flywheel <args>` over a launcher whose disposal records a line, as
   *  the end of a guardian does, with the log of the command open in `dir`. */
  async function run(dir: string, args: readonly string[], subcommand: SubcommandDispatch): Promise<void> {
    const { supervisor } = fakeSupervisor()
    const launcher = await createCliLauncher({ ...supervisor, dispose: async () => { Log.Default.info("launcher disposed") } })
    using _launcher = spyOn(runtimeLaunch, "createCliLauncher").mockResolvedValue(launcher)
    await Log.init({ stateDir: projectStateDir(dir) })
    Log.Default.info("command started")
    await runCliCommand({
      action: { kind: "run", args: [...args] }, directories: testDirectories(dir), subcommand, allowPersistentProcesses: false,
      output: undefined, withdrawLiveBuild: () => {}, project: undefined, attach: undefined, attached: undefined, handoff: undefined, launchState: undefined,
    })
  }

  const messages = (dir: string) => [...scanDebugLogFiles(listDebugLogFiles(join(dir, ".flywheel", "log")))]
    .map(({ payload }) => typeof payload === "object" && payload !== null && "message" in payload ? payload.message : undefined)

  test("serve keeps its log open until its launcher is disposed, then closes it", async () => {
    const dir = temporaryDirectory("flywheel-cli-log-")
    const serve = await subcommandDispatch("serve") ?? expect.unreachable("serve is a kernel noun")
    const exitCode = process.exitCode
    // An argument that serve refuses returns through its dispatch and starts no service.
    using stderr = spyOn(process.stderr, "write").mockReturnValue(true)
    try {
      await run(dir, ["serve", "bogus"], serve)

      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("unknown argument: bogus")
      expect(messages(dir)).toEqual(["command started", "launcher disposed"])
      expect(DebugLog.isOpen()).toBe(false)
    } finally {
      process.exitCode = exitCode ?? 0
      await Log.closeGlobal()
    }
  })

  test("a command that throws leaves its log open, so that the fatal exit records the cause in it", async () => {
    const dir = temporaryDirectory("flywheel-cli-log-")
    try {
      await expect(run(dir, ["probe"], () => { throw new Error("the command failed") })).rejects.toThrow("the command failed")
      Log.Default.error("fatal")

      expect(messages(dir)).toEqual(["command started", "launcher disposed", "fatal"])
    } finally {
      await Log.closeGlobal()
    }
  })
})
