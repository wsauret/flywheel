import { afterEach, expect, test } from "bun:test"
import { NO_MODULE_RUNTIMES } from "../../../../../src/infra/definitions/modules/module-runtime.js"
import { SHELL_RESTRICTED_HARNESS_ID, shellRestrictionEnvironment } from "../../../../../src/orchestration/agent-runtime/tools/bash/shell-restriction.js"
import { bashHost } from "../../../../../src/orchestration/modules/bash/protocol.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { ownedSpawnProbe } from "../../agent-runtime/tools/bash/_bash-fixtures.js"
import { makeLifecycle } from "../../chat/lifecycle/_chat-runner-lifecycle-fixtures.js"

const createDirectory = temporaryDirectories()
let cleanup = new AsyncDisposableStack()
afterEach(async () => {
  await cleanup.disposeAsync()
  cleanup = new AsyncDisposableStack()
})

/** The shell host of a chat attached on `platform`, with a fake launcher. */
function shellHost(platform: NodeJS.Platform = process.platform) {
  const probe = ownedSpawnProbe()
  const projectRoot = createDirectory("person-shell-host-")
  const real = Object.getOwnPropertyDescriptor(process, "platform")
  if (!real) throw new Error("process.platform has no descriptor")
  Object.defineProperty(process, "platform", { ...real, value: platform })
  try {
    const { lifecycle } = makeLifecycle(undefined, (deps) => {
      Object.assign(deps, projectFolders(projectRoot))
      deps.spawnOwned = probe.spawnOwned
    })
    cleanup.defer(() => lifecycle.terminateBackgroundWorks())
    const host = lifecycle.chatModuleHosts.get(bashHost)
    if (!host) throw new Error("The chat attached no shell host")
    return { run: (command: string) => host.run(command, NO_MODULE_RUNTIMES), probe }
  } finally {
    Object.defineProperty(process, "platform", real)
  }
}

function harnessEnvironment(harness: string | undefined, rules: string | undefined): void {
  const saved = { harness: process.env.FLYWHEEL_INTERNAL_RELEASE_HARNESS, rules: process.env.FLYWHEEL_INTERNAL_SHELL_RESTRICTION }
  const apply = (values: typeof saved) => {
    if (values.harness === undefined) delete process.env.FLYWHEEL_INTERNAL_RELEASE_HARNESS
    else process.env.FLYWHEEL_INTERNAL_RELEASE_HARNESS = values.harness
    if (values.rules === undefined) delete process.env.FLYWHEEL_INTERNAL_SHELL_RESTRICTION
    else process.env.FLYWHEEL_INTERNAL_SHELL_RESTRICTION = values.rules
  }
  cleanup.defer(() => apply(saved))
  apply({ harness, rules })
}

test("a Windows chat runs PowerShell call-operator commands and refuses background launches", async () => {
  const { run, probe } = shellHost("win32")
  for (const command of ["& Write-Output hi", '& "./build.ps1"', "$tool = 'git'; & $tool status 2>&1"]) {
    expect(await run(command)).toEqual({ ok: true })
  }
  for (const command of ["Write-Output hi &", "& Write-Output hi & Write-Output done", "Start-Job { Write-Output hi }", "Start-Process cmd"]) {
    expect(await run(command)).toEqual({ ok: false, error: "Run the command without a background job. You can stop it from the session." })
  }
  expect(probe.launches.map((launch) => launch.cmd[0])).toEqual(["powershell.exe", "powershell.exe", "powershell.exe"])
})

test("a command under the acceptance harness runs inside its shell restriction", async () => {
  const rules = '(deny process-exec (literal "/synthetic/tool"))'
  const environment = shellRestrictionEnvironment(rules)
  harnessEnvironment(environment.FLYWHEEL_INTERNAL_RELEASE_HARNESS, environment.FLYWHEEL_INTERNAL_SHELL_RESTRICTION)
  const { run, probe } = shellHost()
  expect(await run("pwd")).toEqual({ ok: true })
  expect(probe.launches.map((launch) => launch.cmd.slice(0, 3))).toEqual([["/usr/bin/sandbox-exec", "-p", `(version 1)\n(allow default)\n${rules}`]])
})

test("the acceptance harness identity without its rules refuses every command before launch", async () => {
  harnessEnvironment(SHELL_RESTRICTED_HARNESS_ID, undefined)
  const { run, probe } = shellHost()
  expect(await run("pwd")).toMatchObject({ ok: false, error: expect.stringContaining("without its shell restriction") })
  expect(probe.launches).toEqual([])
})
