/** Serves the tool host on the port that the cloud provider forwards, and prepares the image that it runs from. */

import { existsSync, readFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { Schema } from "effect"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createLoginShellPath, processLoginShellPath } from "../../../../infra/environment/login-shell-path.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import { backgroundLauncher, createLauncherScope, createProcessSupervisor, guardianCommand } from "../../../../infra/process-supervisor.js"
import { START_FILE, StartFilesSchema } from "../messages/work-values.js"
import { createHooks } from "./hooks.js"
import { hostDirectories } from "./files/host-directories.js"
import { createHostWork } from "./files/host-work.js"
import { replaceBuild } from "./replace-build.js"
import { createToolHost, type HostConnection } from "./tool-host.js"
import { warmUp } from "./warm-up.js"

const BEAT_MS = 2_000

interface SocketData { connection?: HostConnection }

/** What serving and the preparation of an image share. */
function openMachineParts() {
  // A machine has no account log, and what its programs print goes to the provider's log of the image.
  Log.suppress()
  const directory = dirname(Bun.main)
  /** The folder of the tool host, above the folder of its builds. */
  const home = dirname(dirname(directory))
  const supervisor = createProcessSupervisor({ guardianCommand: guardianCommand() })
  const scope = createLauncherScope(supervisor)
  const run = ownedCommandRunner(scope)
  const work = createHostWork({
    home, run, path: processLoginShellPath.current,
    async setupRan() {
      // The setup of the project can add programs to the PATH of the login shell (PI-CLOUD-009), and a known PATH is
      // never read again.
      const reading = createLoginShellPath()
      await reading.probe(run)
      const path = reading.current()
      if (path !== undefined) processLoginShellPath.adopt(path)
    },
  })
  return { directory, home, supervisor, scope, run, work }
}

/** Puts the files of a project in place while an image is built, and runs its setup script, whose failure fails the build
 *  with the end of its output in the build log. `folder` holds `START_FILE` and the pack of the project. */
export async function installProject(folder: string): Promise<void> {
  const { work, scope, supervisor } = openMachineParts()
  const files = Schema.decodeUnknownSync(Schema.fromJsonString(StartFilesSchema))(await readFile(join(folder, START_FILE), "utf8"))
  const { setupFailure } = await work.start(files, { directory: folder })
  await scope.close()
  await supervisor.dispose()
  if (setupFailure === undefined) return
  process.stderr.write(`${setupFailure}\n`)
  process.exitCode = 1
}

export function serveToolHost({ port }: { readonly port: number }): void {
  const { directory, home, scope, run, work } = openMachineParts()
  const { spawnOwned } = backgroundLauncher(scope)
  // A tool host that replaces another one starts after the provider named the machine.
  const identityFile = join(home, "machine-id")
  let identity = existsSync(identityFile) ? readFileSync(identityFile, "utf8") : undefined
  const shellReady = (): Promise<void> => processLoginShellPath.probe(run)
  const host = createToolHost({
    // The directory of a build has its digest as its name.
    build: basename(directory),
    spawnOwned, work, shellReady,
    identity: () => identity,
    directories: hostDirectories,
    replace: (request) => replaceBuild(request, { directory, run }),
  })
  const warm = async (): Promise<void> => { await warmUp({ workTree: await work.warm(), spawnOwned, shellReady }) }
  const hook = createHooks({
    ready: warm,
    async validate() {
      const { setupFailure } = await work.repeatSetup()
      if (setupFailure !== undefined) throw new Error(`the setup script failed when it ran again\n${setupFailure}`)
      // The provider reads ahead for every later machine what this one reads.
      await warm()
    },
    async identify(machine) {
      if (identity === undefined) await writeFile(identityFile, machine)
      identity ??= machine
      return identity === machine
    },
    startedWithIdentity: identity !== undefined,
    isOpen: () => host.isOpen,
    report: (line) => { process.stdout.write(`${line}\n`) },
  })
  setInterval(host.sampleMemory, 500)
  setInterval(() => { host.beat() }, BEAT_MS)
  Bun.serve<SocketData>({
    hostname: "0.0.0.0",
    port,
    fetch: async (request, server) => await hook(request) ?? (server.upgrade(request, { data: {} }) ? undefined : new Response("tool host")),
    websocket: {
      maxPayloadLength: 1024 * 1024,
      idleTimeout: 0,
      perMessageDeflate: false,
      open(socket) {
        socket.data.connection = host.accept({
          send: (data) => { if (typeof data === "string") socket.sendText(data); else socket.sendBinary(data) },
          close: () => { socket.close() },
        })
      },
      message(socket, data) { socket.data.connection?.receive(typeof data === "string" ? data : Uint8Array.from(data)) },
      close(socket) { socket.data.connection?.closed() },
    },
  })
}