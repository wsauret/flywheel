/** The files that the project's computer sends to this machine and reads from it (ARCH-TOOLS-100). */

import { createHash, randomUUID } from "node:crypto"
import type { Stats } from "node:fs"
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { openExistingContainedDirectory, withContainedDirectory } from "../../../../../infra/platform/files/descriptor-directory.js"
import { commandEntry, commandFile } from "../../connection/command-file.js"
import type { Answer, Request } from "../../messages/messages.js"

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export interface HostFiles {
  /** Writes the version of the project's computer, unless the agent changed the file on this machine since then. */
  put(request: Extract<Request, { kind: "put" }>, bytes: Uint8Array): Promise<Answer<"put">>
  /** The kind of what is at a path, and the start of a file. */
  read(request: Extract<Request, { kind: "read" }>): Promise<{ readonly answer: Answer<"read">; readonly bytes?: Uint8Array }>
  /** Whether nothing wrote the file since the project's computer sent it. */
  isAsSent(path: string, info: Stats): boolean
}

/** Changes with every write of a file. */
const stampOf = ({ ino, size, ctimeMs }: Stats): string => `${ino}:${size}:${ctimeMs}`

export function createHostFiles(): HostFiles {
  /** The digest of the last version that arrived, by path, and the stamp of the file with it. */
  const arrived = new Map<string, { readonly sha256: string; readonly stamp: string }>()
  return {
    async put({ path, sha256, executable, createUnder }, bytes) {
      if (digest(bytes) !== sha256) throw new Error(`The content of ${path} did not arrive as it was sent.`)
      if (createUnder !== undefined) {
        const { parts, name } = commandEntry(path)
        return await withContainedDirectory(createUnder, parts, { noFollowBase: true }, async parent => {
          // Publish the complete bytes with one create-only operation. A rename would replace a racing writer.
          const pending = `${randomUUID()}.tmp`
          await parent.writeStreamExclusive(pending, [bytes], { maxBytes: bytes.byteLength })
          try { return { kept: !parent.linkFile(pending, name) } }
          finally { parent.removeFile(pending) }
        })
      }
      const here = await readFile(path).catch(() => undefined)
      const hereSha256 = here && digest(here)
      if (hereSha256 !== undefined && hereSha256 !== sha256 && hereSha256 !== arrived.get(path)?.sha256) return { kept: true }
      if (hereSha256 !== sha256) {
        await mkdir(dirname(path), { recursive: true })
        const pending = `${path}.${randomUUID()}.tmp`
        try {
          await writeFile(pending, bytes, { mode: executable ? 0o755 : 0o644 })
          await rename(pending, path)
        } catch (error) {
          await rm(pending, { force: true })
          throw error
        }
      }
      arrived.set(path, { sha256, stamp: stampOf(await stat(path)) })
      return { kept: false }
    },
    isAsSent: (path, info) => arrived.get(path)?.stamp === stampOf(info),
    async read({ path, maxBytes, command }) {
      if (command?.purpose === "input") {
        const bytes = commandFile(command.root, path, maxBytes)
        return { answer: { found: "file", size: bytes.byteLength }, bytes }
      }
      if (command?.purpose === "output") {
        const { parts, name } = commandEntry(path)
        const parent = openExistingContainedDirectory(command.root, parts, { noFollowBase: true })
        try { return { answer: { found: parent?.hasEntry(name) ? "other" : "absent", size: 0 } } }
        finally { parent?.close() }
      }
      const info = await stat(path).catch(() => undefined)
      if (info === undefined) return { answer: { found: "absent", size: 0 } }
      if (!info.isFile()) return { answer: { found: info.isDirectory() ? "directory" : "other", size: 0 } }
      const file = await open(path, "r")
      try {
        const bytes = new Uint8Array(Math.min(info.size, maxBytes))
        const { bytesRead } = await file.read(bytes, 0, bytes.byteLength, 0)
        return { answer: { found: "file", size: info.size }, bytes: bytes.subarray(0, bytesRead) }
      } finally {
        await file.close()
      }
    },
  }
}
