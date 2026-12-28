import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AccountRuntimeAttach } from "../../../../src/cli/account-service/runtime-attach.js"
import { launchLocalRuntime } from "../../../../src/cli/account-service/runtime-launch.js"
import { openProject, projectsDir } from "../../../../src/infra/projects/project-records.js"
import { encodeAccountAttachResponse } from "../../../../src/protocol/runtime/account-attach.js"
import { accountOfEarlierRelease, temporaryDirectories } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

const refuse = (call: string) => (): never => { throw new Error(`this terminal never calls ${call}`) }

/** An attach that never settles and serves no call of its own. */
const silentAttach: AccountRuntimeAttach = {
  socketPath: "/scratch/serve.sock", lane: "installed",
  ensure: () => new Promise<never>(() => {}), restart: refuse("restart"), openProject: refuse("openProject"),
  connectionPreface: () => new Uint8Array(), requestModule: refuse("requestModule"),
  connectFeed: refuse("connectFeed"), forgetProject: refuse("forgetProject"), confirmEnded: refuse("confirmEnded"), projects: { connect: refuse("projects.connect"), request: refuse("projects.request") },
  close() {},
}

test("a terminal connects each project by its id where its folder is, and the person's word names the folder of the connection that asked", async () => {
  const top = realpathSync(temporaryDirectory("fw-runtime-launch-"))
  const userDataRoot = join(top, "account")
  const open = (name: string) => { mkdirSync(join(top, name)); return openProject(userDataRoot, join(top, name)) }
  const [alpha, beta] = [open("alpha"), open("beta")]
  renameSync(beta.root, join(top, "renamed"))
  openProject(userDataRoot, join(top, "renamed"))
  const words: (readonly [string, number])[] = []
  const attach: AccountRuntimeAttach = { ...silentAttach, confirmEnded: async (projectRoot, since) => { words.push([projectRoot, since]) } }
  const terminal = await launchLocalRuntime(userDataRoot, { kind: "local", project: alpha, attach, attached: Promise.resolve(undefined) })
  try {
    const other = terminal.connect?.(beta.id) ?? expect.unreachable("a local terminal connects other projects")
    expect(other).toMatchObject({ id: beta.id, projectRoot: join(top, "renamed") })
    expect(() => terminal.connect?.("missing-00000000")).toThrow("no readable record")
    for (const [connection, since] of [[other, 7], [terminal.project, 8]] as const) {
      if (connection.attach.kind !== "local") expect.unreachable("the terminal is local")
      else await connection.attach.confirmEnded(since)
    }
    expect(words).toEqual([[join(top, "renamed"), 7], [alpha.root, 8]])
  } finally {
    await terminal.dispose()
  }
})

test("a terminal finds the prompts of its first project without a look at its record, also after a move", async () => {
  const top = realpathSync(temporaryDirectory("fw-runtime-launch-"))
  const { userDataRoot } = accountOfEarlierRelease(join(top, "account"))
  const root = join(top, "alpha")
  mkdirSync(root)
  const project = openProject(userDataRoot, root)
  const entry = join(projectsDir(userDataRoot), project.id)
  const terminal = await launchLocalRuntime(userDataRoot, { kind: "local", project, attach: silentAttach, attached: Promise.resolve(undefined) })
  try {
    using reads = spyOn(fs, "readFileSync")
    expect(terminal.project.promptHistoryPath()).toBe(join(root, ".flywheel", "prompt_history.json"))
    writeFileSync(join(entry, "flywheel.sqlite"), "")
    expect(terminal.project.promptHistoryPath()).toBe(join(entry, "prompt_history.json"))
    expect(reads.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith("project.json"))).toEqual([])
  } finally {
    await terminal.dispose()
  }
})

test("a fresh terminal spends one Open, and a successor waits for the person before reopening", async () => {
  await using cleanup = new AsyncDisposableStack()
  const top = realpathSync(temporaryDirectory("flywheel-reopen-"))
  const userDataRoot = join(top, "account")
  mkdirSync(join(top, "alpha"))
  const project = openProject(userDataRoot, join(top, "alpha"))
  const socketPath = join(top, "serve.sock")
  const attempts: string[] = []
  const server = Bun.listen({
    unix: socketPath,
    socket: { data(socket, bytes) {
      attempts.push(bytes.toString())
      socket.write(encodeAccountAttachResponse({ kind: "failed", error: "Released", refusal: { kind: "project-released" } }))
    } },
  })
  cleanup.defer(() => { server.stop(true) })
  const attach: AccountRuntimeAttach = {
    ...silentAttach, socketPath, ensure: async () => undefined,
    connectionPreface: (_root, _project, _intent, explicitOpen) => new TextEncoder().encode(explicitOpen ? "open" : "attach"),
  }
  for (const restore of [false, true]) {
    const terminal = await launchLocalRuntime(userDataRoot, { kind: "local", project, restore, attach, attached: Promise.resolve(undefined) })
    cleanup.defer(() => terminal.dispose())
    const { appService, attach: local } = terminal.project
    const fault = Promise.withResolvers<void>()
    const stop = appService.subscribe((event) => { if (event.type === "runtime.health" && event.health.kind === "faulted") fault.resolve() })
    cleanup.defer(stop)
    await fault.promise
    expect(attempts.pop()).toBe(restore ? "attach" : "open")
    if (local.kind !== "local") expect.unreachable("expected a local project")
    else local.reopen?.()
    await expect(appService.query({ type: "snapshot" })).rejects.toThrow()
    expect(attempts.pop()).toBe("open")
    await terminal.dispose()
  }
})

test("a look at another project names it with its folder, asks for no start of the service, and fails when the project refuses it", async () => {
  await using cleanup = new AsyncDisposableStack()
  const top = realpathSync(temporaryDirectory("flywheel-look-"))
  const userDataRoot = join(top, "account")
  mkdirSync(join(top, "alpha"))
  const alpha = openProject(userDataRoot, join(top, "alpha"))
  const socketPath = join(top, "serve.sock")
  const attaches: string[] = []
  const server = Bun.listen({
    unix: socketPath,
    socket: { data(socket, bytes) {
      attaches.push(bytes.toString())
      socket.write(encodeAccountAttachResponse({ kind: "failed", error: "The project is not open" }))
    } },
  })
  cleanup.defer(() => { server.stop(true) })
  let ensures = 0
  const attach: AccountRuntimeAttach = {
    ...silentAttach, socketPath,
    ensure: () => { ensures += 1; return new Promise<never>(() => {}) },
    connectionPreface: (root, project, intent) => new TextEncoder().encode(`${intent} ${project} at ${root}`),
  }
  const terminal = await launchLocalRuntime(userDataRoot, { kind: "local", project: alpha, attach, attached: Promise.resolve(undefined) })
  cleanup.defer(() => terminal.dispose())
  const look = terminal.feed?.look({ id: "beta-1a2b3c4d", root: "/scratch/beta" }) ?? expect.unreachable("a local terminal looks at other projects")
  await expect(look.query({ type: "snapshot" })).rejects.toThrow()
  await look.release()
  expect(attaches).toEqual(["look beta-1a2b3c4d at /scratch/beta"])
  expect(ensures).toBe(0)
})
