import { Redacted } from "effect"
import { mkdirSync, realpathSync } from "node:fs"
import { join, sep } from "node:path"

import { serveLaneFor } from "../../../../../src/infra/platform/cli-subprocess.js"
import type { MachineSetupHost } from "../../../../../src/orchestration/module-contract/cli-contribution.js"
import { ensureRemoteIdentity } from "../../../../../src/orchestration/modules/remote/pairing/remote-identity.js"
import { receiveExport } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-transfer.js"

/** `folder` as the account home of a machine. A machine is always POSIX, so
 *  its paths have `/`, also where this computer stands in for it on Windows.
 *  Join paths below it with `posix.join`. */
export const machineHome = (folder: string): string => realpathSync(folder).split(sep).join("/")

/** A machine whose account home is `home`, reached without SSH: `--receive`
 *  runs the real receiver over the bytes that setup sends. `cutAfterParts`
 *  ends the connection once the machine confirmed that many parts.
 *  `loseAnswersAfterParts` lets the machine finish, but nothing that it says
 *  after that many parts arrives. */
export function loopbackHost(home: string, options: { readonly cutAfterParts?: number; readonly loseAnswersAfterParts?: number } = {}) {
  const printed: string[] = []
  const errors: string[] = []
  const commands: string[] = []
  const confirmed: number[] = []
  const host: MachineSetupHost = {
    print: (line) => { printed.push(line) },
    error: (line) => { errors.push(line) },
    openUrl: async () => true,
    shellQuoted: (word) => `'${word}'`,
    async start(command, terminal, stdin) {
      commands.push(command)
      if (!command.includes("--receive")) return { exited: Promise.resolve(0), end: async () => {} }
      if (stdin === undefined || Redacted.isRedacted(stdin)) throw new Error("the receiver takes a stream")
      const cut = Promise.withResolvers<number>()
      const parts = stdin[Symbol.asyncIterator]()
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await Promise.race([parts.next(), cut.promise])
          if (typeof next === "number" || next.done) controller.close()
          else controller.enqueue(Redacted.value(next.value))
        },
      })
      // A machine has its identity from the pairing, before anything arrives.
      const userDataRoot = join(home, ".flywheel")
      mkdirSync(userDataRoot, { recursive: true, mode: 0o700 })
      await ensureRemoteIdentity(userDataRoot, serveLaneFor(process.execPath))
      let lost = false
      const received = receiveExport(body, { userDataRoot }, (line) => {
        const count = /"received":(\d+)/.exec(line)?.[1]
        if (count !== undefined) confirmed.push(Number(count))
        if (!lost) terminal.output(line)
        if (options.loseAnswersAfterParts !== undefined && Number(count) >= options.loseAnswersAfterParts) lost = true
        if (options.cutAfterParts !== undefined && Number(count) >= options.cutAfterParts) cut.resolve(255)
      }).then(() => lost ? 255 : 0, (cause: unknown) => { errors.push(String(cause)); return 1 })
      return { exited: Promise.race([received, cut.promise.then(async (status) => { await received; return status })]), end: async () => {} }
    },
  }
  return { host, printed, errors, commands, confirmed }
}
