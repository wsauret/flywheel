/** The scratch files of sessions that cross between this computer and a cloud machine (PI-CLOUD-019). A file has the same
 *  path on both. */

import { randomUUID } from "node:crypto"
import { join, sep } from "node:path"
import { withContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { SESSIONS_DIR } from "../../../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { MAX_CALL_DATA_BYTES } from "../../../agent-runtime/tools/types.js"
import type { Answer } from "../messages/messages.js"
import type { MachineCalls } from "./machine-calls.js"
import type { MachineFiles } from "./machine-files.js"
import { scratchTarget, type MachinePaths } from "./machine-paths.js"
import { scratchEntries } from "./scratch-entries.js"

/** The limit for all scratch files that cross at one time, which is also the limit of one file that a call names. */
export const SCRATCH_LIMIT = `${MAX_CALL_DATA_BYTES / 1024 / 1024} MB`

export interface MachineScratch {
  /** Sends what a session's scratch folder holds here, up to the limit. Entries over it go when a call names them. */
  send(scratchDir: string, signal?: AbortSignal): Promise<void>
  /** Writes what the agent wrote into a scratch folder of a session to the folder of that session in `into`, and answers
   *  the entries that stay on the machine. Only what changed since the last time crosses. `into` is the project's data
   *  folder of now, which differs from that of the machine after the project moved. Default: that of the machine.
   *  @throws {Error} An invalid path, an oversized answer, or a byte count mismatch is refused before the first write. */
  take(signal?: AbortSignal, into?: ProjectStateDir): Promise<Answer<"scratch">["left"]>
}

export function createMachineScratch({ ask, paths, files, stateDir }: {
  readonly ask: MachineCalls["ask"]
  readonly paths: Pick<MachinePaths, "toMachine" | "toHome">
  readonly files: Pick<MachineFiles, "send">
  readonly stateDir: ProjectStateDir
}): MachineScratch {
  const sessions = join(stateDir, SESSIONS_DIR)
  let sinceMs = 0
  /** The entries that stayed on the machine, by their paths there. A part of them can be older than the last time. */
  let pending: readonly string[] = []

  return {
    async send(scratchDir, signal) {
      let room = MAX_CALL_DATA_BYTES
      const fitting = (await scratchEntries(scratchDir)).filter(({ bytes, isRepository }) => !isRepository && (room -= bytes) >= 0)
      await files.send(fitting.flatMap((entry) => entry.files.map(({ path }) => path)), signal)
    },
    async take(signal, into = stateDir) {
      const homeOf = (path: string): string => {
        const there = paths.toHome(path)
        // The rest keeps its spelling, which `scratchTarget` judges.
        return there.startsWith(sessions + sep) ? join(into, SESSIONS_DIR) + there.slice(sessions.length) : there
      }
      const { value, bytes } = await ask({ kind: "scratch", sessions: paths.toMachine(sessions), sinceMs, pending, maxBytes: MAX_CALL_DATA_BYTES }, undefined, { signal })
      if (bytes.byteLength > MAX_CALL_DATA_BYTES) throw new Error(`The cloud machine sent more than ${SCRATCH_LIMIT} of scratch files.`)
      if (value.files.reduce((sum, { size }) => sum + size, 0) !== bytes.byteLength) throw new Error("The scratch files of the cloud machine did not arrive whole.")
      const arrived = value.files.map(({ path, size, executable }) => ({ ...scratchTarget(into, homeOf(path)), size, executable }))
      let offset = 0
      for (const { base, dirs, name, size, executable } of arrived) {
        const content = bytes.subarray(offset, offset + size)
        await withContainedDirectory(base, dirs, { noFollowBase: true }, async (parent) => {
          const temporary = `${randomUUID()}.tmp`
          await parent.writeStreamExclusive(temporary, [content], { maxBytes: size, mode: executable ? 0o755 : 0o644 })
          try {
            parent.renameInto(temporary, parent, name)
          } catch (error) {
            parent.removeFile(temporary)
            throw error
          }
        })
        offset += size
      }
      sinceMs = value.atMs
      pending = value.left.map(({ path }) => path)
      return value.left.map((entry) => ({ ...entry, path: homeOf(entry.path) }))
    },
  }
}

